package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"io"
	"journeyaws/services/internal/appconfig"
	"journeyaws/services/internal/content"
	"journeyaws/services/internal/flags"
	"journeyaws/services/internal/rollout"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	coltrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	resourcepb "go.opentelemetry.io/proto/otlp/resource/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
	"google.golang.org/protobuf/proto"

	"journeyaws/services/internal/auth"
	"journeyaws/services/internal/capture"
	"journeyaws/services/internal/model"
	"journeyaws/services/internal/userhash"
)

type fakeSender struct {
	mu    sync.Mutex
	recs  []model.Record
	pks   []string
	sizes []int
	err   error
}

func (f *fakeSender) Send(_ context.Context, pk string, data []byte) error {
	if f.err != nil {
		return f.err
	}
	f.sizes = append(f.sizes, len(data))
	if len(data) > 2 && data[0] == 0x1f && data[1] == 0x8b {
		zr, _ := gzip.NewReader(bytes.NewReader(data))
		data, _ = io.ReadAll(zr)
	}
	var r model.Record
	json.Unmarshal(data, &r)
	f.mu.Lock()
	f.recs = append(f.recs, r)
	f.pks = append(f.pks, pk)
	f.mu.Unlock()
	return nil
}

func setup(t *testing.T) (*Server, *fakeSender, string) {
	t.Helper()
	v, _ := auth.New("secret", "", "", "")
	fs := &fakeSender{}
	s := NewServer(Options{Verifier: v, Sender: fs, AppKeys: map[string]string{"key-claims": "claims"}, UserHashKey: []byte("hk"), RateRPS: 1000, RateBurst: 1000})
	tok, _ := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{"sub": "u1", "preferred_username": "Jane.Doe", "exp": time.Now().Add(time.Hour).Unix()}).SignedString([]byte("secret"))
	return s, fs, tok
}

func do(s *Server, path, tok, key string, body []byte, gz bool) *httptest.ResponseRecorder {
	if gz {
		var b bytes.Buffer
		zw := gzip.NewWriter(&b)
		zw.Write(body)
		zw.Close()
		body = b.Bytes()
	}
	r := httptest.NewRequest("POST", path, bytes.NewReader(body))
	if tok != "" {
		r.Header.Set("Authorization", "Bearer "+tok)
	}
	if key != "" {
		r.Header.Set("X-Journey-Key", key)
	}
	if gz {
		r.Header.Set("Content-Encoding", "gzip")
	}
	w := httptest.NewRecorder()
	s.Routes().ServeHTTP(w, r)
	return w
}

func TestAuthRequired(t *testing.T) {
	s, _, tok := setup(t)
	body := []byte(`{"sessionId":"sess-12345678","seq":1,"events":[{"type":2}]}`)
	for name, w := range map[string]*httptest.ResponseRecorder{
		"no token":    do(s, "/v1/replay", "", "key-claims", body, false),
		"no key":      do(s, "/v1/replay", tok, "", body, false),
		"bad key":     do(s, "/v1/replay", tok, "nope", body, false),
		"bad token":   do(s, "/v1/replay", tok+"x", "key-claims", body, false),
		"events auth": do(s, "/v1/events", "", "key-claims", body, false),
	} {
		if w.Code != 401 {
			t.Errorf("%s: %d", name, w.Code)
		}
	}
}

func TestReplayAcceptedGzip(t *testing.T) {
	s, fs, tok := setup(t)
	body := []byte(`{"sessionId":"sess-12345678","seq":7,"events":[{"type":2,"timestamp":1},{"type":3,"timestamp":2}]}`)
	w := do(s, "/v1/replay", tok, "key-claims", body, true)
	if w.Code != 202 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	r := fs.recs[0]
	if r.Kind != "replay" || r.App != "claims" || r.Seq != 7 || fs.pks[0] != "sess-12345678" {
		t.Errorf("record: %+v pk=%v", r, fs.pks)
	}
	if r.UserHash != userhash.Hash([]byte("hk"), "Jane.Doe") || r.Username != "Jane.Doe" {
		t.Errorf("identity: %+v", r)
	}
}

func TestReplayValidation(t *testing.T) {
	s, _, tok := setup(t)
	for name, b := range map[string]string{
		"bad session": `{"sessionId":"../x","seq":1,"events":[{}]}`,
		"no events":   `{"sessionId":"sess-12345678","seq":1,"events":[]}`,
		"not json":    `nope`,
	} {
		if w := do(s, "/v1/replay", tok, "key-claims", []byte(b), false); w.Code != 400 {
			t.Errorf("%s: %d", name, w.Code)
		}
	}
	big := `{"sessionId":"sess-12345678","seq":1,"events":["` + strings.Repeat("a", maxReplayBody) + `"]}`
	if w := do(s, "/v1/replay", tok, "key-claims", []byte(big), false); w.Code != 413 {
		t.Errorf("big: %d", w.Code)
	}
	// gzip bomb: small compressed, huge decoded
	bomb := `{"sessionId":"sess-12345678","seq":1,"events":["` + strings.Repeat("a", 9<<20) + `"]}`
	if w := do(s, "/v1/replay", tok, "key-claims", []byte(bomb), true); w.Code != 413 {
		t.Errorf("bomb: %d", w.Code)
	}
}

func TestEventsOverrideAppAndScrub(t *testing.T) {
	s, fs, tok := setup(t)
	body := `{"sessionId":"sess-12345678","events":[
	 {"ts":1732400000000,"type":"nav","app":"billing","environment":"Staging","name":"route_change","attrs":{"route":"/claims/1?ssn=9"}},
	 {"ts":1732400000001,"type":"bogus","name":"x"},
	 {"ts":1732400000002,"type":"error","name":"boom","severity":"error","attrs":{"url":"/a?b=1#c"}}]}`
	w := do(s, "/v1/events", tok, "key-claims", []byte(body), false)
	if w.Code != 202 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	var out map[string]int
	json.Unmarshal(w.Body.Bytes(), &out)
	if out["accepted"] != 2 {
		t.Errorf("accepted=%v", out)
	}
	var evs []model.JourneyEvent
	json.Unmarshal(fs.recs[0].Events, &evs)
	if len(evs) != 2 || evs[0].App != "claims" || evs[1].App != "claims" {
		t.Fatalf("app not forced from key: %+v", evs)
	}
	if evs[0].Attrs["route"] != "/claims/1" || evs[1].Attrs["url"] != "/a" {
		t.Errorf("not scrubbed: %v %v", evs[0].Attrs, evs[1].Attrs)
	}
	if evs[0].Environment != "staging" || evs[1].Environment != "" {
		t.Errorf("environment is lower-cased, and left empty when the SDK sends none: %q %q", evs[0].Environment, evs[1].Environment)
	}
	if evs[0].EventID == "" || evs[0].EventID == evs[1].EventID {
		t.Error("event ids")
	}
	if w := do(s, "/v1/events", tok, "key-claims", []byte(`{"sessionId":"sess-12345678","events":[{"type":"bogus"}]}`), false); w.Code != 400 {
		t.Errorf("all invalid: %d", w.Code)
	}
}

