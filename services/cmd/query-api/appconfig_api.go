package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"sort"
	"strconv"
	"time"
	"unicode/utf8"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"journeyaws/services/internal/appconfig"
)

// Application configuration (App Management > App configuration): one JSON document per micro app, with a version for every edit. A micro app can
// also have a document for each of its backend services (`?service=checkout-api`): it has its own versions, active version and history, is for admins
// only and is never sent to a browser; a backend reads it with its own service key (see ingest).
// One version is
// active, and that is the one browsers get. A new version can be saved ahead of a deployment and made active during it, and an earlier one made active
// again to roll back. Every version, and every activation, is in the history with who and when, and for each element of the document it says in which
// version it was introduced and when it was last changed (see internal/appconfig).
//
// The active version is readable by every signed-in user (browsers get it anyway). Everything that names a person (who wrote a version, the history, where
// each element came from) is for admins only. The configuration is never a secret: keys that look like one are refused.

var errVersionExists = errors.New("that version already exists")

// activeRef says which version of an app is active, and carries its document so it can be published without another read.
type activeRef struct {
	App     string `bson:"_id" json:"app"`
	Version int    `bson:"version" json:"version"`
	Doc     string `bson:"doc" json:"-"`
	At      int64  `bson:"at" json:"at"`
	By      string `bson:"by" json:"by"`
}

type configStore interface {
	versions(ctx context.Context, app string) ([]appconfig.Version, error) // oldest first
	addVersion(ctx context.Context, v appconfig.Version) error             // errVersionExists when the number is taken
	recordActivation(ctx context.Context, app string, version int, a appconfig.Activation) error
	active(ctx context.Context, app string) (activeRef, bool, error)
	setActive(ctx context.Context, r activeRef) error
	actives(ctx context.Context) ([]activeRef, error)
	// scopes lists every scope that has at least one version (to find an app's channels).
	scopes(ctx context.Context) ([]string, error)
	// summaries says, for each scope that has any version, the latest version number and who saved it and when.
	summaries(ctx context.Context, scopes []string) (map[string]scopeSummary, error)
}

// scopeSummary is the newest version of a scope: what the list of an app's configurations shows without reading every version.
type scopeSummary struct {
	Latest   int
	SavedAt  int64
	SavedBy  string
	Versions int
}

type mongoConfig struct{ db *mongo.Database }

func (m *mongoConfig) versions(ctx context.Context, app string) ([]appconfig.Version, error) {
	cur, err := m.db.Collection("app_config_versions").Find(ctx, bson.M{"app": app}, options.Find().SetSort(bson.D{{Key: "version", Value: 1}}).SetLimit(appconfig.MaxVersions+1))
	if err != nil {
		return nil, err
	}
	var out []appconfig.Version
	if err := cur.All(ctx, &out); err != nil {
		return nil, err
	}
	for i := range out {
		out[i].Doc = json.RawMessage(out[i].Raw)
		if out[i].Activations == nil {
			out[i].Activations = []appconfig.Activation{}
		}
	}
	return out, nil
}

func (m *mongoConfig) addVersion(ctx context.Context, v appconfig.Version) error {
	v.Raw = string(v.Doc)
	_, err := m.db.Collection("app_config_versions").InsertOne(ctx, bson.M{
		"_id": v.App + "/" + strconv.Itoa(v.Version), "app": v.App, "version": v.Version, "doc": v.Raw, "note": v.Note, "base": v.Base,
		"createdBy": v.CreatedBy, "createdAt": v.CreatedAt, "counts": v.Counts, "changes": v.Changes, "activations": []appconfig.Activation{},
	})
	if mongo.IsDuplicateKeyError(err) {
		return errVersionExists
	}
	return err
}

func (m *mongoConfig) recordActivation(ctx context.Context, app string, version int, a appconfig.Activation) error {
	_, err := m.db.Collection("app_config_versions").UpdateOne(ctx, bson.M{"_id": app + "/" + strconv.Itoa(version)}, bson.M{"$push": bson.M{"activations": a}})
	return err
}

