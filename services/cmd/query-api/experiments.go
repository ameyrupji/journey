package main

import (
	"context"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"journeyaws/services/internal/environment"
	"journeyaws/services/internal/flags"
)

// Flags, experiments and layers, per micro app (the Flags, Experiment and Layers pages). Flags are also per environment (production, staging ...): the
// same key can exist in several, and an environment with none serves none. Experiments and layers are per app: an experiment runs on the flag with
// its key in every environment where that flag exists and is on. Admins define them; they are kept in Mongo and
// published to the bucket (config/flags.json), where ingest picks them up and serves them to the SDK, which decides the variant of each
// session itself (see internal/flags). Sessions that were exposed to a flag send a flag.exposure event; an experiment's results are
// counted from those events and a goal event (see experiments_ch.go). Reading is open to every signed-in user: a flag's key, its
// variants and the number of sessions in each are configuration and counts, not data about a person.

// flagStore is the persistence these handlers need.
type flagStore interface {
	flags(ctx context.Context, app, env string) ([]flags.Flag, error) // one environment (env is a name, "production" included)
	allFlags(ctx context.Context, app string) ([]flags.Flag, error)   // every environment; app "" is every app
	putFlag(ctx context.Context, f flags.Flag) error                  // f.Env is the environment
	deleteFlag(ctx context.Context, app, env, key string) error
	layers(ctx context.Context, app string) ([]flags.Layer, error)
	putLayer(ctx context.Context, l flags.Layer) error
	deleteLayer(ctx context.Context, app, id string) error
	experiments(ctx context.Context, app string) ([]flags.Experiment, error)
	experiment(ctx context.Context, id string) (flags.Experiment, bool, error)
	putExperiment(ctx context.Context, e flags.Experiment) error
	deleteExperiment(ctx context.Context, id string) error
}

type mongoFlags struct{ db *mongo.Database }

const listCap = 1000

func (m *mongoFlags) list(ctx context.Context, coll, app string, out any) error {
	filter := bson.M{}
	if app != "" {
		filter["app"] = app
	}
	cur, err := m.db.Collection(coll).Find(ctx, filter, options.Find().SetLimit(listCap))
	if err != nil {
		return err
	}
	return cur.All(ctx, out)
}

func (m *mongoFlags) put(ctx context.Context, coll, id string, doc any) error {
	_, err := m.db.Collection(coll).ReplaceOne(ctx, bson.M{"_id": id}, doc, options.Replace().SetUpsert(true))
	return err
}

// envMatch is the Mongo condition for the documents of one environment. Production also matches a document with no environment at all: what was
// saved before environments existed is production.
func envMatch(env string) bson.M {
	if environment.Norm(env) == environment.Production {
		return bson.M{"env": bson.M{"$in": bson.A{nil, "", environment.Production}}}
	}
	return bson.M{"env": env}
}

// envID is the `_id` of a document of an app in an environment: production keeps the id it always had, another environment adds its name.
func envID(app, env, id string) string {
	if environment.Norm(env) == environment.Production {
		return app + "/" + id
	}
	return app + "/" + env + "/" + id
}