func TestOTLP(t *testing.T) {
	s, fs, _ := setup(t)
	body := `{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"claims-api"}}]},"scopeSpans":[{"spans":[
	 {"traceId":"a","spanId":"b","name":"GET /x","startTimeUnixNano":"1732400000000000000","endTimeUnixNano":"1732400000010000000",
	  "attributes":[{"key":"journey.session_id","value":{"stringValue":"sess-12345678"}}]},
	 {"traceId":"a","spanId":"c","name":"orphan","startTimeUnixNano":"1732400000000000000","endTimeUnixNano":"1732400000010000000","attributes":[]}]}]}]}`
	// key only, no user token
	w := do(s, "/v1/otlp/v1/traces", "", "key-claims", []byte(body), false)
	if w.Code != 202 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	if len(fs.recs) != 1 || fs.recs[0].App != "claims-api" || fs.recs[0].SessionID != "sess-12345678" || fs.recs[0].Kind != "event" {
		t.Errorf("records: %+v", fs.recs)
	}
	if w := do(s, "/v1/otlp/v1/traces", "", "", []byte(body), false); w.Code != 401 {
		t.Errorf("no key: %d", w.Code)
	}
}

func TestRateLimitAndBackendFailure(t *testing.T) {
	s, fs, tok := setup(t)
	s.o.RateRPS, s.o.RateBurst = 0.0001, 2
	s.limiters = map[string]*limiter{}
	body := []byte(`{"sessionId":"sess-12345678","seq":1,"events":[{"type":2}]}`)
	codes := []int{}
	for i := 0; i < 4; i++ {
		codes = append(codes, do(s, "/v1/replay", tok, "key-claims", body, false).Code)
	}
	if codes[0] != 202 || codes[1] != 202 || codes[3] != 429 {
		t.Errorf("codes=%v", codes)
	}
	s2, fs2, tok2 := setup(t)
	fs2.err = context.DeadlineExceeded
	if w := do(s2, "/v1/replay", tok2, "key-claims", body, false); w.Code != 503 {
		t.Errorf("kinesis down: %d", w.Code)
	}
	_ = fs
	_ = http.StatusOK
}

func TestHealth(t *testing.T) {
	s, _, _ := setup(t)
	r := httptest.NewRequest("GET", "/healthz", nil)
	w := httptest.NewRecorder()
	s.Routes().ServeHTTP(w, r)
	if w.Code != 200 || w.Body.String() != "ok" {
		t.Errorf("%d %s", w.Code, w.Body)
	}
}

func TestLargeReplaySnapshotIsCompressedForKinesis(t *testing.T) {
	s, fs, tok := setup(t)
	// ~3 MiB decoded, highly compressible like a real DOM snapshot.
	node := strings.Repeat(`{"tagName":"div","attributes":{"class":"row"},"childNodes":[]},`, 50000)
	body := []byte(`{"sessionId":"sess-12345678","seq":0,"events":[{"type":2,"timestamp":1,"data":{"node":[` + node + `{}]}}]}`)
	if len(body) < 3<<20 {
		t.Fatalf("test body too small: %d", len(body))
	}
	w := do(s, "/v1/replay", tok, "key-claims", body, true)
	if w.Code != 202 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	if fs.sizes[0] >= 1<<20 {
		t.Errorf("record sent to Kinesis is %d bytes, want < 1 MiB", fs.sizes[0])
	}
	if len(fs.recs) != 1 || fs.recs[0].Kind != "replay" {
		t.Errorf("record not decodable: %+v", fs.recs)
	}
}

func TestReplayOverLimitRejected(t *testing.T) {
	s, _, tok := setup(t)
	body := bytes.Repeat([]byte("a"), 9<<20)
	if w := do(s, "/v1/replay", tok, "key-claims", body, true); w.Code != 413 {
		t.Errorf("got %d, want 413", w.Code)
	}
}

func TestCORSPreflight(t *testing.T) {
	s, _, _ := setup(t)
	s.o.Origins = []string{"https://app.example.com"}
	r := httptest.NewRequest("OPTIONS", "/v1/replay", nil)
	r.Header.Set("Origin", "https://app.example.com")
	w := httptest.NewRecorder()
	s.Routes().ServeHTTP(w, r)
	if w.Code != 204 || w.Header().Get("Access-Control-Allow-Origin") != "https://app.example.com" {
		t.Errorf("allowed origin: %d %v", w.Code, w.Header())
	}
	r = httptest.NewRequest("OPTIONS", "/v1/replay", nil)
	r.Header.Set("Origin", "https://evil.example.com")
	w = httptest.NewRecorder()
	s.Routes().ServeHTTP(w, r)
	if w.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Errorf("disallowed origin got CORS headers")
	}
}

