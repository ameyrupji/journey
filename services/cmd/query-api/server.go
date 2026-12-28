package main

import (
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"

	"journeyaws/services/internal/appconfig"
	"journeyaws/services/internal/auth"
	"journeyaws/services/internal/capture"
	"journeyaws/services/internal/content"
	"journeyaws/services/internal/flags"
	"journeyaws/services/internal/model"
	"journeyaws/services/internal/redact"
	"journeyaws/services/internal/rollout"
)

type Server struct {
	verifier *auth.Verifier
	ch       driver.Conn
	db       *mongo.Database
	s3       *s3.Client
	bucket   string
	userKey  []byte
	origins  []string
	log      *slog.Logger
	catalog  catalogStore   // the API catalog (see catalog.go)
	perf     perfSource     // the Performance numbers (see performance.go)
	appRel   appRelSource   // the versions of each micro app (see app_releases.go)
	envs     envSource      // the environments of each micro app (see environments.go)
	fb       feedbackSource // the Feedback (NPS) numbers (see feedback.go)
	surveys  surveySource   // CSAT, CES and task completion (see feedback_surveys.go)
	rels     releaseSource  // the Releases page (see releases.go)
	notes    notesStore     // release notes (see release_notes.go)
	// Issues (see issues.go): the saved numbers and states, where errors are counted, and which suite each app belongs to.
	issues    issueStore
	issueScan issueScan
	suiteOf   map[string]string
	// serviceApps maps a backend service name to the micro app that owns it (SERVICE_APPS, as for ingest): the backends an app can have a configuration for.
	serviceApps map[string]string
	// Flags, experiments and layers (see experiments.go): where they are kept, where exposures are counted, and how a change is sent to ingest.
	fl           flagStore
	flScan       flagScan
	publishFlags func(ctx context.Context, c *flags.Config) error
	// Dynamic content (see content_api.go) and the audit history of a flag or an item.
	cont           contentStore
	publishContent func(ctx context.Context, c *content.Config) error
	hist           historySource
	// Application configuration (see appconfig_api.go).
	cfg        configStore
	publishCfg func(ctx context.Context, c *appconfig.Config) error

	// Version rollout (see rollout_api.go).
	ro             rolloutStore
	publishRollout func(ctx context.Context, c *rollout.Config) error
	// Journey settings (see settings.go): where they are kept, which app suites have a capture switch, and how a change is sent to ingest.
	settings settingsStore
	suites   []string
	publish  func(ctx context.Context, c *capture.Config) error
	// auditWrite records an audit row. Nil means ClickHouse (see auditErr); tests set it.
	auditWrite func(ctx context.Context, actor, action, sid, app, detail string) error
}

type ctxKey struct{}

type principal struct {
	sub    string
	access redact.Access
	admin  bool // the journey_admin claim: may edit the API catalog
}

func accessFromClaims(c *auth.Claims) redact.Access {
	a := redact.Access{Apps: map[string]bool{}}
	if c.JourneyAdmin {
		a.All = true
	}
	for _, app := range c.JourneyApps {
		if app == "*" {
			a.All = true
		}
		a.Apps[app] = true
	}
	return a
}

