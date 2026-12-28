package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"journeyaws/services/internal/appconfig"
	"journeyaws/services/internal/rollout"
)

// Version rollout (App Management > Version rollout): for each micro app in each environment, which release (a version of the app, and the channel
// whose application configuration it runs with) each signed-in person gets: a default, named users, and a percentage of the others. See internal/rollout.
//
// Everything here is for admins, because the rules name people. A change that gives more people a different release waits for approval (one
// approval now, set per app and environment with the policy; two means the proposer plus one other person); a change that only narrows what people get
// takes effect at once, and so does a rollback. Every step is audited, and the active rules are published for ingest, which answers each person's
// browser with that person's release only (GET /v1/release).

var errRolloutConflict = errors.New("someone else changed these rules; reload and try again")

type rolloutStore interface {
	get(ctx context.Context, app, env string) (rollout.Record, bool, error)
	// put saves a record if it still has the revision it was read with (0 for a new one); errRolloutConflict otherwise.
	put(ctx context.Context, rec rollout.Record, prevRev int) error
	all(ctx context.Context) ([]rollout.Record, error)
}

// mongoRollout keeps each record as one JSON document, so usernames with dots in them are never field names.
type mongoRollout struct{ db *mongo.Database }

func (m *mongoRollout) get(ctx context.Context, app, env string) (rollout.Record, bool, error) {
	var row struct {
		JSON string `bson:"json"`
	}
	err := m.db.Collection("rollout_rules").FindOne(ctx, bson.M{"_id": rollout.RuleKey(app, env)}).Decode(&row)
	if err == mongo.ErrNoDocuments {
		return rollout.Record{}, false, nil
	}
	if err != nil {
		return rollout.Record{}, false, err
	}
	var rec rollout.Record
	return rec, true, json.Unmarshal([]byte(row.JSON), &rec)
}

func (m *mongoRollout) put(ctx context.Context, rec rollout.Record, prevRev int) error {
	rec.Rev = prevRev + 1
	b, _ := json.Marshal(rec)
	id := rollout.RuleKey(rec.App, rec.Env)
	doc := bson.M{"_id": id, "rev": rec.Rev, "json": string(b)}
	if prevRev == 0 {
		_, err := m.db.Collection("rollout_rules").InsertOne(ctx, doc)
		if mongo.IsDuplicateKeyError(err) {
			return errRolloutConflict
		}
		return err
	}
	res, err := m.db.Collection("rollout_rules").ReplaceOne(ctx, bson.M{"_id": id, "rev": prevRev}, doc, options.Replace())
	if err == nil && res.MatchedCount == 0 {
		return errRolloutConflict
	}
	return err
}

func (m *mongoRollout) all(ctx context.Context) ([]rollout.Record, error) {
	cur, err := m.db.Collection("rollout_rules").Find(ctx, bson.M{}, options.Find().SetLimit(listCap))
	if err != nil {
		return nil, err
	}
	var rows []struct {
		JSON string `bson:"json"`
	}
	if err := cur.All(ctx, &rows); err != nil {
		return nil, err
	}
	out := make([]rollout.Record, 0, len(rows))
	for _, r := range rows {
		var rec rollout.Record
		if err := json.Unmarshal([]byte(r.JSON), &rec); err != nil {
			return nil, err
		}
		out = append(out, rec)
	}
	return out, nil
}

// publishRollout writes the active rules of every app where ingest reads them. It is safe to repeat.
func (s *Server) publishRolloutConfig(ctx context.Context) error {
	if s.publishRollout == nil || s.ro == nil {
		return nil
	}
	recs, err := s.ro.all(ctx)
	if err != nil {
		return err
	}
	rules := map[string]rollout.Rules{}
	for _, r := range recs {
		rules[rollout.RuleKey(r.App, r.Env)] = r.Active
	}
	return s.publishRollout(ctx, &rollout.Config{Version: time.Now().UnixMilli(), Rules: rules})
}

// rolloutTarget reads {app} and {env} from the path.
func rolloutTarget(w http.ResponseWriter, r *http.Request) (app, env string, ok bool) {
	app, env = r.PathValue("app"), r.PathValue("env")
	if !appconfig.AppRe.MatchString(app) {
		writeErr(w, 400, "the app is a short lower case name such as catalog")
		return "", "", false
	}
	if !rollout.EnvRe.MatchString(env) {
		writeErr(w, 400, "the environment is a short lower case name such as production")
		return "", "", false
	}
	return app, env, true
}

