package otlp

import (
	"encoding/hex"
	"encoding/json"
	"strconv"

	coltrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	"google.golang.org/protobuf/proto"
)

// ConvertProto parses an OTLP/HTTP protobuf export (Content-Type application/x-protobuf), which is what OpenTelemetry
// SDKs, the Java agent and collectors send by default. It is rewritten into the OTLP JSON shape and handed to Convert,
// so both encodings follow exactly the same rules.
func ConvertProto(body []byte) (SessionEvents, int, error) {
	var req coltrace.ExportTraceServiceRequest
	if err := proto.Unmarshal(body, &req); err != nil {
		return nil, 0, err
	}
	var resources []map[string]any
	for _, rs := range req.GetResourceSpans() {
		var spans []map[string]any
		for _, ss := range rs.GetScopeSpans() {
			for _, sp := range ss.GetSpans() {
				m := map[string]any{
					"traceId":           hex.EncodeToString(sp.GetTraceId()),
					"spanId":            hex.EncodeToString(sp.GetSpanId()),
					"name":              sp.GetName(),
					"kind":              int(sp.GetKind()),
					"startTimeUnixNano": strconv.FormatUint(sp.GetStartTimeUnixNano(), 10),
					"endTimeUnixNano":   strconv.FormatUint(sp.GetEndTimeUnixNano(), 10),
					"attributes":        attrs(sp.GetAttributes()),
					"status":            map[string]any{"code": int(sp.GetStatus().GetCode()), "message": sp.GetStatus().GetMessage()},
				}
				if len(sp.GetParentSpanId()) > 0 {
					m["parentSpanId"] = hex.EncodeToString(sp.GetParentSpanId())
				}
				spans = append(spans, m)
			}
		}
		resources = append(resources, map[string]any{
			"resource":   map[string]any{"attributes": attrs(rs.GetResource().GetAttributes())},
			"scopeSpans": []map[string]any{{"spans": spans}},
		})
	}
	b, err := json.Marshal(map[string]any{"resourceSpans": resources})
	if err != nil {
		return nil, 0, err
	}
	return Convert(b)
}

func attrs(in []*commonpb.KeyValue) []map[string]any {
	out := make([]map[string]any, 0, len(in))
	for _, a := range in {
		v := map[string]any{}
		switch x := a.GetValue().GetValue().(type) {
		case *commonpb.AnyValue_StringValue:
			v["stringValue"] = x.StringValue
		case *commonpb.AnyValue_IntValue:
			v["intValue"] = strconv.FormatInt(x.IntValue, 10)
		case *commonpb.AnyValue_DoubleValue:
			v["doubleValue"] = x.DoubleValue
		case *commonpb.AnyValue_BoolValue:
			v["boolValue"] = x.BoolValue
		default:
			continue // arrays and maps are not used by Journey
		}
		out = append(out, map[string]any{"key": a.GetKey(), "value": v})
	}
	return out
}