func (m *mongoFlags) flags(ctx context.Context, app, env string) ([]flags.Flag, error) {
	filter := envMatch(env)
	if app != "" {
		filter["app"] = app
	}
	cur, err := m.db.Collection("flags").Find(ctx, filter, options.Find().SetLimit(listCap))
	if err != nil {
		return nil, err
	}
	var out []flags.Flag
	return out, cur.All(ctx, &out)
}
func (m *mongoFlags) allFlags(ctx context.Context, app string) ([]flags.Flag, error) {
	var out []flags.Flag
	return out, m.list(ctx, "flags", app, &out)
}
func (m *mongoFlags) putFlag(ctx context.Context, f flags.Flag) error {
	f.Env = environment.Norm(f.Env)
	return m.put(ctx, "flags", envID(f.App, f.Env, f.Key), f)
}
func (m *mongoFlags) deleteFlag(ctx context.Context, app, env, key string) error {
	_, err := m.db.Collection("flags").DeleteOne(ctx, bson.M{"_id": envID(app, env, key)})
	return err
}
func (m *mongoFlags) layers(ctx context.Context, app string) ([]flags.Layer, error) {
	var out []flags.Layer
	return out, m.list(ctx, "layers", app, &out)
}
func (m *mongoFlags) putLayer(ctx context.Context, l flags.Layer) error {
	return m.put(ctx, "layers", l.App+"/"+l.ID, l)
}
func (m *mongoFlags) deleteLayer(ctx context.Context, app, id string) error {
	_, err := m.db.Collection("layers").DeleteOne(ctx, bson.M{"_id": app + "/" + id})
	return err
}
func (m *mongoFlags) experiments(ctx context.Context, app string) ([]flags.Experiment, error) {
	var out []flags.Experiment
	return out, m.list(ctx, "experiments", app, &out)
}
func (m *mongoFlags) experiment(ctx context.Context, id string) (flags.Experiment, bool, error) {
	var e flags.Experiment
	err := m.db.Collection("experiments").FindOne(ctx, bson.M{"_id": id}).Decode(&e)
	if err == mongo.ErrNoDocuments {
		return e, false, nil
	}
	return e, err == nil, err
}
func (m *mongoFlags) deleteExperiment(ctx context.Context, id string) error {
	_, err := m.db.Collection("experiments").DeleteOne(ctx, bson.M{"_id": id})
	return err
}
func (m *mongoFlags) putExperiment(ctx context.Context, e flags.Experiment) error {
	return m.put(ctx, "experiments", e.ID, e)
}

// flagScan is where exposures and goals are counted (ClickHouse; a fake in the tests).
type flagScan interface {
	// exposures: sessions per flag and variant for an app in an environment in the period (sessions that never said which environment count in every one,
	// as in the other pages).
	exposures(ctx context.Context, app, env string, fromMs, toMs int64) (map[string][]flags.Counts, error)
	// results: for each variant of the experiment's flag, the sessions exposed to it in the experiment and how many reached the goal, and the
	// same by day (of first exposure).
	results(ctx context.Context, e flags.Experiment, variants []string, toMs int64) ([]flags.Counts, []dayCounts, error)
}

type dayCounts struct {
	Day  int64          `json:"day"` // UTC midnight, epoch ms
	Arms []flags.Counts `json:"arms"`
}

func (s *Server) adminOnly(w http.ResponseWriter, p principal) bool {
	if !p.admin {
		writeErr(w, 403, "only admins can change flags, experiments and layers")
		return false
	}
	return true
}

// publishFlagConfig writes the current definitions where ingest reads them. It is safe to repeat.
func (s *Server) publishFlagConfig(ctx context.Context) error {
	fl, err := s.fl.allFlags(ctx, "")
	if err != nil {
		return err
	}
	ex, err := s.fl.experiments(ctx, "")
	if err != nil {
		return err
	}
	if s.publishFlags == nil {
		return nil
	}
	return s.publishFlags(ctx, flags.Build(fl, ex, time.Now().UnixMilli()))
}

// saved finishes a write: the change is in Mongo, so publish it. A failed publish is answered as 502 with what was saved, so nobody
// believes a flag is live that ingest cannot see yet.
func (s *Server) saved(w http.ResponseWriter, r *http.Request, what string, body any) {
	if err := s.publishFlagConfig(r.Context()); err != nil {
		s.log.Error("flags publish", "err", err)
		writeJSON(w, 502, map[string]any{"error": "saved, but not yet sent to ingest; try again", what: body})
		return
	}
	writeJSON(w, 200, body)
}

func (s *Server) auditFlag(w http.ResponseWriter, r *http.Request, p principal, action, app, detail string) bool {
	// Audit first: if the record cannot be written, the change is not made.
	if err := s.auditErr(r.Context(), p.sub, action, "", app, detail); err != nil {
		s.log.Error("flags audit", "err", err)
		writeErr(w, 503, "could not record the change; try again")
		return false
	}
	return true
}