func (s *Server) rolloutAdmin(w http.ResponseWriter, p principal) bool {
	if !p.admin {
		writeErr(w, 403, "only admins can see or change who gets which version of an app")
		return false
	}
	return true
}

// describe is the rules in a line for the audit trail (the first names only: the trail is for reading).
func describe(r rollout.Rules) string {
	rel := func(x rollout.Release) string {
		x = x.Norm()
		v := x.Version
		if v == "" {
			v = "newest"
		}
		return v + "@" + x.Channel
	}
	parts := []string{"default=" + rel(r.Default)}
	if len(r.Users) > 0 {
		names := r.UserNames()
		show := names
		more := 0
		if len(show) > 10 {
			show, more = show[:10], len(names)-10
		}
		us := make([]string, 0, len(show))
		for _, n := range show {
			us = append(us, n+":"+rel(r.Users[n]))
		}
		tail := ""
		if more > 0 {
			tail = fmt.Sprintf(",+%d more", more)
		}
		parts = append(parts, fmt.Sprintf("users(%d)=%s%s", len(names), strings.Join(us, ","), tail))
	}
	if r.Percent != nil {
		parts = append(parts, fmt.Sprintf("percent=%d%%->%s", r.Percent.Value, rel(r.Percent.Release)))
	}
	return strings.Join(parts, " ")
}

// load reads a record, or a new empty one (one approval needed) when the app has no rules in that environment yet.
func (s *Server) loadRollout(ctx context.Context, app, env string) (rollout.Record, error) {
	rec, ok, err := s.ro.get(ctx, app, env)
	if err != nil {
		return rec, err
	}
	if !ok {
		rec = rollout.Record{App: app, Env: env, Required: 1}
	}
	if rec.Required < 1 {
		rec.Required = 1
	}
	rec.EnsureVersions()
	if rec.Versions == nil {
		rec.Versions = []rollout.Version{}
	}
	return rec, nil
}

// GET /v1/rollouts/{app}/{env} (admins): the rules in force, the change waiting for approval, what to go back to, and how many people a change needs.
func (s *Server) getRollout(w http.ResponseWriter, r *http.Request, p principal) {
	if !s.rolloutAdmin(w, p) {
		return
	}
	app, env, ok := rolloutTarget(w, r)
	if !ok {
		return
	}
	rec, err := s.loadRollout(r.Context(), app, env)
	if err != nil {
		s.log.Error("rollout read", "err", err)
		writeErr(w, 500, "could not read the rules")
		return
	}
	writeJSON(w, 200, map[string]any{"app": app, "env": env, "record": rec, "you": p.sub})
}

// change runs one step of the workflow on a record: it reads the record, lets fn change it, writes the audit row first (if that fails nothing is
// changed), saves it (a clash with another admin is a 409), and publishes the active rules if they changed.
func (s *Server) changeRollout(w http.ResponseWriter, r *http.Request, p principal, fn func(rec *rollout.Record, now int64) (action, detail string, rulesChanged bool, err error)) {
	if !s.rolloutAdmin(w, p) {
		return
	}
	app, env, ok := rolloutTarget(w, r)
	if !ok {
		return
	}
	rec, err := s.loadRollout(r.Context(), app, env)
	if err != nil {
		s.log.Error("rollout read", "err", err)
		writeErr(w, 500, "could not read the rules")
		return
	}
	prevRev := rec.Rev
	action, detail, rulesChanged, err := fn(&rec, time.Now().UnixMilli())
	if err != nil {
		code := 409
		var bad badRollout
		var missing notFoundRollout
		if errors.As(err, &bad) {
			code = 400
		} else if errors.As(err, &missing) {
			code = 404
		}
		writeErr(w, code, err.Error())
		return
	}
	if err := s.auditErr(r.Context(), p.sub, action, "", app, "env="+env+" "+detail); err != nil {
		s.log.Error("rollout audit", "err", err)
		writeErr(w, 503, "could not record the change; try again")
		return
	}
	if err := s.ro.put(r.Context(), rec, prevRev); err != nil {
		if errors.Is(err, errRolloutConflict) {
			writeErr(w, 409, err.Error())
			return
		}
		s.log.Error("rollout save", "err", err)
		writeErr(w, 500, "could not save the rules")
		return
	}
	rec.Rev = prevRev + 1
	out := map[string]any{"app": app, "env": env, "record": rec, "activated": rulesChanged}
	if rulesChanged {
		if err := s.publishRolloutConfig(r.Context()); err != nil {
			s.log.Error("rollout publish", "err", err)
			out["error"] = "saved, but not yet sent to ingest; try again"
			writeJSON(w, 502, out)
			return
		}
	}
	writeJSON(w, 200, out)
}

