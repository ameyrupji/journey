package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"golang.org/x/time/rate"

	"journeyaws/services/internal/appconfig"
	"journeyaws/services/internal/auth"
	"journeyaws/services/internal/capture"
	"journeyaws/services/internal/content"
	"journeyaws/services/internal/environment"
	"journeyaws/services/internal/flags"
	"journeyaws/services/internal/model"
	"journeyaws/services/internal/otlp"
	"journeyaws/services/internal/rollout"
	"journeyaws/services/internal/scrub"
	"journeyaws/services/internal/userhash"
)

const (
	maxReplayBody     = 8 << 20 // decoded; large rrweb full snapshots compress ~10x into one Kinesis record
	maxEventsBody     = 512 << 10
	maxOTLPBody       = 4 << 20
	maxEvents         = 500
	compressThreshold = 64 << 10
	maxRecordBytes    = 1<<20 - 4096 // Kinesis record limit is 1 MiB including the partition key
)

var sessionRe = regexp.MustCompile(`^[A-Za-z0-9_-]{8,64}$`)

type Options struct {
	Verifier *auth.Verifier
	Sender   interface {
		Send(ctx context.Context, partitionKey string, data []byte) error
	}
	AppKeys     map[string]string // key -> app
	UserHashKey []byte
	RateRPS     float64
	RateBurst   int
	Origins     []string // CORS allowlist for browser SDKs on other origins
	// ServiceApps maps a backend service.name (OTLP resource) to the micro app that owns it, e.g. claims-api -> claims.
	// Mapped spans are stored under the micro app, so a user granted that app sees their detail. Unmapped services keep
	// their own name as the app (visible only to users with access to everything). See docs/backlog.md.
	ServiceApps map[string]string
	// ServiceKeys maps the key of a backend service to the service (SERVICE_KEYS: key=service). A backend reads its own configuration with it, and nothing
	// else: the app keys are in every browser, so a backend's document must never be reachable with one.
	ServiceKeys map[string]string
	// Gate says whether capture is switched on for an app. Nil means always on. See internal/capture.
	Gate *capture.Gate
	// Flags holds the feature flags and experiments the query API published. Nil means none. See internal/flags.
	Flags *flags.Store
	// Content holds the dynamic content the query API published. Nil means none. See internal/content.
	Content *content.Store
	// AppConfig holds the application settings the query API published. Nil means none. See internal/appconfig.
	AppConfig *appconfig.Store
	// Rollout holds the version rollout rules the query API published. Nil means none: everyone is on stable. See internal/rollout.
	Rollout *rollout.Store
	Log     *slog.Logger
}

type Server struct {
	o        Options
	mu       sync.Mutex
	limiters map[string]*limiter
}

type limiter struct {
	l    *rate.Limiter
	seen time.Time
}

func NewServer(o Options) *Server {
	s := &Server{o: o, limiters: map[string]*limiter{}}
	if o.Log == nil {
		s.o.Log = slog.Default()
	}
	return s
}

func (s *Server) Routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ok")) })
	mux.HandleFunc("POST /v1/replay", s.replay)
	mux.HandleFunc("POST /v1/events", s.events)
	mux.HandleFunc("POST /v1/otlp/v1/traces", s.traces)
	mux.HandleFunc("GET /v1/config", s.config)
	mux.HandleFunc("GET /v1/flags", s.flags)
	mux.HandleFunc("GET /v1/content", s.content)
	mux.HandleFunc("GET /v1/appconfig", s.appConfig)
	mux.HandleFunc("GET /v1/release", s.release)
	return s.cors(mux)
}