func (s *Server) Routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ok")) })
	mux.Handle("GET /v1/sessions", s.authed(s.listSessions))
	mux.Handle("GET /v1/sessions/{id}", s.authed(s.getSession))
	mux.Handle("GET /v1/sessions/{id}/timeline", s.authed(s.timeline))
	mux.Handle("GET /v1/sessions/{id}/replay", s.authed(s.replayList))
	mux.Handle("GET /v1/sessions/{id}/replay/{app}/{seq}", s.authed(s.replayChunk))
	mux.Handle("GET /v1/pages", s.authed(s.listPages))
	mux.Handle("GET /v1/pages/detail", s.authed(s.pageDetail))
	mux.Handle("GET /v1/pages/sessions", s.authed(s.pageSessions))
	mux.Handle("GET /v1/heatmap", s.authed(s.heatmap))
	mux.Handle("GET /v1/settings/capture", s.authed(s.getCapture))
	mux.Handle("PUT /v1/settings/capture/{suite}", s.authed(s.putCapture))
	mux.Handle("GET /v1/overview", s.authed(s.overview))
	mux.Handle("GET /v1/performance", s.authed(s.performance))
	mux.Handle("GET /v1/app-releases", s.authed(s.appReleases))
	mux.Handle("GET /v1/settings/environments", s.authed(s.getEnvironments))
	mux.Handle("PUT /v1/settings/environments/{app}", s.authed(s.putEnvironments))
	mux.Handle("GET /v1/feedback", s.authed(s.feedback))
	mux.Handle("GET /v1/feedback/responses", s.authed(s.feedbackResponses))
	mux.Handle("GET /v1/feedback/surveys", s.authed(s.feedbackSurveys))
	mux.Handle("GET /v1/releases", s.authed(s.releases))
	mux.Handle("GET /v1/release-notes", s.authed(s.listReleaseNotes))
	mux.Handle("PUT /v1/release-notes/{release}", s.authed(s.putReleaseNotes))
	mux.Handle("GET /v1/flags", s.authed(s.listFlags))
	mux.Handle("PUT /v1/flags/{app}/{key}", s.authed(s.putFlag))
	mux.Handle("DELETE /v1/flags/{app}/{key}", s.authed(s.deleteFlag))
	mux.Handle("GET /v1/flags/{app}/{key}/history", s.authed(s.flagHistory))
	mux.Handle("GET /v1/content", s.authed(s.listContent))
	mux.Handle("PUT /v1/content/{app}/{id}", s.authed(s.putContent))
	mux.Handle("DELETE /v1/content/{app}/{id}", s.authed(s.deleteContent))
	mux.Handle("GET /v1/content/{app}/{id}/history", s.authed(s.contentHistory))
	mux.Handle("GET /v1/app-config", s.authed(s.getAppConfig))
	mux.Handle("GET /v1/app-config/targets", s.authed(s.appConfigTargets))
	mux.Handle("GET /v1/app-config/channels", s.authed(s.appConfigChannels))
	mux.Handle("GET /v1/app-config/names", s.authed(s.appConfigNames))
	mux.Handle("GET /v1/rollouts", s.authed(s.listRollouts))
	mux.Handle("GET /v1/rollouts/{app}/{env}", s.authed(s.getRollout))
	mux.Handle("PUT /v1/rollouts/{app}/{env}", s.authed(s.putRollout))
	mux.Handle("POST /v1/rollouts/{app}/{env}/approve", s.authed(s.approveRollout))
	mux.Handle("POST /v1/rollouts/{app}/{env}/reject", s.authed(s.rejectRollout))
	mux.Handle("POST /v1/rollouts/{app}/{env}/rollback", s.authed(s.rollbackRollout))
	mux.Handle("POST /v1/rollouts/{app}/{env}/versions/{n}/use", s.authed(s.useRolloutVersion))
	mux.Handle("PUT /v1/rollouts/{app}/{env}/policy", s.authed(s.putRolloutPolicy))
	mux.Handle("GET /v1/rollouts/{app}/{env}/history", s.authed(s.rolloutHistory))
	mux.Handle("GET /v1/app-config/{app}/versions/{n}", s.authed(s.getAppConfigVersion))
	mux.Handle("POST /v1/app-config/{app}/versions", s.authed(s.postAppConfigVersion))
	mux.Handle("POST /v1/app-config/{app}/versions/{n}/activate", s.authed(s.activateAppConfigVersion))
	mux.Handle("GET /v1/app-config/{app}/audit", s.authed(s.appConfigAudit))
	mux.Handle("GET /v1/layers", s.authed(s.listLayers))
	mux.Handle("PUT /v1/layers/{app}/{id}", s.authed(s.putLayer))
	mux.Handle("DELETE /v1/layers/{app}/{id}", s.authed(s.deleteLayer))
	mux.Handle("GET /v1/experiments", s.authed(s.listExperiments))
	mux.Handle("GET /v1/experiments/{id}", s.authed(s.getExperiment))
	mux.Handle("PUT /v1/experiments/{id}", s.authed(s.putExperiment))
	mux.Handle("DELETE /v1/experiments/{id}", s.authed(s.deleteExperiment))
	mux.Handle("POST /v1/experiments/{id}/start", s.authed(s.startExperiment))
	mux.Handle("POST /v1/experiments/{id}/end", s.authed(s.endExperiment))
	mux.Handle("GET /v1/issues", s.authed(s.listIssues))
	mux.Handle("GET /v1/issues/{number}", s.authed(s.getIssue))
	mux.Handle("GET /v1/issues/{number}/events", s.authed(s.getIssueEvents))
	mux.Handle("PUT /v1/issues/{number}/state", s.authed(s.putIssueState))
	mux.Handle("GET /v1/settings/errors", s.authed(s.getErrorCapture))
	mux.Handle("PUT /v1/settings/errors/{suite}", s.authed(s.putErrorCapture))
	mux.Handle("GET /v1/settings/issues", s.authed(s.getIssueSettings))
	mux.Handle("PUT /v1/settings/issues/{suite}", s.authed(s.putIssueSettings))
	mux.Handle("GET /v1/catalog/services", s.authed(s.listCatalog))
	mux.Handle("PUT /v1/catalog/services/{service}/override", s.authed(s.putOverride))
	mux.Handle("DELETE /v1/catalog/services/{service}/override", s.authed(s.deleteOverride))
	return s.cors(apiPrefix(mux))
}

