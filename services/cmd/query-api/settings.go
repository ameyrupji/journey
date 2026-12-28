package main

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"journeyaws/services/internal/capture"
)

// Journey settings. For now one switch per app suite (Maple Market, ...): whether Journey captures anything for it.
// Admins change it here; it is kept in Mongo and published to the bucket, where ingest picks it up and drops what a
// switched-off suite sends (see internal/capture). Data already captured is kept.

const maxSettingBody = 1 << 10

type captureDoc struct {
	ID        string `bson:"_id"`
	Suite     string `bson:"suite"`
	Enabled   bool   `bson:"enabled"`
	UpdatedBy string `bson:"updatedBy"`
	UpdatedAt int64  `bson:"updatedAt"`
}

// settingsStore is the persistence the settings handlers need.
type settingsStore interface {
	captureAll(ctx context.Context) ([]captureDoc, error)
	setCapture(ctx context.Context, d captureDoc) error
	issueSourcesAll(ctx context.Context) ([]issueSourcesDoc, error)
	setIssueSources(ctx context.Context, d issueSourcesDoc) error
	errorCaptureAll(ctx context.Context) ([]errorCaptureDoc, error)
	setErrorCapture(ctx context.Context, d errorCaptureDoc) error
}

type mongoSettings struct{ db *mongo.Database }

func (m *mongoSettings) captureAll(ctx context.Context) ([]captureDoc, error) {
	cur, err := m.db.Collection("settings").Find(ctx, bson.M{"_id": bson.M{"$regex": "^capture:"}}, options.Find().SetLimit(1000))
	if err != nil {
		return nil, err
	}
	var out []captureDoc
	return out, cur.All(ctx, &out)
}

func (m *mongoSettings) setCapture(ctx context.Context, d captureDoc) error {
	_, err := m.db.Collection("settings").ReplaceOne(ctx, bson.M{"_id": d.ID}, d, options.Replace().SetUpsert(true))
	return err
}

func captureID(suite string) string { return "capture:" + suite }

// captureSetting is one suite as the API returns it. A suite nobody has configured is on.
type captureSetting struct {
	Suite     string `json:"suite"`
	Enabled   bool   `json:"enabled"`
	UpdatedBy string `json:"updatedBy,omitempty"`
	UpdatedAt int64  `json:"updatedAt,omitempty"`
}

// captureSettings lists every suite this deployment has, in the order configured, using what is saved or the default (on).
func captureSettings(suites []string, docs []captureDoc) []captureSetting {
	saved := map[string]captureDoc{}
	for _, d := range docs {
		saved[d.Suite] = d
	}
	out := make([]captureSetting, 0, len(suites))
	for _, id := range suites {
		if d, ok := saved[id]; ok {
			out = append(out, captureSetting{Suite: id, Enabled: d.Enabled, UpdatedBy: d.UpdatedBy, UpdatedAt: d.UpdatedAt})
		} else {
			out = append(out, captureSetting{Suite: id, Enabled: true})
		}
	}
	return out
}

// captureConfig is what ingest reads: every suite and whether it is on, with a version that changes with each edit. The
// person who made the change stays here, in Mongo and in the audit trail; the published copy has no names in it.
func captureConfig(settings []captureSetting, errs map[string]errorCapture, now int64) *capture.Config {
	c := &capture.Config{Version: now, Suites: map[string]capture.Suite{}}
	for _, s := range settings {
		st := capture.Suite{Enabled: s.Enabled, UpdatedAt: s.UpdatedAt}
		if e, ok := errs[s.Suite]; ok {
			st.ErrorsOff = e.off()
			if e.UpdatedAt > st.UpdatedAt {
				st.UpdatedAt = e.UpdatedAt
			}
		}
		c.Suites[s.Suite] = st
	}
	return c
}

func (s *Server) knownSuite(id string) bool {
	for _, x := range s.suites {
		if x == id {
			return true
		}
	}
	return false
}

// GET /v1/settings/capture: the capture switch for each suite, and whether the caller may change it.
func (s *Server) getCapture(w http.ResponseWriter, r *http.Request, p principal) {
	docs, err := s.settings.captureAll(r.Context())
	if err != nil {
		s.log.Error("settings read", "err", err)
		writeErr(w, 500, "could not read the settings")
		return
	}
	list := captureSettings(s.suites, docs)
	writeJSON(w, 200, map[string]any{"suites": list, "canEdit": p.admin})
}

// PUT /v1/settings/capture/{suite} with {"enabled": true|false}: switch capture on or off for a suite (admins only).
func (s *Server) putCapture(w http.ResponseWriter, r *http.Request, p principal) {
	if !p.admin {
		writeErr(w, 403, "only admins can change the Journey settings")
		return
	}
	suite := r.PathValue("suite")
	if !capture.SuiteRe.MatchString(suite) || !s.knownSuite(suite) {
		writeErr(w, 404, "no such app")
		return
	}
	var in struct {
		Enabled *bool `json:"enabled"`
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxSettingBody))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&in); err != nil || in.Enabled == nil {
		writeErr(w, 400, `the body is {"enabled": true} or {"enabled": false}`)
		return
	}
	state := "off"
	if *in.Enabled {
		state = "on"
	}
	// Audit first: if the record cannot be written, the change is not made.
	if err := s.auditErr(r.Context(), p.sub, "settings.capture."+state, "", "", "suite="+suite); err != nil {
		s.log.Error("settings audit", "err", err)
		writeErr(w, 503, "could not record the change; try again")
		return
	}
	doc := captureDoc{ID: captureID(suite), Suite: suite, Enabled: *in.Enabled, UpdatedBy: p.sub, UpdatedAt: time.Now().UnixMilli()}
	if err := s.settings.setCapture(r.Context(), doc); err != nil {
		s.log.Error("settings save", "err", err)
		writeErr(w, 500, "could not save")
		return
	}
	saved := captureSetting{Suite: suite, Enabled: doc.Enabled, UpdatedBy: doc.UpdatedBy, UpdatedAt: doc.UpdatedAt}
	if err := s.publishCapture(r.Context()); err != nil {
		// Saved, but ingest cannot see it yet. Saying so (and not 200) keeps an admin from believing capture has stopped.
		s.log.Error("settings publish", "err", err)
		writeJSON(w, 502, map[string]any{"error": "saved, but not yet sent to ingest; try again", "setting": saved})
		return
	}
	writeJSON(w, 200, saved)
}

// publishCapture writes the current settings where ingest reads them. It is safe to repeat.
func (s *Server) publishCapture(ctx context.Context) error {
	docs, err := s.settings.captureAll(ctx)
	if err != nil {
		return err
	}
	if s.publish == nil {
		return nil
	}
	errs, err := s.errorCaptureMap(ctx)
	if err != nil {
		return err
	}
	cfg := captureConfig(captureSettings(s.suites, docs), errs, time.Now().UnixMilli())
	return s.publish(ctx, cfg)
}