func appParam(w http.ResponseWriter, r *http.Request, required bool) (string, bool) {
	app := r.URL.Query().Get("app")
	if app == "" && !required {
		return "", true
	}
	if !flags.AppRe.MatchString(app) {
		writeErr(w, 400, "app is required, a short lower case name such as catalog")
		return "", false
	}
	return app, true
}

// envParam reads ?environment=: production when it is left out, a 400 when it is not a plain environment name.
func envParam(w http.ResponseWriter, r *http.Request) (string, bool) {
	e := r.URL.Query().Get("environment")
	if !environment.Valid(e) {
		writeErr(w, 400, "the environment is a short lower case name such as production")
		return "", false
	}
	return environment.Norm(e), true
}

// representative gives one flag for each key of a list that has the flags of every environment: the one in production when there is one, else the one
// in the environment that comes first by name. An experiment works on the flag by key, so where it needs a definition (the variants it is counted
// by) it takes this one.
func representative(all []flags.Flag) []flags.Flag {
	best := map[string]flags.Flag{}
	for _, f := range all {
		cur, ok := best[f.Key]
		fe, ce := environment.Norm(f.Env), environment.Norm(cur.Env)
		if !ok || fe == environment.Production || (ce != environment.Production && fe < ce) {
			best[f.Key] = f
		}
	}
	out := make([]flags.Flag, 0, len(best))
	for _, f := range best {
		out = append(out, f)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Key < out[j].Key })
	return out
}

// repFlags is representative(all the flags of an app).
func (s *Server) repFlags(ctx context.Context, app string) ([]flags.Flag, error) {
	all, err := s.fl.allFlags(ctx, app)
	if err != nil {
		return nil, err
	}
	return representative(all), nil
}

// ---------------------------------------------------------------- flags

type flagView struct {
	flags.Flag
	Exposures  []flags.Counts `json:"exposures"` // sessions per variant in the period (the Goals field of Counts is not used)
	Experiment *flagExp       `json:"experiment,omitempty"`
}

type flagExp struct {
	ID     string `json:"id"`
	Status string `json:"status"`
	Name   string `json:"name"`
}

// GET /v1/flags?app=&environment=&from=&to=: the flags of an app in an environment (production when it is left out; default the past 7 days for the
// exposure counts).
func (s *Server) listFlags(w http.ResponseWriter, r *http.Request, p principal) {
	app, ok := appParam(w, r, true)
	if !ok {
		return
	}
	env, ok := envParam(w, r)
	if !ok {
		return
	}
	from, to, msg := pagesRange(r.URL.Query())
	if msg != "" {
		writeErr(w, 400, msg)
		return
	}
	fl, err := s.fl.flags(r.Context(), app, env)
	if err == nil {
		var ex []flags.Experiment
		var exp map[string][]flags.Counts
		if ex, err = s.fl.experiments(r.Context(), app); err == nil {
			if exp, err = s.flScan.exposures(r.Context(), app, env, from, to); err == nil {
				sort.Slice(fl, func(i, j int) bool { return fl[i].Key < fl[j].Key })
				out := make([]flagView, 0, len(fl))
				latest := map[string]int64{}
				for _, f := range fl {
					v := flagView{Flag: f, Exposures: exp[f.Key]}
					if v.Exposures == nil {
						v.Exposures = []flags.Counts{}
					}
					for _, e := range ex { // the running experiment on it, else the newest
						if e.Flag != f.Key {
							continue
						}
						if v.Experiment == nil || e.Status == flags.StatusRun || (v.Experiment.Status != flags.StatusRun && e.CreatedAt > latest[f.Key]) {
							v.Experiment = &flagExp{e.ID, e.Status, e.Name}
							latest[f.Key] = e.CreatedAt
						}
					}
					out = append(out, v)
				}
				writeJSON(w, 200, map[string]any{"from": from, "to": to, "environment": env, "flags": out, "canEdit": p.admin})
				return
			}
		}
	}
	s.log.Error("flags list", "err", err)
	writeErr(w, 500, "query failed")
}