// cors answers browser preflights for allowed origins. Requests without an Origin header (servers, collectors) pass through.
func (s *Server) cors(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if o := r.Header.Get("Origin"); o != "" {
			for _, allowed := range s.o.Origins {
				if allowed == o || allowed == "*" {
					w.Header().Set("Access-Control-Allow-Origin", o)
					w.Header().Set("Vary", "Origin")
					w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, Content-Encoding, X-Journey-Key, X-Journey-Session")
					w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
					w.Header().Set("Access-Control-Expose-Headers", captureHeader) // so a browser SDK can read it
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

type httpErr struct {
	code int
	msg  string
}

func (e httpErr) Error() string { return e.msg }

func fail(w http.ResponseWriter, err error) {
	var he httpErr
	if !errors.As(err, &he) {
		he = httpErr{http.StatusInternalServerError, "internal error"}
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(he.code)
	json.NewEncoder(w).Encode(map[string]string{"error": he.msg})
}

// captureHeader tells an SDK whether capture is on for its app, on every answer that says so ("on" or "off").
const captureHeader = "X-Journey-Capture"

// errorsOn reports whether an event is wanted: false for an error of a kind an admin has stopped capturing for the app.
func (s *Server) errorsOn(app string, e model.JourneyEvent) bool {
	if s.o.Gate == nil {
		return true
	}
	kind := capture.ErrorKind(e.Type, e.Name, e.Severity)
	return kind == "" || s.o.Gate.ErrorEnabled(app, kind)
}

// capturing reports whether capture is switched on for the app.
func (s *Server) capturing(app string) bool { return s.o.Gate == nil || s.o.Gate.Enabled(app) }

// paused answers a request from an app whose capture has been switched off. It is accepted (202), not refused, so an SDK or
// collector does not treat it as a failure and retry, and the header tells an SDK to stop sending. Nothing is stored or forwarded.
func paused(w http.ResponseWriter) {
	w.Header().Set(captureHeader, "off")
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)
	json.NewEncoder(w).Encode(map[string]any{"accepted": 0, "capture": false})
}

// config tells an SDK whether capture is on for the app its key belongs to. The key alone is enough: it says nothing about a person.
func (s *Server) config(w http.ResponseWriter, r *http.Request) {
	app, ok := s.o.AppKeys[r.Header.Get("X-Journey-Key")]
	if !ok {
		fail(w, httpErr{401, "invalid app key"})
		return
	}
	on := s.capturing(app)
	w.Header().Set(captureHeader, map[bool]string{true: "on", false: "off"}[on])
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]bool{"capture": on})
}

// envOf reads ?environment= of an SDK call: production when it is left out. Flags, content and application configuration are separate per environment,
// and an environment with nothing defined is served nothing.
func envOf(r *http.Request) (string, error) {
	e := r.URL.Query().Get("environment")
	if !environment.Valid(e) {
		return "", httpErr{400, "the environment is a short lower case name such as production"}
	}
	return environment.Norm(e), nil
}

// flags gives an SDK the feature flags and running experiments of the app its key belongs to, in its environment (`?environment=`, production when
// it is left out). The SDK decides each session's variant itself from these (flags.Evaluate), so nothing about a person is sent here. Like config it
// needs only the app key.
func (s *Server) flags(w http.ResponseWriter, r *http.Request) {
	app, ok := s.o.AppKeys[r.Header.Get("X-Journey-Key")]
	if !ok {
		fail(w, httpErr{401, "invalid app key"})
		return
	}
	env, err := envOf(r)
	if err != nil {
		fail(w, err)
		return
	}
	list, version := []flags.PublicLive{}, int64(0)
	if s.o.Flags != nil {
		list, version = s.o.Flags.ForApp(app, env)
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]any{"version": version, "flags": list})
}

// content gives an SDK the dynamic content of the app its key belongs to, in its environment (see internal/content). Like flags it needs only the app key.
func (s *Server) content(w http.ResponseWriter, r *http.Request) {
	app, ok := s.o.AppKeys[r.Header.Get("X-Journey-Key")]
	if !ok {
		fail(w, httpErr{401, "invalid app key"})
		return
	}
	env, err := envOf(r)
	if err != nil {
		fail(w, err)
		return
	}
	list, version := []content.PublicItem{}, int64(0)
	if s.o.Content != nil {
		list, version = s.o.Content.ForApp(app, env)
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]any{"version": version, "items": list})
}

