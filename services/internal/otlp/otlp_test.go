package otlp

import "testing"

const sample = `{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"claims-api"}}]},
"scopeSpans":[{"spans":[
 {"traceId":"0af7651916cd43dd8448eb211c80319c","spanId":"b7ad6b7169203331","name":"GET /claims/{id}","kind":2,
  "startTimeUnixNano":"1732400000000000000","endTimeUnixNano":"1732400000250000000",
  "attributes":[{"key":"journey.session_id","value":{"stringValue":"sess-12345678"}},
                {"key":"http.url","value":{"stringValue":"/claims/1"}},
                {"key":"url","value":{"stringValue":"/claims/1?ssn=1"}},
                {"key":"http.status_code","value":{"intValue":"200"}}],
  "status":{"code":1}},
 {"traceId":"0af7651916cd43dd8448eb211c80319c","spanId":"c7ad6b7169203332","parentSpanId":"b7ad6b7169203331","name":"db.query",
  "startTimeUnixNano":1732400000100000000,"endTimeUnixNano":1732400000200000000,
  "attributes":[{"key":"session.id","value":{"stringValue":"sess-12345678"}}],
  "status":{"code":2,"message":"timeout"}},
 {"traceId":"x","spanId":"y","name":"no session","startTimeUnixNano":"1","endTimeUnixNano":"2","attributes":[]}
]}]}]}`

func TestConvert(t *testing.T) {
	out, dropped, err := Convert([]byte(sample))
	if err != nil {
		t.Fatal(err)
	}
	if dropped != 1 {
		t.Errorf("dropped=%d", dropped)
	}
	evs := out["sess-12345678"]
	if len(evs) != 2 {
		t.Fatalf("events: %d", len(evs))
	}
	a, b := evs[0], evs[1]
	if a.App != "claims-api" || a.Name != "GET /claims/{id}" || a.Type != "trace" || a.Severity != "info" {
		t.Errorf("a: %+v", a)
	}
	if a.TS != 1732400000000 || a.DurationMs == nil || *a.DurationMs != 250 {
		t.Errorf("timing: ts=%d dur=%v", a.TS, a.DurationMs)
	}
	if a.TraceID == "" || a.SpanID == "" {
		t.Error("ids")
	}
	if a.Attrs["url"] != "/claims/1" { // scrubbed
		t.Errorf("url not scrubbed: %v", a.Attrs["url"])
	}
	if a.Attrs["http.status_code"] != int64(200) {
		t.Errorf("int attr: %#v", a.Attrs["http.status_code"])
	}
	if a.Attrs["span.kind"] != "server" {
		t.Errorf("span.kind: %v", a.Attrs["span.kind"])
	}
	if _, ok := a.Attrs["journey.session_id"]; ok {
		t.Error("session attr should be removed from attrs")
	}
	if b.Severity != "error" || b.Attrs["message"] != "timeout" || b.Attrs["parentSpanId"] != "b7ad6b7169203331" {
		t.Errorf("b: %+v", b)
	}
}

func TestBadJSON(t *testing.T) {
	if _, _, err := Convert([]byte("{")); err == nil {
		t.Error("expected error")
	}
}

func TestDeploymentAttrsOnRequestSpansOnly(t *testing.T) {
	body := `{"resourceSpans":[{"resource":{"attributes":[
	  {"key":"service.name","value":{"stringValue":"checkout-api"}},
	  {"key":"service.version","value":{"stringValue":"2.4.1"}},
	  {"key":"container.name","value":{"stringValue":"maple-checkout"}},
	  {"key":"host.name","value":{"stringValue":"node-7"}},
	  {"key":"deployment.environment.name","value":{"stringValue":"staging"}},
	  {"key":"process.command_line","value":{"stringValue":"java -jar app.jar --password=hunter2"}},
	  {"key":"service.instance.id","value":{"intValue":"12"}}]},
	"scopeSpans":[{"spans":[
	 {"traceId":"a","spanId":"b","name":"POST /api/checkout","kind":2,"startTimeUnixNano":"1000000","endTimeUnixNano":"2000000",
	  "attributes":[{"key":"journey.session_id","value":{"stringValue":"s-1"}},{"key":"service.version","value":{"stringValue":"from-the-span"}}]},
	 {"traceId":"a","spanId":"c","parentSpanId":"b","name":"db.write cart","kind":1,"startTimeUnixNano":"1100000","endTimeUnixNano":"1200000",
	  "attributes":[{"key":"journey.session_id","value":{"stringValue":"s-1"}}]}]}]}]}`
	out, _, err := Convert([]byte(body))
	if err != nil {
		t.Fatal(err)
	}
	evs := out["s-1"]
	if len(evs) != 2 {
		t.Fatalf("events: %d", len(evs))
	}
	srv, child := evs[0], evs[1]
	if srv.Environment != "staging" || child.Environment != "staging" {
		t.Errorf("every span carries the environment of its resource: %q %q", srv.Environment, child.Environment)
	}
	if srv.Attrs["container.name"] != "maple-checkout" || srv.Attrs["host.name"] != "node-7" || srv.Attrs["deployment.environment.name"] != "staging" {
		t.Errorf("request span lacks deployment facts: %v", srv.Attrs)
	}
	if srv.Attrs["service.version"] != "from-the-span" {
		t.Errorf("a span's own attribute must win: %v", srv.Attrs["service.version"])
	}
	if _, ok := srv.Attrs["process.command_line"]; ok {
		t.Error("a resource attribute outside the allow-list (it can hold secrets) was kept")
	}
	if _, ok := srv.Attrs["service.instance.id"]; ok {
		t.Error("non-string values are not kept")
	}
	if _, ok := child.Attrs["container.name"]; ok {
		t.Error("child spans must not repeat the deployment facts")
	}
}