func TestOTLPServiceMappedToMicroApp(t *testing.T) {
	s, fs, _ := setup(t)
	s.o.ServiceApps = map[string]string{"claims-api": "claims"}
	body := []byte(`{"resourceSpans":[
	  {"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"claims-api"}}]},"scopeSpans":[{"spans":[{"name":"GET /claims","traceId":"0af7651916cd43dd8448eb211c80319c","spanId":"b7ad6b7169203331","startTimeUnixNano":"1732400000000000000","endTimeUnixNano":"1732400000100000000","attributes":[{"key":"journey.session_id","value":{"stringValue":"sess-12345678"}}]}]}]},
	  {"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"other-api"}}]},"scopeSpans":[{"spans":[{"name":"GET /x","traceId":"0af7651916cd43dd8448eb211c80319d","spanId":"b7ad6b7169203332","startTimeUnixNano":"1732400000000000000","endTimeUnixNano":"1732400000100000000","attributes":[{"key":"journey.session_id","value":{"stringValue":"sess-12345678"}}]}]}]}]}`)
	w := do(s, "/v1/otlp/v1/traces", "", "key-claims", body, false)
	if w.Code != 202 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	apps := map[string]bool{}
	for _, r := range fs.recs {
		apps[r.App] = true
	}
	if !apps["claims"] || apps["claims-api"] || !apps["other-api"] {
		t.Errorf("apps = %v, want claims (mapped) and other-api (unmapped)", apps)
	}
	var evs []model.JourneyEvent
	for _, r := range fs.recs {
		if r.App == "claims" {
			json.Unmarshal(r.Events, &evs)
		}
	}
	if len(evs) != 1 || evs[0].Attrs["service"] != "claims-api" {
		t.Errorf("original service not kept in attrs: %+v", evs)
	}
}

func TestOTLPProtobufGzip(t *testing.T) {
	s, fs, _ := setup(t)
	s.o.ServiceApps = map[string]string{"claims-api": "claims"}
	req := &coltrace.ExportTraceServiceRequest{ResourceSpans: []*tracepb.ResourceSpans{{
		Resource: &resourcepb.Resource{Attributes: []*commonpb.KeyValue{{Key: "service.name", Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_StringValue{StringValue: "claims-api"}}}}},
		ScopeSpans: []*tracepb.ScopeSpans{{Spans: []*tracepb.Span{{
			TraceId: bytes.Repeat([]byte{0xab}, 16), SpanId: bytes.Repeat([]byte{0xcd}, 8), Name: "GET /claims", Kind: tracepb.Span_SPAN_KIND_SERVER,
			StartTimeUnixNano: 1732400000000000000, EndTimeUnixNano: 1732400000100000000,
			Attributes: []*commonpb.KeyValue{{Key: "journey.session_id", Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_StringValue{StringValue: "sess-12345678"}}}},
		}}}},
	}}}
	raw, err := proto.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}
	var gz bytes.Buffer
	zw := gzip.NewWriter(&gz)
	zw.Write(raw)
	zw.Close()
	r := httptest.NewRequest("POST", "/v1/otlp/v1/traces", bytes.NewReader(gz.Bytes()))
	r.Header.Set("X-Journey-Key", "key-claims")
	r.Header.Set("Content-Type", "application/x-protobuf")
	r.Header.Set("Content-Encoding", "gzip")
	w := httptest.NewRecorder()
	s.Routes().ServeHTTP(w, r)
	if w.Code != 202 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	if len(fs.recs) != 1 || fs.recs[0].App != "claims" || fs.recs[0].SessionID != "sess-12345678" {
		t.Fatalf("records: %+v", fs.recs)
	}

	bad := httptest.NewRequest("POST", "/v1/otlp/v1/traces", bytes.NewReader([]byte{0xff, 0xff, 0xff}))
	bad.Header.Set("X-Journey-Key", "key-claims")
	bad.Header.Set("Content-Type", "application/x-protobuf")
	w = httptest.NewRecorder()
	s.Routes().ServeHTTP(w, bad)
	if w.Code != 400 {
		t.Errorf("garbage protobuf: %d", w.Code)
	}
}

// --- the capture switch (Administration > Journey configuration) ---

func withGate(s *Server, suiteOf map[string]string, suites map[string]bool) *capture.Gate {
	g := capture.NewGate(suiteOf)
	c := &capture.Config{Version: 1, Suites: map[string]capture.Suite{}}
	for id, on := range suites {
		c.Suites[id] = capture.Suite{Enabled: on}
	}
	g.Set(c)
	s.o.Gate = g
	return g
}

func TestCaptureOffDropsEventsAndReplayAtTheEdge(t *testing.T) {
	s, fs, tok := setup(t)
	withGate(s, map[string]string{"claims": "maple-market"}, map[string]bool{"maple-market": false})
	ev := []byte(`{"sessionId":"sess-12345678","events":[{"type":"ui","name":"click","ts":1700000000000}]}`)
	rp := []byte(`{"sessionId":"sess-12345678","seq":1,"events":[{"type":2,"timestamp":1}]}`)
	for _, path := range []string{"/v1/events", "/v1/replay"} {
		body := ev
		if path == "/v1/replay" {
			body = rp
		}
		w := do(s, path, tok, "key-claims", body, false)
		if w.Code != 202 || w.Header().Get("X-Journey-Capture") != "off" || !strings.Contains(w.Body.String(), `"accepted":0`) || !strings.Contains(w.Body.String(), `"capture":false`) {
			t.Errorf("%s: %d %q %s", path, w.Code, w.Header().Get("X-Journey-Capture"), w.Body)
		}
	}
	if len(fs.recs) != 0 {
		t.Fatalf("nothing may be forwarded while capture is off: %+v", fs.recs)
	}
	// An invalid app key is still refused (401), never answered as "paused"
	if w := do(s, "/v1/events", tok, "nope", ev, false); w.Code != 401 {
		t.Errorf("bad key: %d", w.Code)
	}
}

func TestCaptureOnStillForwardsAndSaysSo(t *testing.T) {
	s, fs, tok := setup(t)
	withGate(s, map[string]string{"claims": "maple-market"}, map[string]bool{"maple-market": true})
	w := do(s, "/v1/events", tok, "key-claims", []byte(`{"sessionId":"sess-12345678","events":[{"type":"ui","name":"click","ts":1700000000000}]}`), false)
	if w.Code != 202 || w.Header().Get("X-Journey-Capture") != "on" || len(fs.recs) != 1 {
		t.Fatalf("%d %q %d", w.Code, w.Header().Get("X-Journey-Capture"), len(fs.recs))
	}
}

