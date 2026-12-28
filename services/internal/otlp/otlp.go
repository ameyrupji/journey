// Package otlp converts OTLP/HTTP JSON trace exports into JourneyEvents.
package otlp

import (
	"encoding/json"
	"strconv"

	"journeyaws/services/internal/model"
	"journeyaws/services/internal/scrub"
)

type kv struct {
	Key   string `json:"key"`
	Value struct {
		StringValue *string  `json:"stringValue"`
		IntValue    any      `json:"intValue"` // string or number in OTLP JSON
		DoubleValue *float64 `json:"doubleValue"`
		BoolValue   *bool    `json:"boolValue"`
	} `json:"value"`
}

type export struct {
	ResourceSpans []struct {
		Resource struct {
			Attributes []kv `json:"attributes"`
		} `json:"resource"`
		ScopeSpans []struct {
			Spans []span `json:"spans"`
		} `json:"scopeSpans"`
	} `json:"resourceSpans"`
}

type span struct {
	TraceID           string `json:"traceId"`
	SpanID            string `json:"spanId"`
	ParentSpanID      string `json:"parentSpanId"`
	Name              string `json:"name"`
	Kind              int    `json:"kind"` // 1 internal, 2 server, 3 client, 4 producer, 5 consumer
	StartTimeUnixNano any    `json:"startTimeUnixNano"`
	EndTimeUnixNano   any    `json:"endTimeUnixNano"`
	Attributes        []kv   `json:"attributes"`
	Status            struct {
		Code    int    `json:"code"` // 2 = error
		Message string `json:"message"`
	} `json:"status"`
}

var spanKinds = map[int]string{1: "internal", 2: "server", 3: "client", 4: "producer", 5: "consumer"}

// deployAttrs are the OpenTelemetry resource attributes about where and what a service runs (release, container, host,
// runtime), the facts Dynatrace and Sentry show next to an error. Only these names are kept, as short strings, so a
// resource can never carry free text into the stored event. They are copied onto each request (server) span, once per
// request rather than once per child span, to keep the event volume down.
var deployAttrs = map[string]bool{
	"service.version": true, "service.namespace": true, "service.instance.id": true,
	"deployment.environment": true, "deployment.environment.name": true,
	"container.name": true, "container.id": true, "container.image.name": true, "container.image.tag": true, "container.runtime": true,
	"host.name": true, "host.arch": true, "os.type": true, "os.description": true,
	"process.runtime.name": true, "process.runtime.version": true, "process.runtime.description": true,
	"telemetry.sdk.name": true, "telemetry.sdk.version": true, "telemetry.sdk.language": true,
	"k8s.pod.name": true, "k8s.namespace.name": true, "k8s.deployment.name": true, "k8s.node.name": true, "k8s.cluster.name": true,
	"cloud.provider": true, "cloud.platform": true, "cloud.region": true, "cloud.availability_zone": true,
	"vcs.revision": true, "service.build": true,
}

const maxDeployAttr = 200

func nano(v any) int64 {
	switch t := v.(type) {
	case string:
		n, _ := strconv.ParseInt(t, 10, 64)
		return n
	case float64:
		return int64(t)
	}
	return 0
}

func val(a kv) any {
	switch {
	case a.Value.StringValue != nil:
		return *a.Value.StringValue
	case a.Value.IntValue != nil:
		return nano(a.Value.IntValue)
	case a.Value.DoubleValue != nil:
		return *a.Value.DoubleValue
	case a.Value.BoolValue != nil:
		return *a.Value.BoolValue
	}
	return nil
}

// SessionEvents groups converted events by session id.
type SessionEvents map[string][]model.JourneyEvent

// Convert parses the OTLP JSON body. Spans without a session id are counted in dropped.
func Convert(body []byte) (out SessionEvents, dropped int, err error) {
	var ex export
	if err = json.Unmarshal(body, &ex); err != nil {
		return nil, 0, err
	}
	out = SessionEvents{}
	for _, rs := range ex.ResourceSpans {
		app := ""
		deploy := map[string]any{}
		for _, a := range rs.Resource.Attributes {
			if a.Key == "service.name" {
				if s, ok := val(a).(string); ok {
					app = s
				}
			}
			if deployAttrs[a.Key] {
				if s, ok := val(a).(string); ok && s != "" {
					if len(s) > maxDeployAttr {
						s = s[:maxDeployAttr]
					}
					deploy[a.Key] = s
				}
			}
		}
		env := ""
		for _, k := range []string{"deployment.environment.name", "deployment.environment"} { // the newer name wins
			if v, ok := deploy[k].(string); ok && env == "" {
				env = model.NormalizeEnvironment(v)
			}
		}
		for _, ss := range rs.ScopeSpans {
			for _, sp := range ss.Spans {
				attrs := map[string]any{}
				session := ""
				for _, a := range sp.Attributes {
					v := val(a)
					if a.Key == "journey.session_id" || a.Key == "session.id" {
						if s, ok := v.(string); ok && (session == "" || a.Key == "journey.session_id") {
							session = s
						}
						continue
					}
					attrs[a.Key] = v
				}
				if session == "" {
					dropped++
					continue
				}
				start, end := nano(sp.StartTimeUnixNano), nano(sp.EndTimeUnixNano)
				dur := (end - start) / 1e6
				if dur < 0 {
					dur = 0
				}
				sev := "info"
				if sp.Status.Code == 2 {
					sev = "error"
					if sp.Status.Message != "" {
						attrs["message"] = sp.Status.Message
					}
				}
				if k := spanKinds[sp.Kind]; k != "" {
					attrs["span.kind"] = k
				}
				if sp.Kind == 2 { // a request span: carry where it ran
					for k, v := range deploy {
						if _, taken := attrs[k]; !taken {
							attrs[k] = v
						}
					}
				}
				if sp.ParentSpanID != "" {
					attrs["parentSpanId"] = sp.ParentSpanID
				}
				scrub.Attrs(attrs)
				ev := model.JourneyEvent{
					TS: start / 1e6, Type: "trace", App: app, Environment: env, Name: sp.Name, Severity: sev,
					TraceID: sp.TraceID, SpanID: sp.SpanID, DurationMs: &dur, Attrs: attrs,
				}
				out[session] = append(out[session], ev)
			}
		}
	}
	return out, dropped, nil
}
