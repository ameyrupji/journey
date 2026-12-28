// Package model holds the wire types shared by the services (see docs/contracts.md).
package model

import (
	"encoding/json"
	"strings"
)

// JourneyEvent is a client or server event.
type JourneyEvent struct {
	EventID string `json:"eventId,omitempty"` // assigned by ingest
	TS      int64  `json:"ts"`
	Type    string `json:"type"`
	App     string `json:"app,omitempty"`
	// Environment is where the app that sent the event runs ("production", "staging" …); see NormalizeEnvironment.
	Environment string         `json:"environment,omitempty"`
	Name        string         `json:"name"`
	Severity    string         `json:"severity,omitempty"`
	TraceID     string         `json:"traceId,omitempty"`
	SpanID      string         `json:"spanId,omitempty"`
	DurationMs  *int64         `json:"durationMs,omitempty"`
	Attrs       map[string]any `json:"attrs,omitempty"`
}

// NormalizeEnvironment lower-cases an environment name and returns "" for anything that is not a short plain name
// (letters, digits, ".", "_", "-", at most 32), so free text can never reach the stored event or a query.
func NormalizeEnvironment(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	if s == "" || len(s) > 32 {
		return ""
	}
	for i, r := range s {
		ok := (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || (i > 0 && (r == '.' || r == '_' || r == '-'))
		if !ok {
			return ""
		}
	}
	return s
}

var validTypes = map[string]bool{"nav": true, "ui": true, "trace": true, "metric": true, "error": true, "log": true}
var validSeverity = map[string]bool{"info": true, "warn": true, "error": true}

// Valid reports whether the event has acceptable type and fields, and normalizes severity.
func (e *JourneyEvent) Valid() bool {
	if !validTypes[e.Type] || e.Name == "" || e.TS <= 0 {
		return false
	}
	if e.Severity == "" {
		e.Severity = "info"
	}
	return validSeverity[e.Severity]
}

// Route returns the skeleton route of an event: the page a navigation went to, or the page a metric, error, click or
// request happened on (the page analytics group by it). Only a plain path is kept for non-navigation events (starts
// with "/", no query or fragment, short), so a custom event's free text can never reach this skeleton field.
func (e *JourneyEvent) Route() string {
	r, ok := e.Attrs["route"].(string)
	if !ok {
		return ""
	}
	switch e.Type {
	case "nav":
		return r
	case "metric", "error", "ui", "trace":
		if validPageRoute(r) {
			return r
		}
	}
	return ""
}

const maxRouteLen = 200

func validPageRoute(r string) bool {
	if len(r) == 0 || len(r) > maxRouteLen || r[0] != '/' || strings.HasPrefix(r, "//") {
		return false
	}
	return !strings.ContainsAny(r, "?# \t\r\n")
}

// ReplayBody is the POST /v1/replay body.
type ReplayBody struct {
	SessionID string            `json:"sessionId"`
	Seq       uint32            `json:"seq"`
	Events    []json.RawMessage `json:"events"`
}

// EventsBody is the POST /v1/events body.
type EventsBody struct {
	SessionID string         `json:"sessionId"`
	Events    []JourneyEvent `json:"events"`
}

// Record is the Kinesis record written by ingest and read by the indexer.
type Record struct {
	V          int             `json:"v"`
	Kind       string          `json:"kind"` // replay | event
	SessionID  string          `json:"sessionId"`
	App        string          `json:"app"`
	UserHash   string          `json:"userHash"`
	Username   string          `json:"username"`
	ReceivedAt int64           `json:"receivedAt"`
	Seq        uint32          `json:"seq,omitempty"`
	Events     json.RawMessage `json:"events"` // []rrweb event or []JourneyEvent
}

// SessionSummary is returned by the query API.
type SessionSummary struct {
	SessionID  string   `json:"sessionId" bson:"_id"`
	UserHash   string   `json:"userHash" bson:"userHash"`
	StartedAt  int64    `json:"startedAt" bson:"startedAt"`
	EndedAt    int64    `json:"endedAt" bson:"endedAt"`
	Apps       []string `json:"apps" bson:"apps"`
	ErrorCount int64    `json:"errorCount" bson:"errorCount"`
	EventCount int64    `json:"eventCount" bson:"eventCount"`
	HasReplay  bool     `json:"hasReplay" bson:"hasReplay"`
}

// Step is a skeleton journey step.
type Step struct {
	TS    int64  `json:"ts" bson:"ts"`
	App   string `json:"app" bson:"app"`
	Route string `json:"route" bson:"route"`
}