func (m *mongoConfig) active(ctx context.Context, app string) (activeRef, bool, error) {
	var r activeRef
	err := m.db.Collection("app_config_active").FindOne(ctx, bson.M{"_id": app}).Decode(&r)
	if err == mongo.ErrNoDocuments {
		return r, false, nil
	}
	return r, err == nil, err
}

func (m *mongoConfig) setActive(ctx context.Context, r activeRef) error {
	_, err := m.db.Collection("app_config_active").ReplaceOne(ctx, bson.M{"_id": r.App}, r, options.Replace().SetUpsert(true))
	return err
}

func (m *mongoConfig) actives(ctx context.Context) ([]activeRef, error) {
	cur, err := m.db.Collection("app_config_active").Find(ctx, bson.M{}, options.Find().SetLimit(listCap))
	if err != nil {
		return nil, err
	}
	var out []activeRef
	return out, cur.All(ctx, &out)
}

func (m *mongoConfig) scopes(ctx context.Context) ([]string, error) {
	var out []string
	err := m.db.Collection("app_config_versions").Distinct(ctx, "app", bson.M{}).Decode(&out)
	return out, err
}

func (m *mongoConfig) summaries(ctx context.Context, scopes []string) (map[string]scopeSummary, error) {
	cur, err := m.db.Collection("app_config_versions").Aggregate(ctx, mongo.Pipeline{
		{{Key: "$match", Value: bson.M{"app": bson.M{"$in": scopes}}}},
		{{Key: "$sort", Value: bson.D{{Key: "version", Value: 1}}}},
		{{Key: "$group", Value: bson.M{"_id": "$app", "latest": bson.M{"$last": "$version"}, "savedAt": bson.M{"$last": "$createdAt"}, "savedBy": bson.M{"$last": "$createdBy"}, "versions": bson.M{"$sum": 1}}}},
	})
	if err != nil {
		return nil, err
	}
	var rows []struct {
		ID       string `bson:"_id"`
		Latest   int    `bson:"latest"`
		SavedAt  int64  `bson:"savedAt"`
		SavedBy  string `bson:"savedBy"`
		Versions int    `bson:"versions"`
	}
	if err := cur.All(ctx, &rows); err != nil {
		return nil, err
	}
	out := map[string]scopeSummary{}
	for _, r := range rows {
		out[r.ID] = scopeSummary{Latest: r.Latest, SavedAt: r.SavedAt, SavedBy: r.SavedBy, Versions: r.Versions}
	}
	return out, nil
}

// publishAppConfig writes the active version of every app where ingest reads it. It is safe to repeat.
func (s *Server) publishAppConfig(ctx context.Context) error {
	refs, err := s.cfg.actives(ctx)
	if err != nil {
		return err
	}
	if s.publishCfg == nil {
		return nil
	}
	apps := map[string]appconfig.Active{}
	for _, r := range refs {
		apps[r.App] = appconfig.Active{Version: r.Version, Config: json.RawMessage(r.Doc)}
	}
	return s.publishCfg(ctx, appconfig.Build(apps, time.Now().UnixMilli()))
}

// versionView is a version as the API returns it to an admin, without its document.
type versionView struct {
	appconfig.Version
	// Status: active (the one browsers get now), draft (saved but never made active: ready for a deployment) or inactive (was active before, now replaced).
	Status string `json:"status"`
	// Name is the configuration the version belongs to ("default" for the app's own document and for a backend's).
	Name string `json:"name"`
}

// versionViewOf is a version as the API returns it, saying which configuration it is of.
func versionViewOf(v appconfig.Version, status string) versionView {
	_, name := appconfig.SplitName(v.App)
	return versionView{v, status, name}
}

func statusOf(v appconfig.Version, active int) string {
	switch {
	case v.Version == active:
		return "active"
	case len(v.Activations) == 0:
		return "draft"
	}
	return "inactive"
}

func (s *Server) loadVersions(w http.ResponseWriter, r *http.Request, app string) ([]appconfig.Version, int, bool) {
	vs, err := s.cfg.versions(r.Context(), app)
	if err != nil {
		s.log.Error("app config versions", "err", err)
		writeErr(w, 500, "could not read the configuration")
		return nil, 0, false
	}
	ref, ok, err := s.cfg.active(r.Context(), app)
	if err != nil {
		writeErr(w, 500, "could not read the configuration")
		return nil, 0, false
	}
	if !ok {
		return vs, 0, true
	}
	return vs, ref.Version, true
}

