// Command query-api serves session search, timelines and replays to the Journey UI.
package main

import (
	"context"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"journeyaws/services/internal/appconfig"
	"journeyaws/services/internal/auth"
	"journeyaws/services/internal/awsx"
	"journeyaws/services/internal/capture"
	"journeyaws/services/internal/config"
	"journeyaws/services/internal/content"
	"journeyaws/services/internal/flags"
	"journeyaws/services/internal/rollout"
	"journeyaws/services/internal/store"
)

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	userKey, bucket := config.Str("USER_HASH_KEY", ""), config.Str("S3_BUCKET", "")
	if userKey == "" || bucket == "" {
		log.Error("USER_HASH_KEY and S3_BUCKET are required")
		os.Exit(1)
	}
	v, err := auth.New(config.Str("JWT_HS256_SECRET", ""), config.Str("JWT_JWKS_URL", ""), config.Str("JWT_ISSUER", ""), config.Str("JWT_AUDIENCE", ""))
	if err != nil {
		log.Error("auth", "err", err)
		os.Exit(1)
	}
	cfg, err := awsx.Config(ctx)
	if err != nil {
		log.Error("aws config", "err", err)
		os.Exit(1)
	}
	ch, err := store.OpenClickHouse(config.Str("CLICKHOUSE_ADDR", "127.0.0.1:9000"), config.Str("CLICKHOUSE_DB", "journey"),
		config.Str("CLICKHOUSE_USER", "journey"), config.Str("CLICKHOUSE_PASSWORD", "journey"))
	if err != nil {
		log.Error("clickhouse", "err", err)
		os.Exit(1)
	}
	mc, db, err := store.OpenMongo(ctx, config.Str("MONGO_URI", "mongodb://127.0.0.1:27017"), config.Str("MONGO_DB", "journey"))
	if err != nil {
		log.Error("mongo", "err", err)
		os.Exit(1)
	}
	defer mc.Disconnect(context.Background())

	suites := config.List("CAPTURE_SUITES") // the app suites that have a capture switch (Administration > Journey configuration)
	if len(suites) == 0 {
		suites = []string{"maple-market"}
	}
	s3c := awsx.S3(cfg)
	s := &Server{
		verifier: v, ch: ch, db: db, s3: s3c, bucket: bucket, userKey: []byte(userKey),
		origins: config.List("CORS_ORIGINS"), log: log, catalog: &mongoCatalog{db: db},
		settings: &mongoSettings{db: db}, suites: suites,
		publish: func(ctx context.Context, c *capture.Config) error { return capture.Publish(ctx, s3c, bucket, c) },
	}
	s.perf, s.rels, s.fb = chPerf{s: s}, chReleases{s: s}, chFeedback{s: s}
	s.appRel = chAppReleases{s: s}
	s.envs = mongoEnvs{s: s}
	s.surveys = chSurveys{s: s}
	s.fl, s.flScan = &mongoFlags{db: db}, chFlags{s: s}
	s.notes = &mongoNotes{db: db}
	s.cont, s.hist = &mongoContent{db: db}, chHistory{s: s}
	s.cfg = &mongoConfig{db: db}
	s.publishCfg = func(ctx context.Context, c *appconfig.Config) error {
		return capture.PublishObject(ctx, s3c, bucket, appconfig.Key, c.Encode())
	}
	s.ro = &mongoRollout{db: db}
	s.publishRollout = func(ctx context.Context, c *rollout.Config) error {
		return capture.PublishObject(ctx, s3c, bucket, rollout.Key, c.Encode())
	}
	s.publishContent = func(ctx context.Context, c *content.Config) error {
		return capture.PublishObject(ctx, s3c, bucket, content.Key, c.Encode())
	}
	s.publishFlags = func(ctx context.Context, c *flags.Config) error {
		return capture.PublishObject(ctx, s3c, bucket, flags.Key, c.Encode())
	}
	s.issues, s.issueScan, s.suiteOf = &mongoIssues{db: db}, chIssues{s: s}, config.Map("SUITE_APPS") // app=suite, as for ingest
	s.serviceApps = config.Map("SERVICE_APPS")                                                        // service=app, as for ingest: the backends of each micro app
	// Publish the settings once at start, so ingest has them even if nobody changes one (and after the bucket is recreated).
	go func() {
		pctx, cancel := context.WithTimeout(ctx, 20*time.Second)
		defer cancel()
		if err := s.publishCapture(pctx); err != nil {
			log.Warn("could not publish the capture settings at start", "err", err)
		}
	}()
	go func() { // the flags setting too, so ingest has it after a restart or a recreated bucket
		pctx, cancel := context.WithTimeout(ctx, 20*time.Second)
		defer cancel()
		if err := s.publishFlagConfig(pctx); err != nil {
			log.Warn("could not publish the flags settings at start", "err", err)
		}
	}()
	go func() { // the content too, so ingest has it after a restart or a recreated bucket
		pctx, cancel := context.WithTimeout(ctx, 20*time.Second)
		defer cancel()
		if err := s.publishContentConfig(pctx); err != nil {
			log.Warn("could not publish the content at start", "err", err)
		}
	}()
	go func() { // the settings too, so ingest has them after a restart or a recreated bucket
		pctx, cancel := context.WithTimeout(ctx, 20*time.Second)
		defer cancel()
		if err := s.publishAppConfig(pctx); err != nil {
			log.Warn("could not publish the app config at start", "err", err)
		}
	}()
	go func() { // the rollout rules too
		pctx, cancel := context.WithTimeout(ctx, 20*time.Second)
		defer cancel()
		if err := s.publishRolloutConfig(pctx); err != nil {
			log.Warn("could not publish the rollout rules at start", "err", err)
		}
	}()
	hs := &http.Server{
		Addr: ":" + config.Str("PORT", "8081"), Handler: s.Routes(),
		ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 30 * time.Second, WriteTimeout: 60 * time.Second, IdleTimeout: 60 * time.Second,
	}
	go func() {
		<-ctx.Done()
		sctx, c := context.WithTimeout(context.Background(), 15*time.Second)
		defer c()
		hs.Shutdown(sctx)
	}()
	log.Info("query-api listening", "addr", hs.Addr)
	if err := hs.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Error("serve", "err", err)
		os.Exit(1)
	}
}