// appConfig gives an SDK the active configuration of the app its key belongs to, in its environment (`?environment=`, production when it is left out;
// an environment with no configuration gets `{version: 0, config: {}}`): the version number and the JSON document, and nothing about who wrote it or when
// (see internal/appconfig). Like flags it needs only the app key.
//
// An app can have several named configurations: `?name=limits` answers with that one (`{version, config, channel, name}`) and `?names=all` adds
// `configs: {name: {version, config}}` with every active named configuration of the app, so an SDK gets all of them in one request. Without either the
// answer is the default configuration alone, as it always was.
//
// A backend service reads its own document the same way with its service key (the answer is the same shape, `{version, config}`). The service has to be
// one of the micro app's backends (SERVICE_APPS). An app key never gets a backend's document, and a service key never gets the browser's.
func (s *Server) appConfig(w http.ResponseWriter, r *http.Request) {
	key := r.Header.Get("X-Journey-Key")
	var app, service string
	if svc, ok := s.o.ServiceKeys[key]; ok {
		owner := s.o.ServiceApps[svc]
		if owner == "" {
			fail(w, httpErr{403, "that service belongs to no micro app"})
			return
		}
		app, service = owner, svc
	} else if a, ok := s.o.AppKeys[key]; ok {
		app = a
	} else {
		fail(w, httpErr{401, "invalid app key"})
		return
	}
	channel := r.URL.Query().Get("channel")
	if !appconfig.ValidChannel(channel) {
		fail(w, httpErr{400, "the channel is a short lower case word such as preview"})
		return
	}
	env, err := envOf(r)
	if err != nil {
		fail(w, err)
		return
	}
	// `?name=` asks for one named configuration of the app, `?names=all` for every active named configuration besides the default one. A backend
	// service has a single configuration, so a service key that asks for another name, or for the names, is refused.
	name, names := r.URL.Query().Get("name"), r.URL.Query().Get("names")
	if !appconfig.ValidName(name) {
		fail(w, httpErr{400, "the name of a configuration is a short lower case word such as limits"})
		return
	}
	if names != "" && names != "all" {
		fail(w, httpErr{400, "names is all, or left out"})
		return
	}
	if service != "" && ((name != "" && name != appconfig.DefaultName) || names != "") {
		fail(w, httpErr{400, "a backend service has one configuration"})
		return
	}
	scope := appconfig.Scope(app, service)
	if service == "" {
		scope = appconfig.InName(app, name)
	}
	active, served := appconfig.Active{Config: json.RawMessage(`{}`)}, appconfig.Stable
	var configs any
	if names == "all" {
		configs = map[string]appconfig.Active{}
	}
	if s.o.AppConfig != nil {
		active, _ = s.o.AppConfig.ForApp(appconfig.InEnv(scope, env))
		// A channel with no active document of its own runs on the stable one (of the same environment and the same configuration): a channel only has
		// to say what differs where it has a document.
		if channel != "" && channel != appconfig.Stable {
			if a, _ := s.o.AppConfig.ForApp(appconfig.InEnv(appconfig.InChannel(scope, channel), env)); a.Version > 0 {
				active, served = a, channel
			}
		}
		if names == "all" {
			configs = s.o.AppConfig.Named(app, channel, env)
		}
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(struct {
		appconfig.Active
		Channel string `json:"channel"`
		Name    string `json:"name,omitempty"`
		Configs any    `json:"configs,omitempty"`
	}{active, served, name, configs})
}

// release tells the signed-in person's browser which release of the micro app it should run: the version, and the channel whose application configuration
// goes with it (see internal/rollout). It needs the app key and the person's token, and answers only for that person: the rules, and who else is named
// in them, never leave the server. `?environment=` is where the app runs (production when omitted). The answer is not cached by the network; the SDK keeps
// its own copy for `ttl` seconds and falls back to it, or to stable, when this cannot be reached.
func (s *Server) release(w http.ResponseWriter, r *http.Request) {
	c, err := s.authenticate(r)
	if err != nil {
		fail(w, err)
		return
	}
	if !s.allow("release:" + c.app + ":" + c.userHash) {
		fail(w, httpErr{429, "too many requests"})
		return
	}
	env := r.URL.Query().Get("environment")
	if env == "" {
		env = "production"
	}
	if !rollout.EnvRe.MatchString(env) {
		fail(w, httpErr{400, "the environment is a short lower case name such as production"})
		return
	}
	rel, reason := rollout.Release{Channel: appconfig.Stable}, rollout.ReasonDefault
	if s.o.Rollout != nil {
		rel, reason = s.o.Rollout.Resolve(c.app, env, c.username)
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]any{"app": c.app, "environment": env, "version": rel.Version, "channel": rel.Channel, "reason": reason, "ttl": 300})
}

func accepted(w http.ResponseWriter, n int) {
	w.Header().Set(captureHeader, "on")
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusAccepted)
	json.NewEncoder(w).Encode(map[string]int{"accepted": n})
}

type caller struct {
	app      string
	userHash string
	username string
	sub      string
}