func pathApp(w http.ResponseWriter, r *http.Request) (string, bool) {
	app := r.PathValue("app")
	if !appconfig.AppRe.MatchString(app) {
		writeErr(w, 400, "the app is a short lower case name such as catalog")
		return "", false
	}
	return app, true
}

// channelOf is the channel a request is about (?channel=, stable when absent).
func channelOf(w http.ResponseWriter, r *http.Request) (string, bool) {
	c := r.URL.Query().Get("channel")
	if !appconfig.ValidChannel(c) {
		writeErr(w, 400, "the channel is a short lower case word such as preview, or stable")
		return "", false
	}
	if c == "" {
		c = appconfig.Stable
	}
	return c, true
}

// nameOf is the configuration a request is about (?name=, "default" when absent). A backend service has one configuration and no names.
func nameOf(w http.ResponseWriter, r *http.Request) (string, bool) {
	n := r.URL.Query().Get("name")
	if !appconfig.ValidName(n) {
		writeErr(w, 400, "the name of a configuration is a short lower case word such as limits (letters, digits and dashes), or default")
		return "", false
	}
	if n == "" {
		n = appconfig.DefaultName
	}
	if n != appconfig.DefaultName && r.URL.Query().Get("service") != "" {
		writeErr(w, 400, "a backend service has one configuration")
		return "", false
	}
	return n, true
}

// envDetail starts the detail of an audit row about a configuration with the environment of its scope, and the name of the configuration when it is
// not the default one.
func envDetail(scope string) string {
	_, env := appconfig.SplitEnv(scope)
	base, _ := appconfig.SplitEnv(scope)
	_, name := appconfig.SplitName(base)
	if name != appconfig.DefaultName {
		return "env=" + env + " name=" + name + " "
	}
	return "env=" + env + " "
}

// scopeOf is what the request is about: the micro app's browser document (the default one, or with ?name= a named one), or with ?service= one of its backend services (they have no names), in the channel named by
// ?channel= (stable by default) and the environment named by ?environment= (production by default). The service has to be one of the app's backends
// (SERVICE_APPS), and a backend's document is for admins only.
func (s *Server) scopeOf(w http.ResponseWriter, r *http.Request, p principal, app string) (string, bool) {
	name, ok := nameOf(w, r)
	if !ok {
		return "", false
	}
	channel, ok := channelOf(w, r)
	if !ok {
		return "", false
	}
	env, ok := envParam(w, r)
	if !ok {
		return "", false
	}
	service := r.URL.Query().Get("service")
	if service == "" {
		return appconfig.InEnv(appconfig.InChannel(appconfig.InName(app, name), channel), env), true
	}
	if !appconfig.ServiceRe.MatchString(service) {
		writeErr(w, 400, "the service is a backend service name such as checkout-api")
		return "", false
	}
	if !p.admin {
		writeErr(w, 403, "only admins can see the configuration of a backend")
		return "", false
	}
	if s.serviceApps[service] != app {
		writeErr(w, 404, "no such backend in this app")
		return "", false
	}
	return appconfig.InEnv(appconfig.InChannel(appconfig.Scope(app, service), channel), env), true
}

// namedIn lists the named configurations of an app that have a version in an environment, and the number of them in any channel: with channel set, only
// those that have a version in that channel. The default configuration is not in it.
func (s *Server) namedIn(ctx context.Context, app, channel, env string) ([]string, error) {
	scopes, err := s.cfg.scopes(ctx)
	if err != nil {
		return nil, err
	}
	set := map[string]bool{}
	for _, sc := range scopes {
		if a, svc := appconfig.SplitScope(sc); a != app || svc != "" {
			continue
		}
		if _, e := appconfig.SplitEnv(sc); e != env {
			continue
		}
		base, ch := appconfig.SplitChannel(sc)
		if channel != "" && ch != channel {
			continue
		}
		if _, name := appconfig.SplitName(base); name != appconfig.DefaultName {
			set[name] = true
		}
	}
	out := make([]string, 0, len(set))
	for n := range set {
		out = append(out, n)
	}
	sort.Strings(out)
	return out, nil
}