func TestCaptureOnlyStopsTheSwitchedOffSuite(t *testing.T) {
	s, fs, tok := setup(t)
	s.o.AppKeys["key-other"] = "other-app"
	withGate(s, map[string]string{"claims": "maple-market"}, map[string]bool{"maple-market": false}) // other-app is in no suite
	ev := []byte(`{"sessionId":"sess-12345678","events":[{"type":"ui","name":"click","ts":1700000000000}]}`)
	if w := do(s, "/v1/events", tok, "key-other", ev, false); w.Code != 202 || w.Header().Get("X-Journey-Capture") != "on" {
		t.Fatalf("an app outside the suite is captured: %d %q", w.Code, w.Header().Get("X-Journey-Capture"))
	}
	if len(fs.recs) != 1 || fs.recs[0].App != "other-app" {
		t.Errorf("records: %+v", fs.recs)
	}
}

func TestConfigEndpointTellsTheSDK(t *testing.T) {
	s, _, _ := setup(t)
	get := func(key string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", "/v1/config", nil)
		if key != "" {
			r.Header.Set("X-Journey-Key", key)
		}
		w := httptest.NewRecorder()
		s.Routes().ServeHTTP(w, r)
		return w
	}
	if w := get("key-claims"); w.Code != 200 || !strings.Contains(w.Body.String(), `"capture":true`) || w.Header().Get("X-Journey-Capture") != "on" {
		t.Errorf("no gate means on: %d %s", w.Code, w.Body)
	}
	g := withGate(s, map[string]string{"claims": "maple-market"}, map[string]bool{"maple-market": false})
	if w := get("key-claims"); w.Code != 200 || !strings.Contains(w.Body.String(), `"capture":false`) || w.Header().Get("X-Journey-Capture") != "off" || w.Header().Get("Cache-Control") != "no-store" {
		t.Errorf("off: %d %s %v", w.Code, w.Body, w.Header())
	}
	g.Set(&capture.Config{Suites: map[string]capture.Suite{"maple-market": {Enabled: true}}})
	if w := get("key-claims"); !strings.Contains(w.Body.String(), `"capture":true`) {
		t.Errorf("switched back on: %s", w.Body)
	}
	if w := get(""); w.Code != 401 {
		t.Errorf("a key is required: %d", w.Code)
	}
	if w := get("nope"); w.Code != 401 {
		t.Errorf("a known key is required: %d", w.Code)
	}
}

func TestCORSLetsABrowserSDKReadTheCaptureHeader(t *testing.T) {
	s, _, _ := setup(t)
	s.o.Origins = []string{"https://app.example.com"}
	r := httptest.NewRequest("GET", "/v1/config", nil)
	r.Header.Set("Origin", "https://app.example.com")
	r.Header.Set("X-Journey-Key", "key-claims")
	w := httptest.NewRecorder()
	s.Routes().ServeHTTP(w, r)
	if w.Header().Get("Access-Control-Expose-Headers") != "X-Journey-Capture" || !strings.Contains(w.Header().Get("Access-Control-Allow-Methods"), "GET") {
		t.Errorf("headers: %v", w.Header())
	}
}

func TestCaptureOffDropsBackendSpansOfThatSuiteOnly(t *testing.T) {
	s, fs, _ := setup(t)
	s.o.ServiceApps = map[string]string{"claims-api": "claims"}
	withGate(s, map[string]string{"claims": "maple-market"}, map[string]bool{"maple-market": false})
	span := func(service, id string) string {
		return `{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"` + service + `"}}]},"scopeSpans":[{"spans":[{"name":"GET /x","traceId":"0af7651916cd43dd8448eb211c80319` + id + `","spanId":"b7ad6b716920333` + id + `","startTimeUnixNano":"1732400000000000000","endTimeUnixNano":"1732400000100000000","attributes":[{"key":"journey.session_id","value":{"stringValue":"sess-12345678"}}]}]}]}`
	}
	// one request with a span from the switched-off suite (claims-api maps to claims) and one from a service in no suite
	w := do(s, "/v1/otlp/v1/traces", "", "key-claims", []byte(`{"resourceSpans":[`+span("claims-api", "c")+`,`+span("other-api", "d")+`]}`), false)
	if w.Code != 202 || w.Header().Get("X-Journey-Capture") != "on" {
		t.Fatalf("%d %q %s", w.Code, w.Header().Get("X-Journey-Capture"), w.Body)
	}
	apps := map[string]bool{}
	for _, r := range fs.recs {
		apps[r.App] = true
	}
	if apps["claims"] || !apps["other-api"] {
		t.Errorf("only the switched-off suite's spans are dropped: %v", apps)
	}
	// a request with nothing but switched-off spans is answered as paused
	fs.recs = nil
	w = do(s, "/v1/otlp/v1/traces", "", "key-claims", []byte(`{"resourceSpans":[`+span("claims-api", "e")+`]}`), false)
	if w.Code != 202 || w.Header().Get("X-Journey-Capture") != "off" || len(fs.recs) != 0 {
		t.Errorf("%d %q %d", w.Code, w.Header().Get("X-Journey-Capture"), len(fs.recs))
	}
}

func TestFlagsEndpointServesTheFlagsOfTheAppOfTheKey(t *testing.T) {
	s, _, _ := setup(t)
	get := func(key string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", "/v1/flags", nil)
		if key != "" {
			r.Header.Set("X-Journey-Key", key)
		}
		w := httptest.NewRecorder()
		s.Routes().ServeHTTP(w, r)
		return w
	}
	if w := get(""); w.Code != 401 {
		t.Errorf("a key is needed: %d", w.Code)
	}
	if w := get("key-claims"); w.Code != 200 || !strings.Contains(w.Body.String(), `"flags":[]`) {
		t.Errorf("nothing published yet is an empty list: %d %s", w.Code, w.Body)
	}
	st := &flags.Store{}
	st.Set(flags.Build([]flags.Flag{
		{App: "claims", Key: "new-form", Name: "New form", Enabled: true, Rollout: 100, Default: "off", Variants: []flags.Variant{{Key: "off", Weight: 1}, {Key: "on", Weight: 1}}},
		{App: "billing", Key: "other", Name: "Other", Enabled: true, Rollout: 100, Default: "a", Variants: []flags.Variant{{Key: "a", Weight: 1}, {Key: "b", Weight: 1}}},
	}, nil, 9))
	s.o.Flags = st
	w := get("key-claims")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"new-form"`) || strings.Contains(w.Body.String(), `"other"`) || !strings.Contains(w.Body.String(), `"version":9`) || w.Header().Get("Cache-Control") != "no-store" {
		t.Errorf("only the app's own flags: %d %s", w.Code, w.Body)
	}
}

func TestContentEndpointServesTheContentOfTheAppOfTheKey(t *testing.T) {
	s, _, _ := setup(t)
	get := func(key string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", "/v1/content", nil)
		if key != "" {
			r.Header.Set("X-Journey-Key", key)
		}
		w := httptest.NewRecorder()
		s.Routes().ServeHTTP(w, r)
		return w
	}
	if w := get(""); w.Code != 401 {
		t.Errorf("a key is needed: %d", w.Code)
	}
	if w := get("key-claims"); w.Code != 200 || !strings.Contains(w.Body.String(), `"items":[]`) {
		t.Errorf("nothing published yet is an empty list: %d %s", w.Code, w.Body)
	}
	st := &content.Store{}
	st.Set(content.Build([]content.Item{
		{App: "claims", Key: "promo", Type: "banner", Value: "Hello", Severity: "info", Enabled: true},
		{App: "billing", Key: "other", Type: "text", Value: "No", Enabled: true},
	}, 4, 0))
	s.o.Content = st
	w := get("key-claims")
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"promo"`) || strings.Contains(w.Body.String(), `"other"`) || !strings.Contains(w.Body.String(), `"version":4`) || w.Header().Get("Cache-Control") != "no-store" {
		t.Errorf("only the app's own content: %d %s", w.Code, w.Body)
	}
}

