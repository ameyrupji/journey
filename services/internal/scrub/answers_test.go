package scrub

import (
	"reflect"
	"strings"
	"testing"
)

func TestAnswerKeepsOnlyTheContractAndDropsBadEvents(t *testing.T) {
	cases := []struct {
		name  string
		event string
		in    map[string]any
		keep  bool
		want  map[string]any
	}{
		{"csat ok", CSATEvent, map[string]any{"score": 4.0, "subject": "checkout", "extra": "x"}, true, map[string]any{"score": 4, "subject": "checkout"}},
		{"csat lowest", CSATEvent, map[string]any{"score": 1.0}, true, map[string]any{"score": 1}},
		{"csat zero is not a score", CSATEvent, map[string]any{"score": 0.0}, false, nil},
		{"csat six is too high", CSATEvent, map[string]any{"score": 6.0}, false, nil},
		{"csat fraction", CSATEvent, map[string]any{"score": 3.5}, false, nil},
		{"csat text score", CSATEvent, map[string]any{"score": "5"}, false, nil},
		{"csat bad subject loses only the subject", CSATEvent, map[string]any{"score": 5.0, "subject": "Has Spaces"}, true, map[string]any{"score": 5}},
		{"ces ok", CESEvent, map[string]any{"score": 7.0, "task": "find-product", "comment": " easy, call 555 123 4567 "}, true, map[string]any{"score": 7, "task": "find-product", "comment": "easy, call [number]"}},
		{"ces eight is too high", CESEvent, map[string]any{"score": 8.0}, false, nil},
		{"ces bad task loses only the task", CESEvent, map[string]any{"score": 2.0, "task": 5.0}, true, map[string]any{"score": 2}},
		{"task ok", TaskEvent, map[string]any{"task": "checkout", "outcome": "completed", "durationMs": 61000.0, "comment": "a@b.co"}, true, map[string]any{"task": "checkout", "outcome": "completed", "durationMs": 61000, "comment": "[email]"}},
		{"task partial without time", TaskEvent, map[string]any{"task": "checkout", "outcome": "partial", "score": 3.0}, true, map[string]any{"task": "checkout", "outcome": "partial"}},
		{"task needs a task", TaskEvent, map[string]any{"outcome": "completed"}, false, nil},
		{"task needs a valid id", TaskEvent, map[string]any{"task": "Check Out", "outcome": "completed"}, false, nil},
		{"task needs an outcome", TaskEvent, map[string]any{"task": "checkout"}, false, nil},
		{"task outcome from a list", TaskEvent, map[string]any{"task": "checkout", "outcome": "abandoned"}, false, nil},
		{"task negative duration is dropped", TaskEvent, map[string]any{"task": "checkout", "outcome": "failed", "durationMs": -5.0}, true, map[string]any{"task": "checkout", "outcome": "failed"}},
		{"task duration over an hour is dropped", TaskEvent, map[string]any{"task": "checkout", "outcome": "failed", "durationMs": 3_600_001.0}, true, map[string]any{"task": "checkout", "outcome": "failed"}},
		{"task duration of exactly an hour is kept", TaskEvent, map[string]any{"task": "checkout", "outcome": "completed", "durationMs": 3_600_000.0}, true, map[string]any{"task": "checkout", "outcome": "completed", "durationMs": 3_600_000}},
		{"nps is still checked", FeedbackEvent, map[string]any{"score": 11.0}, false, nil},
		{"nps zero is a score", FeedbackEvent, map[string]any{"score": 0.0}, true, map[string]any{"score": 0}},
		{"other events pass", "click", map[string]any{"a": 1}, true, map[string]any{"a": 1}},
	}
	for _, c := range cases {
		got := Answer(c.event, c.in)
		if got != c.keep {
			t.Errorf("%s: kept %v, want %v", c.name, got, c.keep)
			continue
		}
		if c.keep && !reflect.DeepEqual(c.in, c.want) {
			t.Errorf("%s: attrs %v, want %v", c.name, c.in, c.want)
		}
	}
}

func TestAnswerCutsALongCommentOfAnySurvey(t *testing.T) {
	a := map[string]any{"task": "checkout", "outcome": "failed", "comment": strings.Repeat("é", MaxComment+50)}
	if !Answer(TaskEvent, a) || len([]rune(a["comment"].(string))) != MaxComment {
		t.Fatalf("%d", len([]rune(a["comment"].(string))))
	}
	b := map[string]any{"score": 3.0, "comment": "   "}
	if !Answer(CSATEvent, b) || b["comment"] != nil {
		t.Fatalf("%v", b)
	}
}

func TestIsAnswer(t *testing.T) {
	for _, n := range []string{FeedbackEvent, CSATEvent, CESEvent, TaskEvent} {
		if !IsAnswer(n) {
			t.Errorf("%s", n)
		}
	}
	if IsAnswer("feedback.other") || IsAnswer("click") {
		t.Error("only the four survey events")
	}
}