// targetsOf lists what an app has a configuration for, in a channel and an environment: its browser document (the default configuration), its named
// browser configurations, and one for each of its backends, each with the version that is active, the newest version and who saved it and when. The
// default comes first, then the named ones by name, then the backends by name.
func (s *Server) targetsOf(ctx context.Context, app, channel, env string) ([]map[string]any, error) {
	refs, err := s.cfg.actives(ctx)
	if err != nil {
		return nil, err
	}
	active := map[string]int{}
	for _, r := range refs {
		active[r.App] = r.Version
	}
	var services []string
	for svc, owner := range s.serviceApps {
		if owner == app {
			services = append(services, svc)
		}
	}
	sort.Strings(services)
	named, err := s.namedIn(ctx, app, channel, env)
	if err != nil {
		return nil, err
	}
	type row struct{ service, name, scope string }
	rows := []row{{"", appconfig.DefaultName, appconfig.InEnv(appconfig.InChannel(app, channel), env)}}
	for _, n := range named {
		rows = append(rows, row{"", n, appconfig.InEnv(appconfig.InChannel(appconfig.InName(app, n), channel), env)})
	}
	for _, svc := range services {
		rows = append(rows, row{svc, appconfig.DefaultName, appconfig.InEnv(appconfig.InChannel(appconfig.Scope(app, svc), channel), env)})
	}
	scopes := make([]string, len(rows))
	for i, r := range rows {
		scopes[i] = r.scope
	}
	sums, err := s.cfg.summaries(ctx, scopes)
	if err != nil {
		return nil, err
	}
	out := make([]map[string]any, 0, len(rows))
	for _, r := range rows {
		sum := sums[r.scope]
		out = append(out, map[string]any{"service": r.service, "name": r.name, "version": active[r.scope], "latest": sum.Latest, "versions": sum.Versions, "savedAt": sum.SavedAt, "savedBy": sum.SavedBy})
	}
	return out, nil
}

// GET /v1/app-config/names?app=&environment=&channel= (any signed-in user): the names of an app's configurations that have a version in an environment and
// a channel, the default one first (it is always listed, as stable is among the channels), then the others by name. A named configuration exists as soon
// as a first version has been saved under its name (POST /v1/app-config/{app}/versions?name=checkout-limits).
func (s *Server) appConfigNames(w http.ResponseWriter, r *http.Request, p principal) {
	app, ok := appParam(w, r, true)
	if !ok {
		return
	}
	channel, ok := channelOf(w, r)
	if !ok {
		return
	}
	env, ok := envParam(w, r)
	if !ok {
		return
	}
	named, err := s.namedIn(r.Context(), app, channel, env)
	if err != nil {
		s.log.Error("app config names", "err", err)
		writeErr(w, 500, "could not read the configuration")
		return
	}
	writeJSON(w, 200, map[string]any{"app": app, "environment": env, "channel": channel, "names": append([]string{appconfig.DefaultName}, named...)})
}

// GET /v1/app-config/targets?app= (admins only): what a micro app has a configuration for, for the list of its configurations: the browser document (the
// default configuration), the named ones and each backend, each with its name, its active version, its newest version and who saved it and when.
func (s *Server) appConfigTargets(w http.ResponseWriter, r *http.Request, p principal) {
	if !p.admin {
		writeErr(w, 403, "only admins can see the configuration of a backend")
		return
	}
	app, ok := appParam(w, r, true)
	if !ok {
		return
	}
	channel, ok := channelOf(w, r)
	if !ok {
		return
	}
	env, ok := envParam(w, r)
	if !ok {
		return
	}
	targets, err := s.targetsOf(r.Context(), app, channel, env)
	if err != nil {
		s.log.Error("app config targets", "err", err)
		writeErr(w, 500, "could not read the configuration")
		return
	}
	writeJSON(w, 200, map[string]any{"app": app, "channel": channel, "environment": env, "targets": targets})
}

