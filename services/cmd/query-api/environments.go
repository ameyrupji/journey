package main

import (
	"context"
	"encoding/json"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"journeyaws/services/internal/model"
)

// Environments. A micro app can run in several (production, staging, dev …) and every event says which one it came from
// (`environment`). Journey configuration keeps, for each micro app, the list in order from production down to the lowest;
// the page shows one environment of each app at a time, the highest by default. A request names the one it wants with
// `env=app:environment,app:environment` and every read of the events is then narrowed to it (see withEnvFilter).

// maxEnvs is how many environments one app can have, and how many picks one request can carry.
const maxEnvs = 12

var appNameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)

// envPick is one app in one environment.
type envPick struct{ App, Env string }

// parseEnvSel reads `env=checkout:staging,shell:production`. Anything that is not a plain app and environment name is dropped.
func parseEnvSel(raw string) []envPick {
	var out []envPick
	seen := map[string]bool{}
	for _, part := range strings.Split(raw, ",") {
		app, env, ok := strings.Cut(strings.TrimSpace(part), ":")
		env = model.NormalizeEnvironment(env)
		if !ok || !appNameRe.MatchString(app) || env == "" || seen[app] || len(out) >= 4*maxEnvs {
			continue
		}
		seen[app] = true
		out = append(out, envPick{app, env})
	}
	return out
}

// envFilterExpr is the condition on `events` for the picks: an app with a pick keeps only that environment (and events that never said which,
// so older data is not hidden); an app without a pick is not narrowed. Only names that passed the checks above are in it, so it is safe as text.
func envFilterExpr(picks []envPick) string {
	if len(picks) == 0 {
		return ""
	}
	var parts, apps []string
	for _, p := range picks {
		parts = append(parts, "(app = '"+p.App+"' AND (environment = '"+p.Env+"' OR environment = ''))")
		apps = append(apps, "'"+p.App+"'")
	}
	parts = append(parts, "app NOT IN ("+strings.Join(apps, ",")+")")
	return strings.Join(parts, " OR ")
}

// withEnvFilter narrows every read of journey.events made with the returned context to the picks. ClickHouse applies the filter to the table
// wherever it is read (sub-queries and joins too), so no query has to know about environments.
func withEnvFilter(ctx context.Context, picks []envPick) context.Context {
	expr := envFilterExpr(picks)
	if expr == "" {
		return ctx
	}
	return clickhouse.Context(ctx, clickhouse.WithSettings(clickhouse.Settings{
		"additional_table_filters": "{'journey.events': '" + strings.ReplaceAll(expr, "'", `\'`) + "'}",
	}))
}

// defaultRank orders environment names nobody has ranked: production first, then what is near it, then the lower ones.
func defaultRank(env string) int {
	switch env {
	case "production", "prod", "live":
		return 0
	case "preprod", "pre-prod", "preproduction", "uat", "stage", "staging":
		return 1
	case "qa", "test", "testing", "integration", "int":
		return 2
	case "dev", "develop", "development":
		return 3
	case "local", "sandbox":
		return 4
	}
	return 2
}

// orderEnvs is the order the app's environments are shown: the saved ones first, in the saved order, then the others seen in the data from the
// highest to the lowest by name.
func orderEnvs(saved, seen []string) []string {
	out := append([]string{}, saved...)
	in := map[string]bool{}
	for _, e := range saved {
		in[e] = true
	}
	var rest []string
	for _, e := range seen {
		if !in[e] {
			rest = append(rest, e)
			in[e] = true
		}
	}
	sort.SliceStable(rest, func(i, j int) bool {
		if a, b := defaultRank(rest[i]), defaultRank(rest[j]); a != b {
			return a < b
		}
		return rest[i] < rest[j]
	})
	return append(out, rest...)
}

// envSource is where the lists are kept (Mongo) and where the environments come from (ClickHouse); a fake in the tests.
type envSource interface {
	saved(ctx context.Context) (map[string][]string, error)
	save(ctx context.Context, app string, list []string, by string) error
	seen(ctx context.Context) (map[string][]string, error)
}

type mongoEnvs struct{ s *Server }

func (m mongoEnvs) saved(ctx context.Context) (map[string][]string, error) {
	var doc struct {
		Apps map[string][]string `bson:"apps"`
	}
	err := m.s.db.Collection("settings").FindOne(ctx, bson.M{"_id": "environments"}).Decode(&doc)
	if err == mongo.ErrNoDocuments {
		return map[string][]string{}, nil
	}
	if doc.Apps == nil {
		doc.Apps = map[string][]string{}
	}
	return doc.Apps, err
}