type badRollout struct{ error }

// notFoundRollout is a change that names something that is not there.
type notFoundRollout struct{ error }

// PUT /v1/rollouts/{app}/{env} (admins): propose new rules. {"rules": {...}, "note": "why"}. A change that only narrows takes effect at once.
func (s *Server) putRollout(w http.ResponseWriter, r *http.Request, p principal) {
	var in struct {
		Rules rollout.Rules `json:"rules"`
		Note  string        `json:"note"`
	}
	if err := decodeSmall(w, r, &in); err != nil {
		writeErr(w, 400, `the body is {"rules": {"default": {"version": "1.1.0", "channel": "stable"}, "users": {"jane": {"version": "1.2.0", "channel": "green"}}, "percent": {"value": 10, "version": "1.2.0", "channel": "green"}}, "note": "why"}`)
		return
	}
	if len([]rune(in.Note)) > rollout.MaxNote {
		writeErr(w, 400, "the note is at most 300 characters")
		return
	}
	rules, err := in.Rules.Normalize()
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	s.changeRollout(w, r, p, func(rec *rollout.Record, now int64) (string, string, bool, error) {
		if rollout.Same(rec.Active, rules) && rec.Pending == nil {
			return "", "", false, badRollout{errors.New("these are the rules already in force")}
		}
		activated := rec.Propose(rules, p.sub, in.Note, now)
		if activated {
			return "rollout.activate", "narrowed, in force at once: " + describe(rules), true, nil
		}
		return "rollout.propose", describe(rules) + noteSuffix(in.Note), false, nil
	})
}

func noteSuffix(n string) string {
	if n == "" {
		return ""
	}
	return " note=" + n
}

// POST /v1/rollouts/{app}/{env}/approve (admins)
func (s *Server) approveRollout(w http.ResponseWriter, r *http.Request, p principal) {
	s.changeRollout(w, r, p, func(rec *rollout.Record, now int64) (string, string, bool, error) {
		var prop rollout.Proposal
		if rec.Pending != nil {
			prop = *rec.Pending
		}
		activated, err := rec.Approve(p.sub, now)
		if err != nil {
			return "", "", false, err
		}
		if activated {
			return "rollout.activate", fmt.Sprintf("approved by %s, proposed by %s: %s", p.sub, prop.By, describe(prop.Rules)), true, nil
		}
		return "rollout.approve", fmt.Sprintf("approved by %s, proposed by %s: %d of %d people", p.sub, prop.By, len(rec.Pending.Approvals), rec.Need()), false, nil
	})
}

// POST /v1/rollouts/{app}/{env}/reject (admins): drop the waiting change.
func (s *Server) rejectRollout(w http.ResponseWriter, r *http.Request, p principal) {
	s.changeRollout(w, r, p, func(rec *rollout.Record, now int64) (string, string, bool, error) {
		var prop rollout.Proposal
		if rec.Pending != nil {
			prop = *rec.Pending
		}
		if err := rec.Reject(); err != nil {
			return "", "", false, err
		}
		return "rollout.reject", fmt.Sprintf("rejected by %s, proposed by %s: %s", p.sub, prop.By, describe(prop.Rules)), false, nil
	})
}