func TestAppConfigEndpointServesTheActiveVersionOfTheAppOfTheKey(t *testing.T) {
	s, _, _ := setup(t)
	get := func(key string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", "/v1/appconfig", nil)
		if key != "" {
			r.Header.Set("X-Journey-Key", key)
		}
		w := httptest.NewRecorder()
		s.Routes().ServeHTTP(w, r)
		return w
	}
	if get("").Code != 401 {
		t.Error("a key is needed")
	}
	if w := get("key-claims"); w.Code != 200 || strings.TrimSpace(w.Body.String()) != `{"version":0,"config":{},"channel":"stable"}` {
		t.Errorf("nothing published yet is version 0 and an empty document: %d %s", w.Code, w.Body)
	}
	st := &appconfig.Store{}
	st.Set(appconfig.Build(map[string]appconfig.Active{
		"claims":  {Version: 3, Config: json.RawMessage(`{"cart":{"maxItems":10}}`)},
		"billing": {Version: 1, Config: json.RawMessage(`{"other":true}`)},
	}, 6))
	s.o.AppConfig = st
	w := get("key-claims")
	if w.Code != 200 || strings.TrimSpace(w.Body.String()) != `{"version":3,"config":{"cart":{"maxItems":10}},"channel":"stable"}` || w.Header().Get("Cache-Control") != "no-store" {
		t.Errorf("only the app's own active version, with nothing about who wrote it: %d %s", w.Code, w.Body)
	}
}

func TestABackendReadsItsOwnConfigurationWithItsOwnKeyAndNothingElse(t *testing.T) {
	s, _, _ := setup(t)
	s.o.ServiceApps = map[string]string{"claims-api": "claims", "claims-worker": "claims", "orphan-api": ""}
	s.o.ServiceKeys = map[string]string{"svc-claims-api": "claims-api", "svc-claims-worker": "claims-worker", "svc-orphan": "orphan-api"}
	st := &appconfig.Store{}
	st.Set(appconfig.Build(map[string]appconfig.Active{
		"claims":               {Version: 3, Config: json.RawMessage(`{"cart":{"maxItems":10}}`)},
		"claims/claims-api":    {Version: 2, Config: json.RawMessage(`{"poolSize":20}`)},
		"claims/claims-worker": {Version: 5, Config: json.RawMessage(`{"batch":100}`)},
	}, 7))
	s.o.AppConfig = st
	get := func(key string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", "/v1/appconfig", nil)
		r.Header.Set("X-Journey-Key", key)
		w := httptest.NewRecorder()
		s.Routes().ServeHTTP(w, r)
		return w
	}
	if w := get("svc-claims-api"); w.Code != 200 || strings.TrimSpace(w.Body.String()) != `{"version":2,"config":{"poolSize":20},"channel":"stable"}` || w.Header().Get("Cache-Control") != "no-store" {
		t.Errorf("a backend gets its own document: %d %s", w.Code, w.Body)
	}
	if w := get("svc-claims-worker"); w.Code != 200 || strings.TrimSpace(w.Body.String()) != `{"version":5,"config":{"batch":100},"channel":"stable"}` {
		t.Errorf("another backend of the same app gets its own, not the first's: %d %s", w.Code, w.Body)
	}
	// the app key is in every browser: it must never reach a backend's document, and a service key never gets the browser's
	if w := get("key-claims"); w.Code != 200 || strings.TrimSpace(w.Body.String()) != `{"version":3,"config":{"cart":{"maxItems":10}},"channel":"stable"}` || strings.Contains(w.Body.String(), "poolSize") {
		t.Errorf("the app key gets the browser document only: %d %s", w.Code, w.Body)
	}
	if w := get("svc-claims-api"); strings.Contains(w.Body.String(), "maxItems") {
		t.Errorf("a service key never gets the browser document: %s", w.Body)
	}
	if w := get("svc-orphan"); w.Code != 403 {
		t.Errorf("a service that belongs to no micro app: %d", w.Code)
	}
	if w := get("nope"); w.Code != 401 {
		t.Errorf("an unknown key: %d", w.Code)
	}
	// a backend with nothing published is version 0 and empty, like the browser
	s.o.AppConfig.Set(appconfig.Build(map[string]appconfig.Active{}, 8))
	if w := get("svc-claims-api"); w.Code != 200 || strings.TrimSpace(w.Body.String()) != `{"version":0,"config":{},"channel":"stable"}` {
		t.Errorf("%d %s", w.Code, w.Body)
	}
}

// --- stopping one kind of error ---

func gateWithErrorsOff(s *Server, off ...string) {
	g := capture.NewGate(map[string]string{"claims": "maple-market"})
	g.Set(&capture.Config{Version: 1, Suites: map[string]capture.Suite{"maple-market": {Enabled: true, ErrorsOff: off}}})
	s.o.Gate = g
}

