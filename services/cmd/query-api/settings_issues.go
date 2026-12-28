package main

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"journeyaws/services/internal/capture"
)

// Which kinds of error become issues, for each app suite. The events are all still captured (the session timeline shows
// them); this only decides what the Issues page lists. A suite nobody has configured has every kind on.

type issueSourcesDoc struct {
	ID         string `bson:"_id"`
	Suite      string `bson:"suite"`
	Javascript bool   `bson:"javascript"`
	API        bool   `bson:"api"`
	Backend    bool   `bson:"backend"`
	UpdatedBy  string `bson:"updatedBy"`
	UpdatedAt  int64  `bson:"updatedAt"`
}

func issueSourcesID(suite string) string { return "issues:" + suite }

func (m *mongoSettings) issueSourcesAll(ctx context.Context) ([]issueSourcesDoc, error) {
	cur, err := m.db.Collection("settings").Find(ctx, bson.M{"_id": bson.M{"$regex": "^issues:"}}, options.Find().SetLimit(1000))
	if err != nil {
		return nil, err
	}
	var out []issueSourcesDoc
	return out, cur.All(ctx, &out)
}

func (m *mongoSettings) setIssueSources(ctx context.Context, d issueSourcesDoc) error {
	_, err := m.db.Collection("settings").ReplaceOne(ctx, bson.M{"_id": d.ID}, d, options.Replace().SetUpsert(true))
	return err
}

// issueSources is one suite as the API returns it.
type issueSources struct {
	Suite      string `json:"suite"`
	Javascript bool   `json:"javascript"`
	API        bool   `json:"api"`
	Backend    bool   `json:"backend"`
	UpdatedBy  string `json:"updatedBy,omitempty"`
	UpdatedAt  int64  `json:"updatedAt,omitempty"`
}

func (c issueSources) on(source string) bool {
	switch source {
	case srcJS:
		return c.Javascript
	case srcAPI:
		return c.API
	case srcBackend:
		return c.Backend
	}
	return false
}

// issueSourceMap is every suite's setting by suite id (the saved ones, and the default for the rest of the configured suites).
func (s *Server) issueSourceMap(ctx context.Context) (map[string]issueSources, error) {
	docs, err := s.settings.issueSourcesAll(ctx)
	if err != nil {
		return nil, err
	}
	out := map[string]issueSources{}
	for _, id := range s.suites {
		out[id] = issueSources{Suite: id, Javascript: true, API: true, Backend: true}
	}
	for _, d := range docs {
		if _, known := out[d.Suite]; known {
			out[d.Suite] = issueSources{Suite: d.Suite, Javascript: d.Javascript, API: d.API, Backend: d.Backend, UpdatedBy: d.UpdatedBy, UpdatedAt: d.UpdatedAt}
		}
	}
	return out, nil
}

// decodeSmall reads a small JSON body, refusing unknown fields.
func decodeSmall(w http.ResponseWriter, r *http.Request, v any) error {
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxSettingBody))
	dec.DisallowUnknownFields()
	return dec.Decode(v)
}

// GET /v1/settings/issues: for each suite, which kinds of error become issues, and whether the caller may change it.
func (s *Server) getIssueSettings(w http.ResponseWriter, r *http.Request, p principal) {
	m, err := s.issueSourceMap(r.Context())
	if err != nil {
		s.log.Error("settings read", "err", err)
		writeErr(w, 500, "could not read the settings")
		return
	}
	list := make([]issueSources, 0, len(s.suites))
	for _, id := range s.suites {
		list = append(list, m[id])
	}
	writeJSON(w, 200, map[string]any{"suites": list, "canEdit": p.admin})
}

// PUT /v1/settings/issues/{suite} with any of {"javascript": bool, "api": bool, "backend": bool}: the kinds not named stay as they are (admins only).
func (s *Server) putIssueSettings(w http.ResponseWriter, r *http.Request, p principal) {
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
	m, err := s.issueSourceMap(r.Context())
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
	if err := s.auditErr(r.Context(), p.sub, "settings.issues", "", "", detail); err != nil {
		s.log.Error("settings audit", "err", err)
		writeErr(w, 503, "could not record the change; try again")
		return
	}
	cur.UpdatedBy, cur.UpdatedAt = p.sub, time.Now().UnixMilli()
	doc := issueSourcesDoc{ID: issueSourcesID(suite), Suite: suite, Javascript: cur.Javascript, API: cur.API, Backend: cur.Backend, UpdatedBy: cur.UpdatedBy, UpdatedAt: cur.UpdatedAt}
	if err := s.settings.setIssueSources(r.Context(), doc); err != nil {
		s.log.Error("settings save", "err", err)
		writeErr(w, 500, "could not save")
		return
	}
	writeJSON(w, 200, cur)
}

func onOff(b bool) string {
	if b {
		return "on"
	}
	return "off"
}