// apiPrefix lets the Journey UI call the API under /api (CloudFront sends /api/* here, the UI and the SDK's ingest routes share the other
// /v1 paths): /api/v1/overview is served as /v1/overview.
func apiPrefix(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/") {
			r2 := r.Clone(r.Context())
			r2.URL.Path = strings.TrimPrefix(r.URL.Path, "/api")
			r2.URL.RawPath = ""
			r = r2
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) cors(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if o := r.Header.Get("Origin"); o != "" {
			for _, allowed := range s.origins {
				if allowed == o || allowed == "*" {
					w.Header().Set("Access-Control-Allow-Origin", o)
					w.Header().Set("Vary", "Origin")
					w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
					w.Header().Set("Access-Control-Allow-Methods", "GET, PUT, POST, DELETE, OPTIONS")
					w.Header().Set("Access-Control-Max-Age", "600")
					break
				}
			}
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) authed(h func(http.ResponseWriter, *http.Request, principal)) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tok, ok := auth.Bearer(r.Header.Get("Authorization"))
		if !ok {
			writeErr(w, 401, "missing bearer token")
			return
		}
		c, err := s.verifier.Verify(r.Context(), tok)
		if err != nil {
			writeErr(w, 401, "invalid token")
			return
		}
		actor := c.PreferredUsername
		if actor == "" {
			actor = c.Subject
		}
		// `env=app:environment,…` narrows every read of the events to those environments (see environments.go).
		if raw := r.URL.Query().Get("env"); raw != "" {
			r = r.WithContext(withEnvFilter(r.Context(), parseEnvSel(raw)))
		}
		h(w, r, principal{sub: actor, access: accessFromClaims(c), admin: c.JourneyAdmin})
	})
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, map[string]string{"error": msg})
}

// auditErr writes one audit row and returns the error, for callers that must not go on without a record.
func (s *Server) auditErr(ctx context.Context, actor, action, sid, app, detail string) error {
	// Audit writes must not be cancelled with the request.
	actx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if s.auditWrite != nil {
		return s.auditWrite(actx, actor, action, sid, app, detail)
	}
	return s.ch.Exec(actx, "INSERT INTO journey.audit (ts, actor, action, session_id, app, detail) VALUES (?, ?, ?, ?, ?, ?)",
		time.Now(), actor, action, sid, app, detail)
}

// audit is auditErr for reads, where a failed write is only logged (see docs/backlog.md, audit backlog item 4).
func (s *Server) audit(ctx context.Context, actor, action, sid, app, detail string) {
	if err := s.auditErr(ctx, actor, action, sid, app, detail); err != nil {
		s.log.Error("audit write failed", "err", err, "actor", actor, "action", action)
	}
}

// --- sessions ---

type sessionDoc struct {
	model.SessionSummary `bson:",inline"`
	Steps                []model.Step `bson:"steps"`
}

func (s *Server) loadSession(ctx context.Context, id string) (*sessionDoc, error) {
	var d sessionDoc
	err := s.db.Collection("sessions").FindOne(ctx, bson.M{"_id": id}).Decode(&d)
	if err != nil {
		return nil, err
	}
	if d.Apps == nil {
		d.Apps = []string{}
	}
	return &d, nil
}

