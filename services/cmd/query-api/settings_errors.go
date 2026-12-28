package main

import (
	"context"
	"net/http"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"journeyaws/services/internal/capture"
)

// Which kinds of error Journey captures, for each app suite. Unlike the Issues setting (which only hides issues), a kind that is off is no
// longer collected at all: ingest drops those events at the edge, so they are in no session, no issue and no count. What was captured before is
// kept. Capture of sessions, replays and everything else stays as it is. A suite nobody has configured captures every kind.

type errorCaptureDoc struct {
	ID         string `bson:"_id"`
	Suite      string `bson:"suite"`
	Javascript bool   `bson:"javascript"`
	API        bool   `bson:"api"`
	Backend    bool   `bson:"backend"`
	UpdatedBy  string `bson:"updatedBy"`
	UpdatedAt  int64  `bson:"updatedAt"`
}

func errorCaptureID(suite string) string { return "errorcapture:" + suite }

func (m *mongoSettings) errorCaptureAll(ctx context.Context) ([]errorCaptureDoc, error) {
	cur, err := m.db.Collection("settings").Find(ctx, bson.M{"_id": bson.M{"$regex": "^errorcapture:"}}, options.Find().SetLimit(1000))
	if err != nil {
		return nil, err
	}
	var out []errorCaptureDoc
	return out, cur.All(ctx, &out)
}

func (m *mongoSettings) setErrorCapture(ctx context.Context, d errorCaptureDoc) error {
	_, err := m.db.Collection("settings").ReplaceOne(ctx, bson.M{"_id": d.ID}, d, options.Replace().SetUpsert(true))
	return err
}

// errorCapture is one suite as the API returns it.
type errorCapture struct {
	Suite      string `json:"suite"`
	Javascript bool   `json:"javascript"`
	API        bool   `json:"api"`
	Backend    bool   `json:"backend"`
	UpdatedBy  string `json:"updatedBy,omitempty"`
	UpdatedAt  int64  `json:"updatedAt,omitempty"`
}

// off lists the kinds that are not captured, in the order they are shown.
func (c errorCapture) off() []string {
	var out []string
	if !c.Javascript {
		out = append(out, capture.KindJS)
	}
	if !c.API {
		out = append(out, capture.KindAPI)
	}
	if !c.Backend {
		out = append(out, capture.KindBackend)
	}
	return out
}

// errorCaptureMap is every suite's setting by suite id: what is saved, and every kind on for the rest.
func (s *Server) errorCaptureMap(ctx context.Context) (map[string]errorCapture, error) {
	docs, err := s.settings.errorCaptureAll(ctx)
	if err != nil {
		return nil, err
	}
	out := map[string]errorCapture{}
	for _, id := range s.suites {
		out[id] = errorCapture{Suite: id, Javascript: true, API: true, Backend: true}
	}
	for _, d := range docs {
		if _, known := out[d.Suite]; known {
			out[d.Suite] = errorCapture{Suite: d.Suite, Javascript: d.Javascript, API: d.API, Backend: d.Backend, UpdatedBy: d.UpdatedBy, UpdatedAt: d.UpdatedAt}
		}
	}
	return out, nil
}

// GET /v1/settings/errors: for each suite, which kinds of error are captured, and whether the caller may change it.
func (s *Server) getErrorCapture(w http.ResponseWriter, r *http.Request, p principal) {
	m, err := s.errorCaptureMap(r.Context())
	if err != nil {
		s.log.Error("settings read", "err", err)
		writeErr(w, 500, "could not read the settings")
		return
	}
	list := make([]errorCapture, 0, len(s.suites))
	for _, id := range s.suites {
		list = append(list, m[id])
	}
	writeJSON(w, 200, map[string]any{"suites": list, "canEdit": p.admin})
}

// PUT /v1/settings/errors/{suite} with any of {"javascript": bool, "api": bool, "backend": bool}: the kinds not named stay as they are (admins only).
func (s *Server) putErrorCapture(w http.ResponseWriter, r *http.Request, p principal) {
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
		Javascript *bool `json:"javascript"`
		API        *bool `json:"api"`
		Backend    *bool `json:"backend"`
	}
	if err := decodeSmall(w, r, &in); err != nil || (in.Javascript == nil && in.API == nil && in.Backend == nil) {
		writeErr(w, 400, `the body names the kinds to change, such as {"api": false}`)
		return
	}
	m, err := s.errorCaptureMap(r.Context())
	if err != nil {
		s.log.Error("settings read", "err", err)
		writeErr(w, 500, "could not read the settings")
		return
	}
	cur := m[suite]
	if in.Javascript != nil {
		cur.Javascript = *in.Javascript
	}
	if in.API != nil {
		cur.API = *in.API
	}
	if in.Backend != nil {
		cur.Backend = *in.Backend
	}
	detail := "suite=" + suite + " javascript=" + onOff(cur.Javascript) + " api=" + onOff(cur.API) + " backend=" + onOff(cur.Backend)
	// Audit first: if the record cannot be written, the change is not made.
	if err := s.auditErr(r.Context(), p.sub, "settings.errors", "", "", detail); err != nil {
		s.log.Error("settings audit", "err", err)
		writeErr(w, 503, "could not record the change; try again")
		return
	}
	cur.UpdatedBy, cur.UpdatedAt = p.sub, time.Now().UnixMilli()
	doc := errorCaptureDoc{ID: errorCaptureID(suite), Suite: suite, Javascript: cur.Javascript, API: cur.API, Backend: cur.Backend, UpdatedBy: cur.UpdatedBy, UpdatedAt: cur.UpdatedAt}
	if err := s.settings.setErrorCapture(r.Context(), doc); err != nil {
		s.log.Error("settings save", "err", err)
		writeErr(w, 500, "could not save")
		return
	}
	if err := s.publishCapture(r.Context()); err != nil {
		// Saved, but ingest cannot see it yet. Saying so (and not 200) keeps an admin from believing the errors have stopped.
		s.log.Error("settings publish", "err", err)
		writeJSON(w, 502, map[string]any{"error": "saved, but not yet sent to ingest; try again", "setting": cur})
		return
	}
	writeJSON(w, 200, cur)
}