func TestAKindOfErrorThatIsSwitchedOffIsNotCollectedButEverythingElseIs(t *testing.T) {
	s, fs, tok := setup(t)
	gateWithErrorsOff(s, capture.KindJS, capture.KindAPI)
	body := []byte(`{"sessionId":"sess-12345678","events":[
	  {"type":"error","name":"js.error","severity":"error","ts":1700000000000},
	  {"type":"ui","name":"http.request","severity":"error","ts":1700000000001},
	  {"type":"ui","name":"http.request","severity":"info","ts":1700000000002},
	  {"type":"ui","name":"click","ts":1700000000003}]}`)
	w := do(s, "/v1/events", tok, "key-claims", body, false)
	if w.Code != 202 || w.Header().Get("X-Journey-Capture") != "on" || !strings.Contains(w.Body.String(), `"accepted":2`) {
		t.Fatalf("%d %q %s", w.Code, w.Header().Get("X-Journey-Capture"), w.Body)
	}
	if len(fs.recs) != 1 {
		t.Fatalf("records: %d", len(fs.recs))
	}
	var evs []model.JourneyEvent
	_ = json.Unmarshal(fs.recs[0].Events, &evs)
	if len(evs) != 2 || evs[0].Name != "http.request" || evs[0].Severity != "info" || evs[1].Name != "click" {
		t.Errorf("the failed call and the script error are gone; the working call and the click stay: %+v", evs)
	}
}

func TestARequestOfOnlySwitchedOffErrorsIsAcceptedNotRefused(t *testing.T) {
	s, fs, tok := setup(t)
	gateWithErrorsOff(s, capture.KindJS)
	w := do(s, "/v1/events", tok, "key-claims", []byte(`{"sessionId":"sess-12345678","events":[{"type":"error","name":"js.error","severity":"error","ts":1700000000000}]}`), false)
	if w.Code != 202 || !strings.Contains(w.Body.String(), `"accepted":0`) || len(fs.recs) != 0 {
		t.Errorf("an SDK must not retry or log a failure: %d %s %d", w.Code, w.Body, len(fs.recs))
	}
	// a request that is really invalid is still refused
	if w := do(s, "/v1/events", tok, "key-claims", []byte(`{"sessionId":"sess-12345678","events":[{"type":"nope","name":"x"}]}`), false); w.Code != 400 {
		t.Errorf("invalid: %d", w.Code)
	}
}

func TestBackendErrorSpansAreNotCollectedWhenThatKindIsOff(t *testing.T) {
	s, fs, _ := setup(t)
	gateWithErrorsOff(s, capture.KindBackend)
	span := func(id, status string) string {
		return `{"name":"POST /api/checkout","traceId":"0af7651916cd43dd8448eb211c80319` + id + `","spanId":"b7ad6b716920333` + id + `","startTimeUnixNano":"1732400000000000000","endTimeUnixNano":"1732400000100000000","status":{"code":` + status + `},"attributes":[{"key":"journey.session_id","value":{"stringValue":"sess-12345678"}}]}`
	}
	body := `{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"claims"}}]},"scopeSpans":[{"spans":[` + span("c", "2") + `,` + span("d", "1") + `]}]}]}`
	w := do(s, "/v1/otlp/v1/traces", "", "key-claims", []byte(body), false)
	if w.Code != 202 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	n, errs := 0, 0
	for _, r := range fs.recs {
		var evs []model.JourneyEvent
		_ = json.Unmarshal(r.Events, &evs)
		for _, e := range evs {
			n++
			if e.Severity == "error" {
				errs++
			}
		}
	}
	if n != 1 || errs != 0 {
		t.Errorf("the failed span is dropped and the good one is kept: %d spans, %d errors", n, errs)
	}
}

func getJSON(s *Server, path, tok, key string) (int, map[string]any) {
	r := httptest.NewRequest("GET", path, nil)
	if tok != "" {
		r.Header.Set("Authorization", "Bearer "+tok)
	}
	if key != "" {
		r.Header.Set("X-Journey-Key", key)
	}
	w := httptest.NewRecorder()
	s.Routes().ServeHTTP(w, r)
	var m map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &m)
	return w.Code, m
}

func TestReleaseAnswersOnlyForTheSignedInPersonAndNeverShowsTheRules(t *testing.T) {
	s, _, tok := setup(t) // the person is Jane.Doe, of the app claims
	if code, _ := getJSON(s, "/v1/release", "", "key-claims"); code != 401 {
		t.Errorf("no token: %d", code)
	}
	if code, _ := getJSON(s, "/v1/release", tok, ""); code != 401 {
		t.Errorf("no key: %d", code)
	}
	// no rules: stable, the app's own newest version
	if code, m := getJSON(s, "/v1/release", tok, "key-claims"); code != 200 || m["channel"] != "stable" || m["version"] != "" || m["reason"] != "default" || m["app"] != "claims" || m["environment"] != "production" {
		t.Errorf("no rules: %d %v", code, m)
	}
	st := &rollout.Store{}
	st.Set(&rollout.Config{Version: 1, Rules: map[string]rollout.Rules{
		"claims|production": {Default: rollout.Release{Version: "1.1.0"}, Users: map[string]rollout.Release{"jane.doe": {Version: "1.2.0", Channel: "green"}, "someone.else": {Version: "9.9.9", Channel: "secret-channel"}}},
		"claims|staging":    {Default: rollout.Release{Version: "0.9.0", Channel: "blue"}},
	}})
	s.o.Rollout = st
	r := httptest.NewRequest("GET", "/v1/release", nil)
	r.Header.Set("Authorization", "Bearer "+tok)
	r.Header.Set("X-Journey-Key", "key-claims")
	w := httptest.NewRecorder()
	s.Routes().ServeHTTP(w, r)
	var m map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &m)
	if w.Code != 200 || m["version"] != "1.2.0" || m["channel"] != "green" || m["reason"] == "default" || m["ttl"] != float64(300) || w.Header().Get("Cache-Control") != "no-store" {
		t.Errorf("a named user (any case): %d %s", w.Code, w.Body)
	}
	if strings.Contains(w.Body.String(), "someone.else") || strings.Contains(w.Body.String(), "secret-channel") || strings.Contains(w.Body.String(), "9.9.9") {
		t.Errorf("the rules of other people leaked: %s", w.Body)
	}
	if _, m := getJSON(s, "/v1/release?environment=staging", tok, "key-claims"); m["version"] != "0.9.0" || m["channel"] != "blue" || m["environment"] != "staging" {
		t.Errorf("another environment has its own rules: %v", m)
	}
	if _, m := getJSON(s, "/v1/release?environment=qa", tok, "key-claims"); m["channel"] != "stable" {
		t.Errorf("an environment with no rules: %v", m)
	}
	if code, _ := getJSON(s, "/v1/release?environment=Prod%20!", tok, "key-claims"); code != 400 {
		t.Errorf("a bad environment: %d", code)
	}
}