func (m mongoEnvs) save(ctx context.Context, app string, list []string, by string) error {
	_, err := m.s.db.Collection("settings").UpdateOne(ctx, bson.M{"_id": "environments"},
		bson.M{"$set": bson.M{"apps." + app: list, "updatedBy": by, "updatedAt": time.Now().UnixMilli()}}, options.UpdateOne().SetUpsert(true))
	return err
}

func (m mongoEnvs) seen(ctx context.Context) (map[string][]string, error) {
	rs, err := m.s.ch.Query(ctx, `SELECT app, environment FROM events WHERE environment != '' AND ts >= now() - INTERVAL 400 DAY GROUP BY app, environment ORDER BY app, environment LIMIT 1000`)
	if err != nil {
		return nil, err
	}
	defer rs.Close()
	out := map[string][]string{}
	for rs.Next() {
		var app, env string
		if err := rs.Scan(&app, &env); err != nil {
			return nil, err
		}
		out[app] = append(out[app], env)
	}
	return out, rs.Err()
}

type envApp struct {
	// Environments are the app's environments from the highest (production) to the lowest: the saved order, then what the data shows.
	Environments []string `json:"environments"`
	// Saved is the order an admin saved (empty when nobody has).
	Saved []string `json:"saved"`
	// Seen are the ones the data shows. One that is only saved (a mistyped name, or one that has not reported yet) can be removed;
	// one that is seen would come back from the data.
	Seen []string `json:"seen"`
}

// GET /v1/settings/environments: for each micro app its environments in order, and whether the caller may change them.
func (s *Server) getEnvironments(w http.ResponseWriter, r *http.Request, p principal) {
	saved, err := s.envs.saved(r.Context())
	if err != nil {
		s.log.Error("environments read", "err", err)
		writeErr(w, 500, "could not read the environments")
		return
	}
	seen, err := s.envs.seen(r.Context())
	if err != nil {
		s.log.Error("environments seen", "err", err)
		writeErr(w, 500, "could not read the environments")
		return
	}
	apps := map[string]envApp{}
	for a := range saved {
		apps[a] = envApp{}
	}
	for a := range seen {
		apps[a] = envApp{}
	}
	for a := range apps {
		apps[a] = envApp{Environments: orderEnvs(saved[a], seen[a]), Saved: append([]string{}, saved[a]...), Seen: append([]string{}, seen[a]...)}
	}
	writeJSON(w, 200, map[string]any{"apps": apps, "canEdit": p.admin})
}

// PUT /v1/settings/environments/{app} with {"environments":["production","staging","dev"]}: the order for an app, highest first (admins only).
func (s *Server) putEnvironments(w http.ResponseWriter, r *http.Request, p principal) {
	if !p.admin {
		writeErr(w, 403, "only admins can change the Journey settings")
		return
	}
	app := r.PathValue("app")
	if !appNameRe.MatchString(app) {
		writeErr(w, 404, "no such app")
		return
	}
	var in struct {
		Environments []string `json:"environments"`
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxSettingBody))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&in); err != nil || in.Environments == nil || len(in.Environments) > maxEnvs {
		writeErr(w, 400, `the body is {"environments": ["production", "staging"]}, at most 12 names`)
		return
	}
	var list []string
	seen := map[string]bool{}
	for _, e := range in.Environments {
		n := model.NormalizeEnvironment(e)
		if n == "" || n != strings.ToLower(strings.TrimSpace(e)) {
			writeErr(w, 400, "an environment is a short name of letters, digits, \".\", \"_\" or \"-\" (like production or staging)")
			return
		}
		if seen[n] {
			writeErr(w, 400, "an environment is listed twice: "+n)
			return
		}
		seen[n] = true
		list = append(list, n)
	}
	if err := s.auditErr(r.Context(), p.sub, "settings.environments", "", app, strings.Join(list, ">")); err != nil {
		s.log.Error("environments audit", "err", err)
		writeErr(w, 503, "could not record the change; try again")
		return
	}
	if list == nil {
		list = []string{}
	}
	if err := s.envs.save(r.Context(), app, list, p.sub); err != nil {
		s.log.Error("environments save", "err", err)
		writeErr(w, 500, "could not save the environments")
		return
	}
	s.getEnvironments(w, r, p)
}

// envSessionFilter is the Mongo condition for the sessions in the environments picked: a session is in when one of its apps ran in the
// environment picked for it (a session kept from before environments existed, with no `envs`, stays in). Nil when there is no pick.
func envSessionFilter(picks []envPick) bson.M {
	if len(picks) == 0 {
		return nil
	}
	pairs := make([]string, 0, len(picks))
	for _, pk := range picks {
		pairs = append(pairs, pk.App+":"+pk.Env)
	}
	return bson.M{"$or": bson.A{bson.M{"envs": bson.M{"$in": pairs}}, bson.M{"envs": bson.M{"$exists": false}}}}
}