// POST /v1/rollouts/{app}/{env}/versions/{n}/use (admins): propose the rules of an earlier version again. {"note": "why"} (optional). A proposal like
// any other: at once when it only narrows what people get, otherwise it waits for approval.
func (s *Server) useRolloutVersion(w http.ResponseWriter, r *http.Request, p principal) {
	n, err := strconv.Atoi(r.PathValue("n"))
	if err != nil || n < 1 {
		writeErr(w, 400, "the version is a number such as 3")
		return
	}
	var in struct {
		Note string `json:"note"`
	}
	if r.ContentLength != 0 {
		if err := decodeSmall(w, r, &in); err != nil {
			writeErr(w, 400, `the body is {"note": "why"}, or nothing`)
			return
		}
	}
	if len([]rune(in.Note)) > rollout.MaxNote {
		writeErr(w, 400, "the note is at most 300 characters")
		return
	}
	s.changeRollout(w, r, p, func(rec *rollout.Record, now int64) (string, string, bool, error) {
		var rules rollout.Rules
		for _, v := range rec.Versions {
			if v.Version == n {
				rules = v.Rules
			}
		}
		activated, err := rec.UseVersion(n, p.sub, in.Note, now)
		switch {
		case errors.Is(err, rollout.ErrNoVersion):
			return "", "", false, notFoundRollout{err}
		case errors.Is(err, rollout.ErrSameRules):
			return "", "", false, badRollout{err}
		case err != nil:
			return "", "", false, err
		}
		what := fmt.Sprintf("version %d put back: %s%s", n, describe(rules), noteSuffix(in.Note))
		if activated {
			return "rollout.activate", "narrowed, in force at once, " + what, true, nil
		}
		return "rollout.propose", what, false, nil
	})
}

// POST /v1/rollouts/{app}/{env}/rollback (admins): the rules from before the last change, at once.
func (s *Server) rollbackRollout(w http.ResponseWriter, r *http.Request, p principal) {
	s.changeRollout(w, r, p, func(rec *rollout.Record, now int64) (string, string, bool, error) {
		if err := rec.Rollback(p.sub, now); err != nil {
			return "", "", false, err
		}
		return "rollout.rollback", "back to: " + describe(rec.Active), true, nil
	})
}

// PUT /v1/rollouts/{app}/{env}/policy (admins): how many different people a change needs ({"required": 1 to 3}).
func (s *Server) putRolloutPolicy(w http.ResponseWriter, r *http.Request, p principal) {
	var in struct {
		Required int `json:"required"`
	}
	if err := decodeSmall(w, r, &in); err != nil || in.Required < 1 || in.Required > 3 {
		writeErr(w, 400, `the body is {"required": 1}, how many different people a change needs: 1 to 3`)
		return
	}
	s.changeRollout(w, r, p, func(rec *rollout.Record, now int64) (string, string, bool, error) {
		old := rec.Need()
		rec.Required = in.Required
		return "rollout.policy", fmt.Sprintf("people needed to approve a change: %d -> %d", old, in.Required), false, nil
	})
}

// GET /v1/rollouts/{app}/{env}/history (admins)
func (s *Server) rolloutHistory(w http.ResponseWriter, r *http.Request, p principal) {
	app, env, ok := rolloutTarget(w, r)
	if !ok {
		return
	}
	s.history(w, r, p, []string{"rollout.propose", "rollout.approve", "rollout.reject", "rollout.activate", "rollout.rollback", "rollout.policy"}, app, "env="+env)
}

// GET /v1/rollouts?app= (admins): where an app has rules, for the page's environment list: each environment with who gets what by default and
// whether a change is waiting.
func (s *Server) listRollouts(w http.ResponseWriter, r *http.Request, p principal) {
	if !s.rolloutAdmin(w, p) {
		return
	}
	app, ok := appParam(w, r, true)
	if !ok {
		return
	}
	recs, err := s.ro.all(r.Context())
	if err != nil {
		s.log.Error("rollout list", "err", err)
		writeErr(w, 500, "could not read the rules")
		return
	}
	type row struct {
		Env     string `json:"env"`
		Users   int    `json:"users"`
		Percent int    `json:"percent"`
		Waiting bool   `json:"waiting"`
	}
	out := []row{}
	for _, rec := range recs {
		if rec.App != app {
			continue
		}
		x := row{Env: rec.Env, Users: len(rec.Active.Users), Waiting: rec.Pending != nil}
		if rec.Active.Percent != nil {
			x.Percent = rec.Active.Percent.Value
		}
		out = append(out, x)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Env < out[j].Env })
	writeJSON(w, 200, map[string]any{"app": app, "environments": out})
}