// GET /v1/app-config/channels?app=&environment= (any signed-in user): the channels an app has a configuration in, in an environment (production when it
// is left out), stable first, then the others by name. Stable is always listed. A channel exists as soon as a version has been saved in it (see
// POST /v1/app-config/{app}/versions?channel=green), in that environment.
func (s *Server) appConfigChannels(w http.ResponseWriter, r *http.Request, p principal) {
	app, ok := appParam(w, r, true)
	if !ok {
		return
	}
	env, ok := envParam(w, r)
	if !ok {
		return
	}
	scopes, err := s.cfg.scopes(r.Context())
	if err != nil {
		s.log.Error("app config channels", "err", err)
		writeErr(w, 500, "could not read the configuration")
		return
	}
	seen := map[string]bool{}
	for _, sc := range scopes {
		if a, _ := appconfig.SplitScope(sc); a == app {
			if _, e := appconfig.SplitEnv(sc); e != env {
				continue
			}
			_, ch := appconfig.SplitChannel(sc)
			seen[ch] = true
		}
	}
	delete(seen, appconfig.Stable)
	names := make([]string, 0, len(seen))
	for c := range seen {
		names = append(names, c)
	}
	sort.Strings(names)
	writeJSON(w, 200, map[string]any{"app": app, "environment": env, "channels": append([]string{appconfig.Stable}, names...)})
}

// GET /v1/app-config?app=: the active configuration of a micro app (any signed-in user), and for admins every version with who saved it and when.
func (s *Server) getAppConfig(w http.ResponseWriter, r *http.Request, p principal) {
	app, ok := appParam(w, r, true)
	if !ok {
		return
	}
	scope, ok := s.scopeOf(w, r, p, app)
	if !ok {
		return
	}
	vs, active, ok := s.loadVersions(w, r, scope)
	if !ok {
		return
	}
	_, service := appconfig.SplitScope(scope)
	_, channel := appconfig.SplitChannel(scope)
	base, env := appconfig.SplitEnv(scope)
	_, name := appconfig.SplitName(base)
	resp := map[string]any{"app": app, "service": service, "name": name, "channel": channel, "environment": env, "canEdit": p.admin, "active": nil}

	var doc json.RawMessage
	for _, v := range vs {
		if v.Version == active {
			doc = v.Doc
		}
	}
	if active > 0 {
		resp["active"] = map[string]any{"version": active, "config": doc}
	}
	if p.admin {
		views := make([]versionView, 0, len(vs))
		for i := len(vs) - 1; i >= 0; i-- { // newest first
			views = append(views, versionViewOf(vs[i], statusOf(vs[i], active)))
		}
		resp["versions"] = views
		resp["latest"] = len(vs)
	}
	writeJSON(w, 200, resp)
}

// GET /v1/app-config/{app}/versions/{n}?against=m (admins only): a version with its document, what it changed from the one before, and for every element
// of the document the version it was introduced in and when it was last changed. With `against`, also what changed between version m and this one.
func (s *Server) getAppConfigVersion(w http.ResponseWriter, r *http.Request, p principal) {
	if !p.admin {
		writeErr(w, 403, "only admins can see the versions and who changed what")
		return
	}
	app, ok := pathApp(w, r)
	if !ok {
		return
	}
	scope, ok := s.scopeOf(w, r, p, app)
	if !ok {
		return
	}
	n, err := strconv.Atoi(r.PathValue("n"))
	if err != nil || n < 1 {
		writeErr(w, 404, "no such version")
		return
	}
	vs, active, ok := s.loadVersions(w, r, scope)
	if !ok {
		return
	}
	var v *appconfig.Version
	for i := range vs {
		if vs[i].Version == n {
			v = &vs[i]
		}
	}
	if v == nil {
		writeErr(w, 404, "no such version")
		return
	}
	changes := v.Changes
	if changes == nil {
		changes = []appconfig.Change{}
	}
	resp := map[string]any{"version": versionViewOf(*v, statusOf(*v, active)), "doc": v.Doc, "changes": changes, "provenance": appconfig.Provenance(vs, n)}
	if against := r.URL.Query().Get("against"); against != "" {
		m, err := strconv.Atoi(against)
		var other *appconfig.Version
		for i := range vs {
			if err == nil && vs[i].Version == m {
				other = &vs[i]
			}
		}
		if other == nil {
			writeErr(w, 404, "no such version to compare with")
			return
		}
		cs, err := appconfig.Diff(other.Doc, v.Doc)
		if err != nil {
			writeErr(w, 500, "could not compare")
			return
		}
		resp["compare"] = map[string]any{"against": m, "changes": cs, "counts": appconfig.CountOf(cs)}
	}
	writeJSON(w, 200, resp)
}