func TestAppConfigServesAChannelAndFallsBackToStable(t *testing.T) {
	s, _, _ := setup(t)
	st := &appconfig.Store{}
	st.Set(appconfig.Build(map[string]appconfig.Active{
		"claims":       {Version: 3, Config: json.RawMessage(`{"api":"blue"}`)},
		"claims@green": {Version: 1, Config: json.RawMessage(`{"journey":{"requestHeaders":{"X-Release":"green"}}}`)},
	}, 1))
	s.o.AppConfig = st
	if code, m := getJSON(s, "/v1/appconfig?channel=green", "", "key-claims"); code != 200 || m["channel"] != "green" || m["version"] != float64(1) {
		t.Errorf("green: %d %v", code, m)
	}
	if code, m := getJSON(s, "/v1/appconfig", "", "key-claims"); code != 200 || m["channel"] != "stable" || m["version"] != float64(3) {
		t.Errorf("stable: %d %v", code, m)
	}
	if _, m := getJSON(s, "/v1/appconfig?channel=canary", "", "key-claims"); m["channel"] != "stable" || m["version"] != float64(3) {
		t.Errorf("a channel with no document runs on stable: %v", m)
	}
	if code, _ := getJSON(s, "/v1/appconfig?channel=Green!", "", "key-claims"); code != 400 {
		t.Errorf("a bad channel: %d", code)
	}
}

func TestFlagsContentAndAppConfigAreServedPerEnvironment(t *testing.T) {
	s, _, _ := setup(t)
	fl := func(env string) flags.Flag {
		return flags.Flag{App: "claims", Env: env, Key: "new-form-" + env, Name: "New form", Enabled: true, Rollout: 100, Default: "off", Variants: []flags.Variant{{Key: "off", Weight: 1}, {Key: "on", Weight: 1}}}
	}
	fs := &flags.Store{}
	fs.Set(flags.Build([]flags.Flag{fl(""), fl("staging")}, nil, 2))
	s.o.Flags = fs
	cs := &content.Store{}
	cs.Set(content.Build([]content.Item{
		{App: "claims", Key: "promo", Type: "text", Value: "Production", Enabled: true},
		{App: "claims", Env: "staging", Key: "promo", Type: "text", Value: "Staging", Enabled: true},
	}, 3, 0))
	s.o.Content = cs
	as := &appconfig.Store{}
	as.Set(appconfig.Build(map[string]appconfig.Active{
		"claims":               {Version: 3, Config: json.RawMessage(`{"env":"prod"}`)},
		"claims~staging":       {Version: 1, Config: json.RawMessage(`{"env":"staging"}`)},
		"claims@green~staging": {Version: 2, Config: json.RawMessage(`{"env":"staging-green"}`)},
	}, 4))
	s.o.AppConfig = as
	body := func(path string) (int, string) {
		r := httptest.NewRequest("GET", path, nil)
		r.Header.Set("X-Journey-Key", "key-claims")
		w := httptest.NewRecorder()
		s.Routes().ServeHTTP(w, r)
		return w.Code, w.Body.String()
	}
	if code, b := body("/v1/flags"); code != 200 || !strings.Contains(b, "new-form-") || strings.Contains(b, "staging") || strings.Contains(b, `"env"`) {
		t.Errorf("no environment is production, and the browser never sees the field: %d %s", code, b)
	}
	if _, b := body("/v1/flags?environment=staging"); !strings.Contains(b, "new-form-staging") || strings.Contains(b, `"new-form-"`) || strings.Contains(b, `"env"`) {
		t.Errorf("staging: %s", b)
	}
	if _, b := body("/v1/flags?environment=dev"); !strings.Contains(b, `"flags":[]`) {
		t.Errorf("an environment with nothing serves nothing: %s", b)
	}
	if _, b := body("/v1/content"); !strings.Contains(b, "Production") || strings.Contains(b, "Staging") || strings.Contains(b, `"env"`) {
		t.Errorf("content, production: %s", b)
	}
	if _, b := body("/v1/content?environment=staging"); !strings.Contains(b, "Staging") || strings.Contains(b, "Production") {
		t.Errorf("content, staging: %s", b)
	}
	if _, b := body("/v1/content?environment=dev"); !strings.Contains(b, `"items":[]`) {
		t.Errorf("content, dev: %s", b)
	}
	if _, b := body("/v1/appconfig"); !strings.Contains(b, `"env":"prod"`) {
		t.Errorf("app config, production: %s", b)
	}
	if _, b := body("/v1/appconfig?environment=staging"); !strings.Contains(b, `"version":1`) || !strings.Contains(b, `"env":"staging"`) {
		t.Errorf("app config, staging: %s", b)
	}
	if _, b := body("/v1/appconfig?environment=staging&channel=green"); !strings.Contains(b, `"channel":"green"`) || !strings.Contains(b, "staging-green") {
		t.Errorf("a channel in staging: %s", b)
	}
	if _, b := body("/v1/appconfig?environment=staging&channel=canary"); !strings.Contains(b, `"channel":"stable"`) || !strings.Contains(b, `"env":"staging"`) {
		t.Errorf("a channel with no document falls back to stable of the same environment: %s", b)
	}
	if _, b := body("/v1/appconfig?environment=dev"); strings.TrimSpace(b) != `{"version":0,"config":{},"channel":"stable"}` {
		t.Errorf("app config, dev: %s", b)
	}
	for _, p := range []string{"/v1/flags", "/v1/content", "/v1/appconfig"} {
		if code, _ := body(p + "?environment=Bad%20Env"); code != 400 {
			t.Errorf("%s with a bad environment: %d", p, code)
		}
	}
}