// authenticate validates the app key and the user's JWT.
func (s *Server) authenticate(r *http.Request) (*caller, error) {
	app, ok := s.o.AppKeys[r.Header.Get("X-Journey-Key")]
	if !ok {
		return nil, httpErr{401, "invalid app key"}
	}
	tok, ok := auth.Bearer(r.Header.Get("Authorization"))
	if !ok {
		return nil, httpErr{401, "missing bearer token"}
	}
	c, err := s.o.Verifier.Verify(r.Context(), tok)
	if err != nil {
		return nil, httpErr{401, "invalid token"}
	}
	name := c.PreferredUsername
	if name == "" {
		name = c.Subject
	}
	if name == "" {
		return nil, httpErr{401, "token has no user"}
	}
	return &caller{app: app, username: name, sub: c.Subject, userHash: userhash.Hash(s.o.UserHashKey, name)}, nil
}

func (s *Server) allow(key string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	l := s.limiters[key]
	if l == nil {
		if len(s.limiters) > 100000 { // evict idle
			for k, v := range s.limiters {
				if now.Sub(v.seen) > 5*time.Minute {
					delete(s.limiters, k)
				}
			}
		}
		l = &limiter{l: rate.NewLimiter(rate.Limit(s.o.RateRPS), s.o.RateBurst)}
		s.limiters[key] = l
	}
	l.seen = now
	return l.l.Allow()
}

// readBody reads at most max decoded bytes, handling Content-Encoding: gzip.
func readBody(r *http.Request, max int64) ([]byte, error) {
	var rd io.Reader = http.MaxBytesReader(nil, r.Body, max+1<<20) // cap compressed input
	if strings.EqualFold(r.Header.Get("Content-Encoding"), "gzip") {
		zr, err := gzip.NewReader(rd)
		if err != nil {
			return nil, httpErr{400, "bad gzip"}
		}
		defer zr.Close()
		rd = zr
	}
	b, err := io.ReadAll(io.LimitReader(rd, max+1))
	if err != nil {
		return nil, httpErr{400, "cannot read body"}
	}
	if int64(len(b)) > max {
		return nil, httpErr{413, "body too large"}
	}
	return b, nil
}

func (s *Server) send(ctx context.Context, rec model.Record) error {
	data, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	// Kinesis records are limited to 1 MiB. Compress larger ones; the indexer detects gzip by its magic bytes.
	if len(data) > compressThreshold {
		var buf bytes.Buffer
		zw := gzip.NewWriter(&buf)
		if _, err := zw.Write(data); err != nil {
			return err
		}
		if err := zw.Close(); err != nil {
			return err
		}
		data = buf.Bytes()
	}
	if len(data)+len(rec.SessionID) > maxRecordBytes {
		return httpErr{413, "record too large"}
	}
	if err := s.o.Sender.Send(ctx, rec.SessionID, data); err != nil {
		s.o.Log.Error("kinesis send", "err", err)
		return httpErr{503, "temporarily unavailable"}
	}
	s.o.Log.Debug("record sent", "kind", rec.Kind, "session", rec.SessionID, "app", rec.App, "bytes", len(data))
	return nil
}

func (s *Server) replay(w http.ResponseWriter, r *http.Request) {
	c, err := s.authenticate(r)
	if err != nil {
		fail(w, err)
		return
	}
	if !s.capturing(c.app) {
		paused(w)
		return
	}
	if !s.allow(c.sub) {
		fail(w, httpErr{429, "rate limited"})
		return
	}
	b, err := readBody(r, maxReplayBody)
	if err != nil {
		fail(w, err)
		return
	}
	var body model.ReplayBody
	if err := json.Unmarshal(b, &body); err != nil || !sessionRe.MatchString(body.SessionID) || len(body.Events) == 0 {
		fail(w, httpErr{400, "invalid replay body"})
		return
	}
	events, _ := json.Marshal(body.Events)
	err = s.send(r.Context(), model.Record{
		V: 1, Kind: "replay", SessionID: body.SessionID, App: c.app, UserHash: c.userHash, Username: c.username,
		ReceivedAt: time.Now().UnixMilli(), Seq: body.Seq, Events: events,
	})
	if err != nil {
		fail(w, err)
		return
	}
	accepted(w, len(body.Events))
}