// scopeBase is a scope without its environment (the name and the channel are kept).
func scopeBase(scope string) string {
	base, _ := appconfig.SplitEnv(scope)
	return base
}

// POST /v1/app-config/{app}/versions (admins only) with {"doc": {...}, "note": "...", "base": 3, "activate": false}: save an edit as a new version.
// It does not change what browsers get unless `activate` is true: a version saved ahead is made active later, during a deployment.
func (s *Server) postAppConfigVersion(w http.ResponseWriter, r *http.Request, p principal) {
	if !s.adminOnly(w, p) {
		return
	}
	app, ok := pathApp(w, r)
	if !ok {
		return
	}
	scope, ok := s.scopeOf(w, r, p, app)
	if !ok {
		return
	}
	var in struct {
		Doc      json.RawMessage `json:"doc"`
		Note     string          `json:"note"`
		Base     int             `json:"base"`
		Activate bool            `json:"activate"`
	}
	if err := decodeSmall(w, r, &in); err != nil {
		writeErr(w, 400, `the body is {"doc": {...}, "note": "what changed", "base": 3, "activate": false}`)
		return
	}
	if utf8.RuneCountInString(in.Note) > appconfig.MaxNote {
		writeErr(w, 400, "the note is at most 300 characters")
		return
	}
	canon, err := appconfig.Canonical(in.Doc)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	vs, active, ok := s.loadVersions(w, r, scope)
	if !ok {
		return
	}
	if len(vs) >= appconfig.MaxVersions {
		writeErr(w, 409, "this app has reached the limit of 500 versions")
		return
	}
	if _, name := appconfig.SplitName(scopeBase(scope)); len(vs) == 0 && name != appconfig.DefaultName {
		// the first version creates the configuration: an app has at most MaxNames named ones in an environment
		_, env := appconfig.SplitEnv(scope)
		existing, err := s.namedIn(r.Context(), app, "", env)
		if err != nil {
			s.log.Error("app config names", "err", err)
			writeErr(w, 500, "could not read the configuration")
			return
		}
		for _, n := range existing {
			if n == name {
				existing = nil
				break
			}
		}
		if len(existing) >= appconfig.MaxNames {
			writeErr(w, 409, "an app has at most "+strconv.Itoa(appconfig.MaxNames)+" named configurations in an environment")
			return
		}
	}
	var prev json.RawMessage
	n := len(vs) + 1
	if len(vs) > 0 {
		last := vs[len(vs)-1]
		n = last.Version + 1
		prev = last.Doc
		if appconfig.Same(last.Doc, canon) {
			writeErr(w, 409, "no changes from version "+strconv.Itoa(last.Version))
			return
		}
	}
	changes, err := appconfig.Diff(prev, canon)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	counts := appconfig.CountOf(changes)
	v := appconfig.Version{App: scope, Version: n, Doc: canon, Note: in.Note, Base: in.Base, CreatedBy: p.sub, CreatedAt: time.Now().UnixMilli(), Counts: counts, Changes: changes, Activations: []appconfig.Activation{}}
	if in.Base < 0 || in.Base >= n {
		v.Base = 0
	}
	// Audit first: if the record cannot be written, the version is not saved.
	if !s.auditFlag(w, r, p, "config.version", scope, envDetail(scope)+"version="+strconv.Itoa(n)+" base="+strconv.Itoa(v.Base)+" added="+strconv.Itoa(counts.Added)+" changed="+strconv.Itoa(counts.Changed)+" removed="+strconv.Itoa(counts.Removed)) {
		return
	}
	if err := s.cfg.addVersion(r.Context(), v); err != nil {
		if errors.Is(err, errVersionExists) {
			writeErr(w, 409, "someone saved a version at the same moment: reload and try again")
			return
		}
		s.log.Error("app config save", "err", err)
		writeErr(w, 500, "could not save")
		return
	}
	if in.Activate {
		if status, msg := s.activate(w, r, p, scope, v, active); status != 0 {
			if status > 0 { // -1: the audit row could not be written, and that is already answered
				writeJSON(w, status, map[string]any{"error": msg, "version": versionViewOf(v, "draft")})
			}
			return
		}
		v.Activations = []appconfig.Activation{{At: time.Now().UnixMilli(), By: p.sub}}
		writeJSON(w, 200, versionViewOf(v, "active"))
		return
	}
	writeJSON(w, 200, versionViewOf(v, "draft"))
}