func TestNamedConfigurationsAreServedByNameOrAllTogether(t *testing.T) {
	s, _, _ := setup(t) // the app is claims, the key key-claims
	s.o.ServiceApps = map[string]string{"claims-api": "claims"}
	s.o.ServiceKeys = map[string]string{"svc-claims-api": "claims-api"}
	st := &appconfig.Store{}
	d := func(v string) json.RawMessage { return json.RawMessage(v) }
	st.Set(appconfig.Build(map[string]appconfig.Active{
		"claims":                      {Version: 3, Config: d(`{"cart":{"maxItems":10}}`)},
		"claims:limits":               {Version: 2, Config: d(`{"max":10}`)},
		"claims:limits@preview":       {Version: 1, Config: d(`{"max":20}`)},
		"claims:ui-theme":             {Version: 1, Config: d(`{"accent":"blue"}`)},
		"claims:limits~staging":       {Version: 7, Config: d(`{"max":99}`)},
		"claims:staging-only~staging": {Version: 1, Config: d(`{"x":1}`)},
		"claims/claims-api":           {Version: 2, Config: d(`{"poolSize":20}`)},
		"billing:limits":              {Version: 4, Config: d(`{"other":"app"}`)},
	}, 9))
	s.o.AppConfig = st
	get := func(q, key string) (int, map[string]any) { return getJSON(s, "/v1/appconfig"+q, "", key) }

	// without either parameter the answer is what it always was: no name, no configs
	code, m := get("", "key-claims")
	if code != 200 || m["version"] != float64(3) || m["channel"] != "stable" || m["name"] != nil || m["configs"] != nil {
		t.Errorf("default unchanged: %d %v", code, m)
	}
	// one named configuration, with its own version and the name in the answer
	code, m = get("?name=limits", "key-claims")
	if code != 200 || m["version"] != float64(2) || m["name"] != "limits" || m["config"].(map[string]any)["max"] != float64(10) || m["channel"] != "stable" {
		t.Errorf("limits: %d %v", code, m)
	}
	// in a channel it has a document in, that one; in a channel it has none in, the stable one of the same configuration (and the channel said is stable)
	if _, m := get("?name=limits&channel=preview", "key-claims"); m["version"] != float64(1) || m["channel"] != "preview" || m["config"].(map[string]any)["max"] != float64(20) {
		t.Errorf("limits in preview: %v", m)
	}
	if _, m := get("?name=ui-theme&channel=preview", "key-claims"); m["version"] != float64(1) || m["channel"] != "stable" || m["name"] != "ui-theme" {
		t.Errorf("ui-theme falls back to stable in the same environment: %v", m)
	}
	// a configuration that does not exist is version 0 and an empty document; so is one of another app
	if _, m := get("?name=nothing", "key-claims"); m["version"] != float64(0) || len(m["config"].(map[string]any)) != 0 || m["name"] != "nothing" {
		t.Errorf("no such configuration: %v", m)
	}
	// environments are separate for every name: staging has its own limits and the default of production is not served there
	if _, m := get("?name=limits&environment=staging", "key-claims"); m["version"] != float64(7) || m["config"].(map[string]any)["max"] != float64(99) {
		t.Errorf("limits in staging: %v", m)
	}
	if _, m := get("?name=ui-theme&environment=staging", "key-claims"); m["version"] != float64(0) {
		t.Errorf("production's ui-theme is not served in staging: %v", m)
	}
	if _, m := get("?name=limits&environment=dev", "key-claims"); m["version"] != float64(0) {
		t.Errorf("an environment with nothing serves nothing: %v", m)
	}

	// names=all: the default document as before, and every active named configuration of the app, in the asked channel and environment
	code, m = get("?names=all", "key-claims")
	cf, _ := m["configs"].(map[string]any)
	if code != 200 || m["version"] != float64(3) || len(cf) != 2 || cf["limits"].(map[string]any)["version"] != float64(2) || cf["ui-theme"].(map[string]any)["config"].(map[string]any)["accent"] != "blue" {
		t.Errorf("names=all: %d %v", code, m)
	}
	if _, ok := cf["billing"]; ok || cf["default"] != nil {
		t.Errorf("another app's, or the default one, in configs: %v", cf)
	}
	if _, m := get("?names=all&channel=preview", "key-claims"); m["channel"] != "stable" || m["configs"].(map[string]any)["limits"].(map[string]any)["version"] != float64(1) || m["configs"].(map[string]any)["ui-theme"].(map[string]any)["version"] != float64(1) {
		t.Errorf("names=all in preview: its own limits, the stable ui-theme: %v", m)
	}
	if _, m := get("?names=all&environment=staging", "key-claims"); len(m["configs"].(map[string]any)) != 2 || m["version"] != float64(0) || m["configs"].(map[string]any)["limits"].(map[string]any)["version"] != float64(7) {
		t.Errorf("names=all in staging: %v", m)
	}
	if _, m := get("?names=all&environment=dev", "key-claims"); m["configs"] == nil || len(m["configs"].(map[string]any)) != 0 {
		t.Errorf("an environment with nothing has an empty configs, not none: %v", m)
	}

	// bad parameters
	for _, q := range []string{"?name=Limits", "?name=a%20b", "?names=some", "?names=1"} {
		if code, _ := get(q, "key-claims"); code != 400 {
			t.Errorf("%s: %d", q, code)
		}
	}
	// a backend service has one configuration: its own, never a name, never the names
	if code, m := get("", "svc-claims-api"); code != 200 || m["version"] != float64(2) {
		t.Errorf("a service reads its own: %d %v", code, m)
	}
	if code, m := get("?name=default", "svc-claims-api"); code != 200 || m["version"] != float64(2) || m["name"] != "default" {
		t.Errorf("a service may name the default: %d %v", code, m)
	}
	for _, q := range []string{"?name=limits", "?names=all"} {
		if code, m := get(q, "svc-claims-api"); code != 400 || !strings.Contains(m["error"].(string), "a backend service has one configuration") {
			t.Errorf("service %s: %d %v", q, code, m)
		}
	}
	// the app key never gets a service's document by asking for a name
	if _, m := get("?name=claims-api", "key-claims"); m["version"] != float64(0) {
		t.Errorf("a name is not a service: %v", m)
	}
}