func (s *Server) events(w http.ResponseWriter, r *http.Request) {
	c, err := s.authenticate(r)
	if err != nil {
		fail(w, err)
		return
	}
	if !s.capturing(c.app) {
		paused(w)
		return
	}
	if !s.allow(c.sub) {
		fail(w, httpErr{429, "rate limited"})
		return
	}
	b, err := readBody(r, maxEventsBody)
	if err != nil {
		fail(w, err)
		return
	}
	var body model.EventsBody
	if err := json.Unmarshal(b, &body); err != nil || !sessionRe.MatchString(body.SessionID) || len(body.Events) == 0 || len(body.Events) > maxEvents {
		fail(w, httpErr{400, "invalid events body"})
		return
	}
	valid := body.Events[:0]
	muted := 0
	for _, e := range body.Events {
		if !e.Valid() {
			continue
		}
		e.App = c.app // never trust the client
		e.Environment = model.NormalizeEnvironment(e.Environment)
		if !s.errorsOn(c.app, e) {
			muted++ // this kind of error is switched off for the app: it is not collected
			continue
		}
		e.EventID = uuid.NewString()
		scrub.Attrs(e.Attrs)
		if scrub.IsAnswer(e.Name) && !scrub.Answer(e.Name, e.Attrs) {
			continue // an answer needs a valid score (NPS 0 to 10, CSAT 1 to 5, CES 1 to 7) or task and outcome
		}
		valid = append(valid, e)
	}
	if len(valid) == 0 {
		if muted > 0 {
			accepted(w, 0) // everything was an error of a kind that is switched off: nothing wrong with the request
			return
		}
		fail(w, httpErr{400, "no valid events"})
		return
	}
	evJSON, _ := json.Marshal(valid)
	err = s.send(r.Context(), model.Record{
		V: 1, Kind: "event", SessionID: body.SessionID, App: c.app, UserHash: c.userHash, Username: c.username,
		ReceivedAt: time.Now().UnixMilli(), Events: evJSON,
	})
	if err != nil {
		fail(w, err)
		return
	}
	accepted(w, len(valid))
}

// traces accepts OTLP/HTTP (protobuf or JSON) from a collector or an OpenTelemetry SDK. It authenticates with the app key only (no end-user token).
func (s *Server) traces(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.o.AppKeys[r.Header.Get("X-Journey-Key")]; !ok {
		fail(w, httpErr{401, "invalid app key"})
		return
	}
	if !s.allow("otlp:" + r.Header.Get("X-Journey-Key")) {
		fail(w, httpErr{429, "rate limited"})
		return
	}
	b, err := readBody(r, maxOTLPBody)
	if err != nil {
		fail(w, err)
		return
	}
	// OpenTelemetry SDKs and collectors send protobuf by default; JSON is also accepted.
	convert, format := otlp.Convert, "JSON"
	if strings.Contains(r.Header.Get("Content-Type"), "protobuf") {
		convert, format = otlp.ConvertProto, "protobuf"
	}
	bySession, dropped, err := convert(b)
	if err != nil {
		fail(w, httpErr{400, "invalid OTLP " + format})
		return
	}
	n, off, muted := 0, 0, 0
	for sid, evs := range bySession {
		if !sessionRe.MatchString(sid) {
			dropped += len(evs)
			continue
		}
		// Group by app (resource service.name): one session can span several backend services.
		byApp := map[string][]model.JourneyEvent{}
		for _, e := range evs {
			if e.Name == "" {
				e.Name = "span"
			}
			if owner, ok := s.o.ServiceApps[e.App]; ok && owner != "" {
				if e.Attrs == nil {
					e.Attrs = map[string]any{}
				}
				e.Attrs["service"] = e.App // keep the real service name for display and Dynatrace links
				e.App = owner
			}
			if !e.Valid() {
				dropped++
				continue
			}
			if !s.capturing(e.App) {
				off++
				continue
			}
			if !s.errorsOn(e.App, e) {
				muted++
				continue
			}
			e.EventID = uuid.NewString()
			byApp[e.App] = append(byApp[e.App], e)
		}
		for app, list := range byApp {
			evJSON, _ := json.Marshal(list)
			if err := s.send(r.Context(), model.Record{
				V: 1, Kind: "event", SessionID: sid, App: app, ReceivedAt: time.Now().UnixMilli(), Events: evJSON,
			}); err != nil {
				fail(w, err)
				return
			}
			n += len(list)
		}
	}
	if dropped > 0 {
		s.o.Log.Info("otlp spans dropped", "count", dropped)
	}
	if muted > 0 {
		s.o.Log.Debug("otlp error spans not collected: that kind of error is switched off", "count", muted)
	}
	if off > 0 && n == 0 && muted == 0 {
		paused(w) // everything in the request belongs to a switched-off app
		return
	}
	accepted(w, n)
}