// activate makes a version the active one: audited first, recorded, and published. It returns a status and message when it did not complete.
func (s *Server) activate(w http.ResponseWriter, r *http.Request, p principal, app string, v appconfig.Version, previous int) (int, string) {
	if !s.auditFlag(w, r, p, "config.activate", app, envDetail(app)+"version="+strconv.Itoa(v.Version)+" previous="+strconv.Itoa(previous)) {
		return -1, "" // auditFlag already answered
	}
	now := time.Now().UnixMilli()
	if err := s.cfg.recordActivation(r.Context(), app, v.Version, appconfig.Activation{At: now, By: p.sub}); err != nil {
		s.log.Error("app config activation", "err", err)
		return 500, "could not make it active"
	}
	if err := s.cfg.setActive(r.Context(), activeRef{App: app, Version: v.Version, Doc: string(v.Doc), At: now, By: p.sub}); err != nil {
		s.log.Error("app config active", "err", err)
		return 500, "could not make it active"
	}
	if err := s.publishAppConfig(r.Context()); err != nil {
		s.log.Error("app config publish", "err", err)
		return 502, "it is active, but not yet sent to ingest; try again"
	}
	return 0, ""
}

// POST /v1/app-config/{app}/versions/{n}/activate (admins only): make a version the one browsers get. It is how a version saved ahead goes live during a
// deployment (a pipeline can call it with an admin token), and how an earlier version is brought back to roll back.
func (s *Server) activateAppConfigVersion(w http.ResponseWriter, r *http.Request, p principal) {
	if !s.adminOnly(w, p) {
		return
	}
	app, ok := pathApp(w, r)
	if !ok {
		return
	}
	scope, ok := s.scopeOf(w, r, p, app)
	if !ok {
		return
	}
	n, err := strconv.Atoi(r.PathValue("n"))
	if err != nil || n < 1 {
		writeErr(w, 404, "no such version")
		return
	}
	vs, active, ok := s.loadVersions(w, r, scope)
	if !ok {
		return
	}
	var v *appconfig.Version
	for i := range vs {
		if vs[i].Version == n {
			v = &vs[i]
		}
	}
	if v == nil {
		writeErr(w, 404, "no such version")
		return
	}
	if n == active {
		writeErr(w, 409, "version "+strconv.Itoa(n)+" is already the active version")
		return
	}
	status, msg := s.activate(w, r, p, scope, *v, active)
	switch {
	case status == -1:
		return
	case status != 0:
		writeJSON(w, status, map[string]any{"error": msg, "active": n})
		return
	}
	_, name := appconfig.SplitName(scopeBase(scope))
	writeJSON(w, 200, map[string]any{"app": app, "name": name, "active": n, "previous": active})
}

// GET /v1/app-config/{app}/audit (admins only): the versions saved and the activations of an app, newest first, from the audit trail.
func (s *Server) appConfigAudit(w http.ResponseWriter, r *http.Request, p principal) {
	app, ok := pathApp(w, r)
	if !ok {
		return
	}
	scope, ok := s.scopeOf(w, r, p, app)
	if !ok {
		return
	}
	s.history(w, r, p, []string{"config.version", "config.activate"}, scope, "")
}
