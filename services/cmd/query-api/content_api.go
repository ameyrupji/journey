package main

import (
	"context"
	"net/http"
	"sort"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"journeyaws/services/internal/content"
	"journeyaws/services/internal/environment"
)

// Dynamic content (App Management > Dynamic content): texts, labels, messages, notifications and banners of a micro app that an admin changes
// while the app runs. Kept in Mongo, published to the bucket (config/content.json) like the flags, served to the SDK by ingest. Reading is open
// to every signed-in user: it is wording written by staff, shown to every visitor of the app anyway.

type contentStore interface {
	items(ctx context.Context, app, env string) ([]content.Item, error) // one environment (env is a name, "production" included)
	allItems(ctx context.Context, app string) ([]content.Item, error)   // every environment; app "" is every app
	put(ctx context.Context, i content.Item) error                      // i.Env is the environment
	remove(ctx context.Context, app, env, id string) error
}

type mongoContent struct{ db *mongo.Database }

func (m *mongoContent) items(ctx context.Context, app, env string) ([]content.Item, error) {
	filter := envMatch(env)
	if app != "" {
		filter["app"] = app
	}
	cur, err := m.db.Collection("content").Find(ctx, filter, options.Find().SetLimit(listCap))
	if err != nil {
		return nil, err
	}
	var out []content.Item
	return out, cur.All(ctx, &out)
}

func (m *mongoContent) allItems(ctx context.Context, app string) ([]content.Item, error) {
	filter := bson.M{}
	if app != "" {
		filter["app"] = app
	}
	cur, err := m.db.Collection("content").Find(ctx, filter, options.Find().SetLimit(listCap))
	if err != nil {
		return nil, err
	}
	var out []content.Item
	return out, cur.All(ctx, &out)
}

func (m *mongoContent) put(ctx context.Context, i content.Item) error {
	i.Env = environment.Norm(i.Env)
	_, err := m.db.Collection("content").ReplaceOne(ctx, bson.M{"_id": envID(i.App, i.Env, i.ID())}, i, options.Replace().SetUpsert(true))
	return err
}

func (m *mongoContent) remove(ctx context.Context, app, env, id string) error {
	_, err := m.db.Collection("content").DeleteOne(ctx, bson.M{"_id": envID(app, env, id)})
	return err
}

// auditRow is one entry of the change history of a flag or an item.
type auditRow struct {
	At     int64  `json:"at"`
	Actor  string `json:"actor"`
	Action string `json:"action"`
	Detail string `json:"detail"`
}

// historySource reads the audit trail (ClickHouse; a fake in the tests).
type historySource interface {
	recent(ctx context.Context, app string, actions []string, limit int) ([]auditRow, error)
}

type chHistory struct{ s *Server }