// PUT /v1/flags/{app}/{key}?environment= creates or changes a flag in an environment (admins only; production when it is left out). The body has the
// fields of a flag; app and key come from the path.
func (s *Server) putFlag(w http.ResponseWriter, r *http.Request, p principal) {
	if !s.adminOnly(w, p) {
		return
	}
	env, ok := envParam(w, r)
	if !ok {
		return
	}
	var in flags.Flag
	if err := decodeSmall(w, r, &in); err != nil {
		writeErr(w, 400, "the body is a flag: name, description, enabled, rollout, default and variants")
		return
	}
	in.App, in.Env, in.Key = r.PathValue("app"), env, r.PathValue("key")
	in.UpdatedBy, in.UpdatedAt = p.sub, time.Now().UnixMilli()
	if err := flags.ValidateFlag(in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	// A flag with a running experiment keeps its variants: changing them mid-test would make the results meaningless. The experiment runs on the
	// flag with this key in every environment, so in an environment that has none yet the new one has to give the variants the others give.
	ex, err := s.fl.experiments(r.Context(), in.App)
	if err != nil {
		writeErr(w, 500, "could not read the experiments")
		return
	}
	cur, _ := s.fl.flags(r.Context(), in.App, env)
	var elsewhere []flags.Flag
	for _, e := range ex {
		if e.Flag != in.Key || e.Status != flags.StatusRun {
			continue
		}
		have := false
		for _, c := range cur {
			if c.Key == in.Key {
				have = true
				if !sameVariants(c, in) {
					writeErr(w, 409, "the flag has a running experiment ("+e.ID+"): end it before changing the variants, weights or default")
					return
				}
			}
		}
		if !have {
			if elsewhere == nil {
				elsewhere, _ = s.repFlags(r.Context(), in.App)
			}
			if c, found := findFlag(elsewhere, in.Key); found && !sameVariants(c, in) {
				writeErr(w, 409, "the flag has a running experiment ("+e.ID+") that runs on it in every environment: give it the same variants, weights and default as in "+environment.Norm(c.Env))
				return
			}
		}
	}
	if !s.auditFlag(w, r, p, "flag.save", in.App, fmt.Sprintf("env=%s flag=%s enabled=%t rollout=%g default=%s variants=%s", env, in.Key, in.Enabled, in.Rollout, in.Default, variantsText(in.Variants))) {
		return
	}
	if err := s.fl.putFlag(r.Context(), in); err != nil {
		s.log.Error("flag save", "err", err)
		writeErr(w, 500, "could not save")
		return
	}
	s.saved(w, r, "flag", in)
}

func sameVariants(a, b flags.Flag) bool {
	if a.Default != b.Default || len(a.Variants) != len(b.Variants) {
		return false
	}
	for i := range a.Variants {
		if a.Variants[i] != b.Variants[i] {
			return false
		}
	}
	return true
}

// DELETE /v1/flags/{app}/{key}?environment= (admins only), refused while an experiment that is not over uses the key (it runs on the flag in every
// environment, so it is refused whichever environment it is deleted in).
func (s *Server) deleteFlag(w http.ResponseWriter, r *http.Request, p principal) {
	if !s.adminOnly(w, p) {
		return
	}
	env, ok := envParam(w, r)
	if !ok {
		return
	}
	app, key := r.PathValue("app"), r.PathValue("key")
	ex, err := s.fl.experiments(r.Context(), app)
	if err != nil {
		writeErr(w, 500, "could not read the experiments")
		return
	}
	for _, e := range ex {
		if e.Flag == key && e.Status != flags.StatusEnded {
			writeErr(w, 409, "the experiment "+e.ID+" uses this flag: end or delete it first")
			return
		}
	}
	if !s.auditFlag(w, r, p, "flag.delete", app, "env="+env+" flag="+key) {
		return
	}
	if err := s.fl.deleteFlag(r.Context(), app, env, key); err != nil {
		writeErr(w, 500, "could not delete")
		return
	}
	s.saved(w, r, "flag", map[string]string{"app": app, "environment": env, "key": key})
}

// ---------------------------------------------------------------- layers

type layerView struct {
	flags.Layer
	Experiments []layerExp `json:"experiments"`
	Used        float64    `json:"used"` // percent of the layer owned by running experiments
}

type layerExp struct {
	ID         string  `json:"id"`
	Name       string  `json:"name"`
	Flag       string  `json:"flag"`
	Status     string  `json:"status"`
	Traffic    float64 `json:"traffic"`
	LayerStart int     `json:"layerStart"`
}

// GET /v1/layers?app=: the layers of an app, with the experiments in each and how much of the layer is taken.
func (s *Server) listLayers(w http.ResponseWriter, r *http.Request, p principal) {
	app, ok := appParam(w, r, true)
	if !ok {
		return
	}
	ls, err := s.fl.layers(r.Context(), app)
	var ex []flags.Experiment
	if err == nil {
		ex, err = s.fl.experiments(r.Context(), app)
	}
	if err != nil {
		s.log.Error("layers list", "err", err)
		writeErr(w, 500, "query failed")
		return
	}
	sort.Slice(ls, func(i, j int) bool { return ls[i].ID < ls[j].ID })
	out := make([]layerView, 0, len(ls))
	for _, l := range ls {
		v := layerView{Layer: l, Experiments: []layerExp{}}
		for _, e := range ex {
			if e.Layer != l.ID {
				continue
			}
			v.Experiments = append(v.Experiments, layerExp{e.ID, e.Name, e.Flag, e.Status, e.Traffic, e.LayerStart})
			if e.Status == flags.StatusRun {
				v.Used += e.Traffic
			}
		}
		sort.Slice(v.Experiments, func(i, j int) bool {
			return v.Experiments[i].LayerStart < v.Experiments[j].LayerStart || (v.Experiments[i].LayerStart == v.Experiments[j].LayerStart && v.Experiments[i].ID < v.Experiments[j].ID)
		})
		out = append(out, v)
	}
	writeJSON(w, 200, map[string]any{"layers": out, "canEdit": p.admin})
}

// PUT /v1/layers/{app}/{id} creates or renames a layer (admins only).
func (s *Server) putLayer(w http.ResponseWriter, r *http.Request, p principal) {
	if !s.adminOnly(w, p) {
		return
	}
	var in flags.Layer
	if err := decodeSmall(w, r, &in); err != nil {
		writeErr(w, 400, "the body is a layer: name and description")
		return
	}
	in.App, in.ID = r.PathValue("app"), r.PathValue("id")
	in.UpdatedBy, in.UpdatedAt = p.sub, time.Now().UnixMilli()
	if err := flags.ValidateLayer(in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if !s.auditFlag(w, r, p, "layer.save", in.App, "layer="+in.ID) {
		return
	}
	if err := s.fl.putLayer(r.Context(), in); err != nil {
		writeErr(w, 500, "could not save")
		return
	}
	writeJSON(w, 200, in) // a layer on its own changes nothing ingest serves, so there is nothing to publish
}

// DELETE /v1/layers/{app}/{id} (admins only), refused while an experiment that is not over is in it.
func (s *Server) deleteLayer(w http.ResponseWriter, r *http.Request, p principal) {
	if !s.adminOnly(w, p) {
		return
	}
	app, id := r.PathValue("app"), r.PathValue("id")
	ex, err := s.fl.experiments(r.Context(), app)
	if err != nil {
		writeErr(w, 500, "could not read the experiments")
		return
	}
	for _, e := range ex {
		if e.Layer == id && e.Status != flags.StatusEnded {
			writeErr(w, 409, "the experiment "+e.ID+" is in this layer: end it or move it out first")
			return
		}
	}
	if !s.auditFlag(w, r, p, "layer.delete", app, "layer="+id) {
		return
	}
	if err := s.fl.deleteLayer(r.Context(), app, id); err != nil {
		writeErr(w, 500, "could not delete")
		return
	}
	writeJSON(w, 200, map[string]string{"app": app, "id": id})
}

// ---------------------------------------------------------------- experiments

type experimentRow struct {
	flags.Experiment
	Sessions uint64 `json:"sessions"` // exposed so far
}

// GET /v1/experiments?app=: the experiments of an app (every app when none is given), newest first.
func (s *Server) listExperiments(w http.ResponseWriter, r *http.Request, p principal) {
	app, ok := appParam(w, r, false)
	if !ok {
		return
	}
	ex, err := s.fl.experiments(r.Context(), app)
	if err != nil {
		s.log.Error("experiments list", "err", err)
		writeErr(w, 500, "query failed")
		return
	}
	sort.Slice(ex, func(i, j int) bool {
		return ex[i].CreatedAt > ex[j].CreatedAt || (ex[i].CreatedAt == ex[j].CreatedAt && ex[i].ID < ex[j].ID)
	})
	out := make([]experimentRow, 0, len(ex))
	fl := map[string][]flags.Flag{}
	for _, e := range ex {
		row := experimentRow{Experiment: e}
		if e.Status != flags.StatusDraft {
			if _, ok := fl[e.App]; !ok {
				fl[e.App], _ = s.repFlags(r.Context(), e.App)
			}
			counts, _, err := s.flScan.results(r.Context(), e, variantKeys(fl[e.App], e.Flag), time.Now().UnixMilli())
			if err != nil {
				s.log.Error("experiment counts", "err", err)
				writeErr(w, 500, "query failed")
				return
			}
			for _, c := range counts {
				row.Sessions += c.N
			}
		}
		out = append(out, row)
	}
	writeJSON(w, 200, map[string]any{"experiments": out, "canEdit": p.admin})
}

func variantKeys(fl []flags.Flag, key string) []string {
	for _, f := range fl {
		if f.Key == key {
			out := make([]string, len(f.Variants))
			for i, v := range f.Variants {
				out[i] = v.Key
			}
			return out
		}
	}
	return nil
}

func findFlag(fl []flags.Flag, key string) (flags.Flag, bool) {
	for _, f := range fl {
		if f.Key == key {
			return f, true
		}
	}
	return flags.Flag{}, false
}

// GET /v1/experiments/{id}: the experiment, its flag, and the results so far.
func (s *Server) getExperiment(w http.ResponseWriter, r *http.Request, p principal) {
	e, ok, err := s.fl.experiment(r.Context(), r.PathValue("id"))
	if err != nil {
		writeErr(w, 500, "query failed")
		return
	}
	if !ok {
		writeErr(w, 404, "no such experiment")
		return
	}
	fl, err := s.repFlags(r.Context(), e.App)
	if err != nil {
		writeErr(w, 500, "query failed")
		return
	}
	f, _ := findFlag(fl, e.Flag)
	resp := map[string]any{"experiment": e, "flag": f, "canEdit": p.admin}
	if e.Status != flags.StatusDraft {
		counts, days, err := s.flScan.results(r.Context(), e, variantKeys(fl, e.Flag), time.Now().UnixMilli())
		if err != nil {
			s.log.Error("experiment results", "err", err)
			writeErr(w, 500, "query failed")
			return
		}
		weights := map[string]float64{}
		for _, v := range f.Variants {
			weights[v.Key] = v.Weight
		}
		resp["results"] = flags.Analyze(counts, f.Default, weights, e.Goal.Direction == "down")
		resp["daily"] = days
	}
	writeJSON(w, 200, resp)
}

// PUT /v1/experiments/{id} creates or changes an experiment (admins only). While it is a draft anything can change; once it has started
// only its name and hypothesis can.
func (s *Server) putExperiment(w http.ResponseWriter, r *http.Request, p principal) {
	if !s.adminOnly(w, p) {
		return
	}
	var in flags.Experiment
	if err := decodeSmall(w, r, &in); err != nil {
		writeErr(w, 400, "the body is an experiment: app, name, hypothesis, flag, goal, layer and traffic")
		return
	}
	in.ID = r.PathValue("id")
	cur, exists, err := s.fl.experiment(r.Context(), in.ID)
	if err != nil {
		writeErr(w, 500, "could not read the experiment")
		return
	}
	now := time.Now().UnixMilli()
	if exists {
		if cur.Status != flags.StatusDraft {
			cur.Name, cur.Hypothesis, cur.UpdatedAt = in.Name, in.Hypothesis, now
			if strings.TrimSpace(cur.Name) == "" || len(cur.Name) > 80 || len(cur.Hypothesis) > 400 {
				writeErr(w, 400, "the name is required (up to 80 characters), the hypothesis at most 400")
				return
			}
			if !s.auditFlag(w, r, p, "experiment.save", cur.App, "experiment="+cur.ID+" (name only)") {
				return
			}
			if err := s.fl.putExperiment(r.Context(), cur); err != nil {
				writeErr(w, 500, "could not save")
				return
			}
			writeJSON(w, 200, cur)
			return
		}
		in.App, in.CreatedAt, in.CreatedBy = cur.App, cur.CreatedAt, cur.CreatedBy
	} else {
		in.CreatedAt, in.CreatedBy = now, p.sub
	}
	in.Status, in.LayerStart, in.StartedAt, in.EndedAt, in.UpdatedAt = flags.StatusDraft, 0, 0, 0, now
	if err := flags.ValidateExperiment(in); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	fl, err := s.repFlags(r.Context(), in.App)
	if err == nil {
		if _, ok := findFlag(fl, in.Flag); !ok {
			writeErr(w, 400, "the flag "+in.Flag+" does not exist in "+in.App+" (in any environment): create it first")
			return
		}
		if in.Layer != "" {
			var ls []flags.Layer
			if ls, err = s.fl.layers(r.Context(), in.App); err == nil {
				found := false
				for _, l := range ls {
					found = found || l.ID == in.Layer
				}
				if !found {
					writeErr(w, 400, "the layer "+in.Layer+" does not exist in "+in.App)
					return
				}
			}
		}
	}
	if err != nil {
		writeErr(w, 500, "could not read the flags")
		return
	}
	if !s.auditFlag(w, r, p, "experiment.save", in.App, "experiment="+in.ID+" flag="+in.Flag) {
		return
	}
	if err := s.fl.putExperiment(r.Context(), in); err != nil {
		writeErr(w, 500, "could not save")
		return
	}
	writeJSON(w, 200, in) // a draft is not published
}

// atFromBody reads the optional {"at": epoch ms} of start and end: when the experiment really began or ended, for one that was already running
// before it was put into Journey. It cannot be in the future, or more than 90 days back. No body means now.
func atFromBody(w http.ResponseWriter, r *http.Request, now int64) (int64, bool) {
	if r.ContentLength == 0 {
		return now, true
	}
	var in struct {
		At *int64 `json:"at"`
	}
	if err := decodeSmall(w, r, &in); err != nil {
		writeErr(w, 400, `the body is empty, or {"at": <epoch ms>}`)
		return 0, false
	}
	if in.At == nil {
		return now, true
	}
	if *in.At > now || *in.At < now-90*24*3600*1000 {
		writeErr(w, 400, "at is when it really began or ended: not in the future, and at most 90 days back")
		return 0, false
	}
	return *in.At, true
}

// POST /v1/experiments/{id}/start (admins only): a draft starts running. It needs its flag, no other running experiment on that flag, and
// (with a layer) room in the layer; its slice of the layer is fixed here.
func (s *Server) startExperiment(w http.ResponseWriter, r *http.Request, p principal) {
	if !s.adminOnly(w, p) {
		return
	}
	e, ok, err := s.fl.experiment(r.Context(), r.PathValue("id"))
	if err != nil {
		writeErr(w, 500, "could not read the experiment")
		return
	}
	if !ok {
		writeErr(w, 404, "no such experiment")
		return
	}
	if e.Status != flags.StatusDraft {
		writeErr(w, 409, "only a draft can be started; an experiment that has run cannot be started again (copy it into a new one)")
		return
	}
	everyEnv, err := s.fl.allFlags(r.Context(), e.App)
	fl := representative(everyEnv)
	var all []flags.Experiment
	if err == nil {
		all, err = s.fl.experiments(r.Context(), e.App)
	}
	if err != nil {
		writeErr(w, 500, "could not read the flags")
		return
	}
	if _, found := findFlag(fl, e.Flag); !found {
		writeErr(w, 409, "the flag "+e.Flag+" no longer exists")
		return
	}
	on := false // the experiment runs on the flag in every environment where it is on: it needs to be on in at least one
	for _, f := range everyEnv {
		on = on || (f.Key == e.Flag && f.Enabled)
	}
	if !on {
		writeErr(w, 409, "the flag "+e.Flag+" is off in every environment: turn it on to start the experiment")
		return
	}
	var inLayer []flags.Experiment
	for _, o := range all {
		if o.ID == e.ID || o.Status != flags.StatusRun {
			continue
		}
		if o.Flag == e.Flag {
			writeErr(w, 409, "the experiment "+o.ID+" is already running on this flag")
			return
		}
		if e.Layer != "" && o.Layer == e.Layer {
			inLayer = append(inLayer, o)
		}
	}
	if e.Layer != "" {
		at := flags.FreeStart(inLayer, e.Width())
		if at < 0 {
			writeErr(w, 409, fmt.Sprintf("the layer has no room for %g%% of its traffic: lower the traffic or end a running experiment in it", e.Traffic))
			return
		}
		e.LayerStart = at
	}
	now := time.Now().UnixMilli()
	at, ok := atFromBody(w, r, now)
	if !ok {
		return
	}
	if !s.auditFlag(w, r, p, "experiment.start", e.App, "experiment="+e.ID) {
		return
	}
	e.Status, e.StartedAt, e.UpdatedAt = flags.StatusRun, at, now
	if err := s.fl.putExperiment(r.Context(), e); err != nil {
		writeErr(w, 500, "could not save")
		return
	}
	s.saved(w, r, "experiment", e)
}

// POST /v1/experiments/{id}/end (admins only): a running experiment stops. Its flag goes on serving as it is, and its results stay.
func (s *Server) endExperiment(w http.ResponseWriter, r *http.Request, p principal) {
	if !s.adminOnly(w, p) {
		return
	}
	e, ok, err := s.fl.experiment(r.Context(), r.PathValue("id"))
	if err != nil {
		writeErr(w, 500, "could not read the experiment")
		return
	}
	if !ok {
		writeErr(w, 404, "no such experiment")
		return
	}
	if e.Status != flags.StatusRun {
		writeErr(w, 409, "only a running experiment can be ended")
		return
	}
	now := time.Now().UnixMilli()
	at, ok := atFromBody(w, r, now)
	if !ok {
		return
	}
	if at < e.StartedAt {
		writeErr(w, 400, "an experiment cannot end before it started")
		return
	}
	if !s.auditFlag(w, r, p, "experiment.end", e.App, "experiment="+e.ID) {
		return
	}
	e.Status, e.EndedAt, e.UpdatedAt = flags.StatusEnded, at, now
	if err := s.fl.putExperiment(r.Context(), e); err != nil {
		writeErr(w, 500, "could not save")
		return
	}
	s.saved(w, r, "experiment", e)
}

// DELETE /v1/experiments/{id} (admins only): a draft that was never started. Results of an experiment that ran are kept.
func (s *Server) deleteExperiment(w http.ResponseWriter, r *http.Request, p principal) {
	if !s.adminOnly(w, p) {
		return
	}
	e, ok, err := s.fl.experiment(r.Context(), r.PathValue("id"))
	if err != nil {
		writeErr(w, 500, "could not read the experiment")
		return
	}
	if !ok {
		writeErr(w, 404, "no such experiment")
		return
	}
	if e.Status != flags.StatusDraft {
		writeErr(w, 409, "only a draft can be deleted: an experiment that ran keeps its results")
		return
	}
	if !s.auditFlag(w, r, p, "experiment.delete", e.App, "experiment="+e.ID) {
		return
	}
	if err := s.fl.deleteExperiment(r.Context(), e.ID); err != nil {
		writeErr(w, 500, "could not delete")
		return
	}
	writeJSON(w, 200, map[string]string{"id": e.ID})
}

// variantsText is the variants of a flag as "control:50,green:50", for the audit trail.
func variantsText(vs []flags.Variant) string {
	parts := make([]string, len(vs))
	for i, v := range vs {
		parts[i] = fmt.Sprintf("%s:%g", v.Key, v.Weight)
	}
	return strings.Join(parts, ",")
}