func (s *Server) getSession(w http.ResponseWriter, r *http.Request, p principal) {
	d, err := s.loadSession(r.Context(), r.PathValue("id"))
	if errors.Is(err, mongo.ErrNoDocuments) {
		writeErr(w, 404, "session not found")
		return
	}
	if err != nil {
		writeErr(w, 500, "query failed")
		return
	}
	sort.SliceStable(d.Steps, func(i, j int) bool { return d.Steps[i].TS < d.Steps[j].TS })
	if d.Steps == nil {
		d.Steps = []model.Step{}
	}
	// Mongo counters are at-least-once (a batch replayed after a crash is counted twice). ClickHouse de-duplicates by
	// event_id, so use it for the exact numbers on the detail view. If it is unavailable, fall back to Mongo's.
	var evN, errN uint64
	if err := s.ch.QueryRow(r.Context(),
		"SELECT uniqExact(event_id), uniqExactIf(event_id, severity = 'error') FROM events WHERE session_id = ?", d.SessionID,
	).Scan(&evN, &errN); err == nil && evN > 0 {
		d.EventCount, d.ErrorCount = int64(evN), int64(errN)
	}
	detail := redact.DetailApps(d.Apps, p.access)
	resp := map[string]any{
		"sessionId": d.SessionID, "userHash": d.UserHash, "startedAt": d.StartedAt, "endedAt": d.EndedAt, "apps": d.Apps,
		"errorCount": d.ErrorCount, "eventCount": d.EventCount, "hasReplay": d.HasReplay,
		"steps": d.Steps, "detailApps": detail, "path": pathOf(d.Steps),
	}
	if st, _, err := s.statsFor(r.Context(), []string{d.SessionID}); err == nil {
		if v, ok := st[d.SessionID]; ok {
			resp["stats"] = v
		}
	} else {
		s.log.Error("session stats", "err", err)
	}
	if ans, err := s.feedbackFor(r.Context(), []string{d.SessionID}, p.access, true); err != nil {
		s.log.Error("session feedback", "err", err)
	} else if f, ok := ans[d.SessionID]; ok {
		resp["feedback"] = f
	}
	if len(detail) > 0 { // the readable username is detail-tier data
		var ident struct {
			Username string `bson:"username"`
		}
		if err := s.db.Collection("session_identity").FindOne(r.Context(), bson.M{"_id": d.SessionID}).Decode(&ident); err == nil {
			resp["username"] = ident.Username
			s.audit(r.Context(), p.sub, "session.identity", d.SessionID, "", "")
		}
	}
	writeJSON(w, 200, resp)
}

// --- timeline ---

func encodeCursor(ts int64, id string) string {
	return base64.RawURLEncoding.EncodeToString([]byte(fmt.Sprintf("%d|%s", ts, id)))
}

func decodeCursor(c string) (int64, string, bool) {
	b, err := base64.RawURLEncoding.DecodeString(c)
	if err != nil {
		return 0, "", false
	}
	i := strings.IndexByte(string(b), '|')
	if i < 0 {
		return 0, "", false
	}
	ts, err := strconv.ParseInt(string(b[:i]), 10, 64)
	return ts, string(b[i+1:]), err == nil
}

func (s *Server) timeline(w http.ResponseWriter, r *http.Request, p principal) {
	sid := r.PathValue("id")
	if _, err := s.loadSession(r.Context(), sid); err != nil {
		if errors.Is(err, mongo.ErrNoDocuments) {
			writeErr(w, 404, "session not found")
		} else {
			writeErr(w, 500, "query failed")
		}
		return
	}
	q := r.URL.Query()
	limit := 100
	if v, err := strconv.Atoi(q.Get("limit")); err == nil && v > 0 {
		limit = min(v, 200)
	}
	sql := "SELECT event_id, toInt64(toUnixTimestamp64Milli(ts)), app, type, name, severity, trace_id, span_id, duration_ms, attrs FROM journey.events WHERE session_id = ?"
	args := []any{sid}
	if c := q.Get("cursor"); c != "" {
		ts, id, ok := decodeCursor(c)
		if !ok {
			writeErr(w, 400, "bad cursor")
			return
		}
		sql += " AND (ts, event_id) > (fromUnixTimestamp64Milli(?), ?)"
		args = append(args, ts, id)
	}
	if t := q.Get("types"); t != "" {
		sql += " AND type IN ?"
		args = append(args, strings.Split(t, ","))
	}
	if a := q.Get("app"); a != "" {
		sql += " AND app = ?"
		args = append(args, a)
	}
	sql += " ORDER BY ts, event_id LIMIT 1 BY event_id LIMIT ?"
	args = append(args, limit+1)
	rows, err := s.ch.Query(r.Context(), sql, args...)
	if err != nil {
		s.log.Error("timeline query", "err", err)
		writeErr(w, 500, "query failed")
		return
	}
	defer rows.Close()
	events := []model.JourneyEvent{}
	detailApps := map[string]bool{}
	for rows.Next() {
		var (
			e     model.JourneyEvent
			dur   *uint32
			attrs string
		)
		if err := rows.Scan(&e.EventID, &e.TS, &e.App, &e.Type, &e.Name, &e.Severity, &e.TraceID, &e.SpanID, &dur, &attrs); err != nil {
			writeErr(w, 500, "query failed")
			return
		}
		if dur != nil {
			d := int64(*dur)
			e.DurationMs = &d
		}
		if attrs != "" && attrs != "{}" {
			json.Unmarshal([]byte(attrs), &e.Attrs)
		}
		events = append(events, e)
	}
	if err := rows.Err(); err != nil {
		writeErr(w, 500, "query failed")
		return
	}
	next := ""
	if len(events) > limit {
		events = events[:limit]
		last := events[len(events)-1]
		next = encodeCursor(last.TS, last.EventID)
	}
	for i, e := range events {
		if p.access.Allows(e.App) {
			detailApps[e.App] = true
		}
		events[i] = redact.Event(e, p.access)
	}
	if len(detailApps) > 0 {
		names := make([]string, 0, len(detailApps))
		for a := range detailApps {
			names = append(names, a)
		}
		sort.Strings(names)
		s.audit(r.Context(), p.sub, "timeline.detail", sid, strings.Join(names, ","), fmt.Sprintf("events=%d", len(events)))
	}
	writeJSON(w, 200, map[string]any{"events": events, "nextCursor": next})
}