func (c chHistory) recent(ctx context.Context, app string, actions []string, limit int) ([]auditRow, error) {
	rows, err := c.s.ch.Query(ctx, `SELECT toInt64(toUnixTimestamp64Milli(ts)), actor, action, detail FROM journey.audit WHERE app = ? AND action IN ? ORDER BY ts DESC LIMIT ?`, app, actions, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []auditRow
	for rows.Next() {
		var r auditRow
		if err := rows.Scan(&r.At, &r.Actor, &r.Action, &r.Detail); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

const historyLimit = 20

// history is the changes of one thing (a flag or an item), newest first, from the audit trail. It names who made each change, so it is for admins only.
// A row is about the thing when its detail is, or starts with, one of the subjects. The rows of a flag or an item say `env=<environment>` first, so
// ask for the subject with it (envSubjects); the rows written before environments existed have no environment and are production's.
func (s *Server) history(w http.ResponseWriter, r *http.Request, p principal, actions []string, app string, subjects ...string) {
	if !p.admin {
		writeErr(w, 403, "only admins can see the change history")
		return
	}
	rows, err := s.hist.recent(r.Context(), app, actions, 400)
	if err != nil {
		s.log.Error("history", "err", err)
		writeErr(w, 500, "query failed")
		return
	}
	out := []auditRow{}
	for _, row := range rows {
		if aboutAny(row.Detail, subjects) {
			out = append(out, row)
			if len(out) == historyLimit {
				break
			}
		}
	}
	writeJSON(w, 200, map[string]any{"history": out})
}

// aboutAny reports whether an audit detail is, or starts with, one of the subjects (no subject at all means every row).
func aboutAny(detail string, subjects []string) bool {
	if len(subjects) == 0 || (len(subjects) == 1 && subjects[0] == "") {
		return true
	}
	for _, sub := range subjects {
		if detail == sub || strings.HasPrefix(detail, sub+" ") {
			return true
		}
	}
	return false
}

// envSubjects are the subjects of a flag or an item (`flag=checkout-banner`) in an environment: its rows say `env=<environment>` before it, and in
// production also the rows from before environments existed, which say nothing about one.
func envSubjects(env, subject string) []string {
	out := []string{"env=" + env + " " + subject}
	if env == environment.Production {
		out = append(out, subject)
	}
	return out
}

// GET /v1/flags/{app}/{key}/history?environment= (admins): the changes of a flag in an environment.
func (s *Server) flagHistory(w http.ResponseWriter, r *http.Request, p principal) {
	env, ok := envParam(w, r)
	if !ok {
		return
	}
	s.history(w, r, p, []string{"flag.save", "flag.delete"}, r.PathValue("app"), envSubjects(env, "flag="+r.PathValue("key"))...)
}

// GET /v1/content/{app}/{id}/history?environment= (admins): the changes of an item in an environment.
func (s *Server) contentHistory(w http.ResponseWriter, r *http.Request, p principal) {
	env, ok := envParam(w, r)
	if !ok {
		return
	}
	s.history(w, r, p, []string{"content.save", "content.delete"}, r.PathValue("app"), envSubjects(env, "item="+r.PathValue("id"))...)
}

func (s *Server) publishContentConfig(ctx context.Context) error {
	items, err := s.cont.allItems(ctx, "")
	if err != nil {
		return err
	}
	if s.publishContent == nil {
		return nil
	}
	now := time.Now().UnixMilli()
	return s.publishContent(ctx, content.Build(items, now, now))
}

type contentView struct {
	content.Item
	ID     string `json:"id"`
	Status string `json:"status"` // off, scheduled, live or expired
}

// GET /v1/content?app=&environment=: the content of a micro app in an environment (any signed-in user; production when it is left out), with where each
// item is in its life.
func (s *Server) listContent(w http.ResponseWriter, r *http.Request, p principal) {
	app, ok := appParam(w, r, true)
	if !ok {
		return
	}
	env, ok := envParam(w, r)
	if !ok {
		return
	}
	items, err := s.cont.items(r.Context(), app, env)
	if err != nil {
		s.log.Error("content list", "err", err)
		writeErr(w, 500, "query failed")
		return
	}
	now := time.Now().UnixMilli()
	sort.Slice(items, func(i, j int) bool { return items[i].ID() < items[j].ID() })
	out := make([]contentView, 0, len(items))
	for _, i := range items {
		out = append(out, contentView{Item: i, ID: i.ID(), Status: content.Status(i, now)})
	}
	writeJSON(w, 200, map[string]any{"items": out, "environment": env, "canEdit": p.admin, "now": now})
}

// PUT /v1/content/{app}/{id}?environment= creates or changes an item in an environment (admins only; production when it is left out). The id is the
// key, and `@locale` after it when the item has a locale.
func (s *Server) putContent(w http.ResponseWriter, r *http.Request, p principal) {
	if !s.adminOnly(w, p) {
		return
	}
	env, ok := envParam(w, r)
	if !ok {
		return
	}
	var in content.Item
	if err := decodeSmall(w, r, &in); err != nil {
		writeErr(w, 400, "the body is an item: key, locale, type, value, severity, enabled, startsAt and endsAt")
		return
	}
	in.App, in.Env = r.PathValue("app"), env
	in.Value = strings.TrimSpace(strings.ReplaceAll(in.Value, "\r\n", "\n"))
	in.UpdatedBy, in.UpdatedAt = p.sub, time.Now().UnixMilli()
	if in.Type != "banner" && in.Type != "notification" {
		in.Severity = "" // only these two have a look of their own
	} else if in.Severity == "" {
		in.Severity = "info"
	}
	if err := content.Validate(in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if in.ID() != r.PathValue("id") {
		writeErr(w, 400, "the id in the address is the key, and @locale after it when there is a locale ("+in.ID()+")")
		return
	}
	if !s.auditFlag(w, r, p, "content.save", in.App, "env="+env+" item="+in.ID()+" type="+in.Type+" enabled="+onOff(in.Enabled)) {
		return
	}
	if err := s.cont.put(r.Context(), in); err != nil {
		s.log.Error("content save", "err", err)
		writeErr(w, 500, "could not save")
		return
	}
	s.savedContent(w, r, in)
}

// DELETE /v1/content/{app}/{id}?environment= (admins only)
func (s *Server) deleteContent(w http.ResponseWriter, r *http.Request, p principal) {
	if !s.adminOnly(w, p) {
		return
	}
	env, ok := envParam(w, r)
	if !ok {
		return
	}
	app, id := r.PathValue("app"), r.PathValue("id")
	if !s.auditFlag(w, r, p, "content.delete", app, "env="+env+" item="+id) {
		return
	}
	if err := s.cont.remove(r.Context(), app, env, id); err != nil {
		writeErr(w, 500, "could not delete")
		return
	}
	s.savedContent(w, r, map[string]string{"app": app, "environment": env, "id": id})
}

// savedContent finishes a write: it is in Mongo, so publish it. A failed publish is answered as 502 with what was saved.
func (s *Server) savedContent(w http.ResponseWriter, r *http.Request, body any) {
	if err := s.publishContentConfig(r.Context()); err != nil {
		s.log.Error("content publish", "err", err)
		writeJSON(w, 502, map[string]any{"error": "saved, but not yet sent to ingest; try again", "item": body})
		return
	}
	writeJSON(w, 200, body)
}
