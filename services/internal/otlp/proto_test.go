package otlp

import (
	"testing"

	coltrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	resourcepb "go.opentelemetry.io/proto/otlp/resource/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
	"google.golang.org/protobuf/proto"
)

func str(k, v string) *commonpb.KeyValue {
	return &commonpb.KeyValue{Key: k, Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_StringValue{StringValue: v}}}
}

func TestConvertProtoMatchesJSONRules(t *testing.T) {
	trace := []byte{0x0a, 0xf7, 0x65, 0x19, 0x16, 0xcd, 0x43, 0xdd, 0x84, 0x48, 0xeb, 0x21, 0x1c, 0x80, 0x31, 0x9c}
	req := &coltrace.ExportTraceServiceRequest{ResourceSpans: []*tracepb.ResourceSpans{{
		Resource: &resourcepb.Resource{Attributes: []*commonpb.KeyValue{str("service.name", "checkout-api")}},
		ScopeSpans: []*tracepb.ScopeSpans{{Spans: []*tracepb.Span{
			{
				TraceId: trace, SpanId: []byte{1, 2, 3, 4, 5, 6, 7, 8}, ParentSpanId: []byte{8, 7, 6, 5, 4, 3, 2, 1},
				Name: "POST /api/checkout", Kind: tracepb.Span_SPAN_KIND_SERVER,
				StartTimeUnixNano: 1732400000000000000, EndTimeUnixNano: 1732400000250000000,
				Attributes: []*commonpb.KeyValue{
					str("journey.session_id", "sess-12345678"),
					str("http.route", "/api/checkout"),
					{Key: "http.status_code", Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_IntValue{IntValue: 503}}},
				},
				Status: &tracepb.Status{Code: tracepb.Status_STATUS_CODE_ERROR, Message: "HTTP 503"},
			},
			{TraceId: trace, SpanId: []byte{9, 9, 9, 9, 9, 9, 9, 9}, Name: "no session", StartTimeUnixNano: 1, EndTimeUnixNano: 2},
		}}},
	}}}
	body, err := proto.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}
	out, dropped, err := ConvertProto(body)
	if err != nil {
		t.Fatal(err)
	}
	if dropped != 1 {
		t.Errorf("dropped=%d", dropped)
	}
	evs := out["sess-12345678"]
	if len(evs) != 1 {
		t.Fatalf("events=%d", len(evs))
	}
	e := evs[0]
	if e.App != "checkout-api" || e.Name != "POST /api/checkout" || e.Severity != "error" {
		t.Errorf("event: %+v", e)
	}
	if e.TraceID != "0af7651916cd43dd8448eb211c80319c" || e.SpanID != "0102030405060708" {
		t.Errorf("ids must be lowercase hex, got trace=%q span=%q", e.TraceID, e.SpanID)
	}
	if e.DurationMs == nil || *e.DurationMs != 250 || e.TS != 1732400000000 {
		t.Errorf("timing: %+v ts=%d", e.DurationMs, e.TS)
	}
	if e.Attrs["span.kind"] != "server" || e.Attrs["http.status_code"] != int64(503) || e.Attrs["parentSpanId"] != "0807060504030201" || e.Attrs["message"] != "HTTP 503" {
		t.Errorf("attrs: %#v", e.Attrs)
	}
}

func TestConvertProtoRejectsGarbage(t *testing.T) {
	if _, _, err := ConvertProto([]byte{0xff, 0xff, 0xff}); err == nil {
		t.Error("expected an error")
	}
}