// --- replay ---

func (s *Server) replayList(w http.ResponseWriter, r *http.Request, p principal) {
	sid, app := r.PathValue("id"), r.URL.Query().Get("app")
	if app != "" && !p.access.Allows(app) {
		writeErr(w, 403, "no detail access to app")
		return
	}
	sql := "SELECT app, seq, toInt64(toUnixTimestamp64Milli(ts)) FROM journey.replay_chunks WHERE session_id = ?"
	args := []any{sid}
	if app != "" {
		sql += " AND app = ?"
		args = append(args, app)
	}
	sql += " ORDER BY app, seq LIMIT 1 BY app, seq"
	rows, err := s.ch.Query(r.Context(), sql, args...)
	if err != nil {
		s.log.Error("replay list", "err", err)
		writeErr(w, 500, "query failed")
		return
	}
	defer rows.Close()
	type chunk struct {
		App string `json:"app"`
		Seq uint32 `json:"seq"`
		TS  int64  `json:"ts"`
		URL string `json:"url"`
	}
	chunks := []chunk{}
	seen := map[string]bool{}
	for rows.Next() {
		var c chunk
		if err := rows.Scan(&c.App, &c.Seq, &c.TS); err != nil {
			writeErr(w, 500, "query failed")
			return
		}
		if !p.access.Allows(c.App) { // when no app filter is given, return only apps the caller may open
			continue
		}
		seen[c.App] = true
		c.URL = fmt.Sprintf("/v1/sessions/%s/replay/%s/%d", sid, c.App, c.Seq)
		chunks = append(chunks, c)
	}
	for a := range seen {
		s.audit(r.Context(), p.sub, "replay.list", sid, a, "")
	}
	writeJSON(w, 200, map[string]any{"chunks": chunks})
}

func (s *Server) replayChunk(w http.ResponseWriter, r *http.Request, p principal) {
	sid, app := r.PathValue("id"), r.PathValue("app")
	seq, err := strconv.ParseUint(r.PathValue("seq"), 10, 32)
	if err != nil {
		writeErr(w, 400, "bad seq")
		return
	}
	if !p.access.Allows(app) {
		writeErr(w, 403, "no detail access to app")
		return
	}
	var key string
	var off, length uint64
	row := s.ch.QueryRow(r.Context(), "SELECT s3_key, offset, length FROM journey.replay_chunks WHERE session_id = ? AND app = ? AND seq = ? LIMIT 1", sid, app, uint32(seq))
	if err := row.Scan(&key, &off, &length); err != nil {
		writeErr(w, 404, "chunk not found")
		return
	}
	obj, err := s.s3.GetObject(r.Context(), &s3.GetObjectInput{
		Bucket: aws.String(s.bucket), Key: aws.String(key), Range: aws.String(fmt.Sprintf("bytes=%d-%d", off, off+length-1)),
	})
	if err != nil {
		s.log.Error("s3 get", "err", err, "key", key)
		writeErr(w, 502, "storage error")
		return
	}
	defer obj.Body.Close()
	zr, err := gzip.NewReader(obj.Body)
	if err != nil {
		writeErr(w, 502, "corrupt chunk")
		return
	}
	raw, err := io.ReadAll(io.LimitReader(zr, 16<<20))
	if err != nil {
		writeErr(w, 502, "corrupt chunk")
		return
	}
	var doc struct {
		Events json.RawMessage `json:"events"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		writeErr(w, 502, "corrupt chunk")
		return
	}
	s.audit(r.Context(), p.sub, "replay.read", sid, app, fmt.Sprintf("seq=%d", seq))
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "private, max-age=300")
	w.Write(doc.Events)
}
