// Command ingest receives browser and backend telemetry and writes it to Kinesis.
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
	"journeyaws/services/internal/producer"
	"journeyaws/services/internal/rollout"
)

func main() {
	lvl := slog.LevelInfo
	if config.Str("LOG_LEVEL", "info") == "debug" {
		lvl = slog.LevelDebug
	}
	log := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: lvl}))
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	userKey := config.Str("USER_HASH_KEY", "")
	appKeys := config.Map("APP_KEYS")
	stream := config.Str("KINESIS_STREAM", "")
	if userKey == "" || len(appKeys) == 0 || stream == "" {
		log.Error("USER_HASH_KEY, APP_KEYS and KINESIS_STREAM are required")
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
	prod := producer.New(awsx.Kinesis(cfg), stream)
	defer prod.Close()

	// The capture switch (Administration > Journey configuration): ingest reads the setting the query API publishes in the bucket.
	// Without S3_BUCKET there is nothing to read and every app is captured.
	var gate *capture.Gate
	if bucket := config.Str("S3_BUCKET", ""); bucket != "" {
		gate = capture.NewGate(config.Map("SUITE_APPS")) // app=suite, for example shell=maple-market,catalog=maple-market
		go capture.Watch(ctx, capture.S3Source{Client: awsx.S3(cfg), Bucket: bucket}, gate, config.Dur("CAPTURE_POLL", 10*time.Second), log)
	} else {
		log.Warn("S3_BUCKET is not set: the capture switch is not applied, every app is captured")
	}
	// Feature flags and experiments: the same way, from config/flags.json.
	var fl *flags.Store
	if bucket := config.Str("S3_BUCKET", ""); bucket != "" {
		fl = &flags.Store{}
		go flags.Watch(ctx, capture.S3Source{Client: awsx.S3(cfg), Bucket: bucket, Key: flags.Key}, fl, config.Dur("CAPTURE_POLL", 10*time.Second), log)
	}
	// Dynamic content: the same way, from config/content.json.
	var ct *content.Store
	if bucket := config.Str("S3_BUCKET", ""); bucket != "" {
		ct = &content.Store{}
		go content.Watch(ctx, capture.S3Source{Client: awsx.S3(cfg), Bucket: bucket, Key: content.Key}, ct, config.Dur("CAPTURE_POLL", 10*time.Second), log)
	}
	// Application configuration: the same way, from config/appconfig.json.
	var ac *appconfig.Store
	if bucket := config.Str("S3_BUCKET", ""); bucket != "" {
		ac = &appconfig.Store{}
		go appconfig.Watch(ctx, capture.S3Source{Client: awsx.S3(cfg), Bucket: bucket, Key: appconfig.Key}, ac, config.Dur("CAPTURE_POLL", 10*time.Second), log)
	}
	// Version rollout rules: the same way, from config/rollout.json.
	var ro *rollout.Store
	if bucket := config.Str("S3_BUCKET", ""); bucket != "" {
		ro = &rollout.Store{}
		go rollout.Watch(ctx, capture.S3Source{Client: awsx.S3(cfg), Bucket: bucket, Key: rollout.Key}, ro, config.Dur("CAPTURE_POLL", 10*time.Second), log)
	}
	srv := NewServer(Options{
		Verifier: v, Sender: prod, AppKeys: appKeys, UserHashKey: []byte(userKey),
		RateRPS: config.Float("RATE_LIMIT_RPS", 50), RateBurst: config.Int("RATE_LIMIT_BURST", 100),
		Origins: config.List("CORS_ORIGINS"), ServiceApps: config.Map("SERVICE_APPS"), ServiceKeys: config.Map("SERVICE_KEYS"), Gate: gate, Flags: fl, Content: ct, AppConfig: ac, Rollout: ro, Log: log,
	})
	hs := &http.Server{
		Addr: ":" + config.Str("PORT", "8080"), Handler: srv.Routes(),
		ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 30 * time.Second, WriteTimeout: 30 * time.Second, IdleTimeout: 60 * time.Second,
	}
	go func() {
		<-ctx.Done()
		sctx, c := context.WithTimeout(context.Background(), 20*time.Second)
		defer c()
		hs.Shutdown(sctx)
	}()
	log.Info("ingest listening", "addr", hs.Addr, "stream", stream)
	if err := hs.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Error("serve", "err", err)
		os.Exit(1)
	}
}
