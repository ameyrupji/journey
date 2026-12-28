package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"strconv"
	"strings"
	"testing"
	"time"

	"journeyaws/services/internal/auth"
)

type fakeSurveys struct {
	data      surveyData
	err       error
	app, unit string
	from, to  int64
	asked     bool
}

func (f *fakeSurveys) load(_ context.Context, from, to int64, u feedbackUnit, app string) (surveyData, error) {
	f.asked, f.from, f.to, f.unit, f.app = true, from, to, u.name, app
	return f.data, f.err
}

func survRoutes(f *fakeSurveys) func(path, tok string) (int, map[string]any) {
	v, _ := auth.New("secret", "", "", "")
	s := &Server{verifier: v, log: slog.New(slog.NewTextHandler(io.Discard, nil)), surveys: f}
	routes := s.Routes()
	return func(path, tok string) (int, map[string]any) {
		w := call(routes, "GET", path, tok, "")
		var m map[string]any
		_ = json.Unmarshal(w.Body.Bytes(), &m)
		return w.Code, m
	}
}

func TestSurveyRatesAreSharesToOneDecimal(t *testing.T) {
	for _, c := range []struct {
		part, whole uint64
		want        float64
	}{{3, 4, 75}, {1, 3, 33.3}, {2, 3, 66.7}, {0, 5, 0}, {5, 5, 100}, {0, 0, 0}, {7, 0, 0}} {
		if got := pct(c.part, c.whole); got != c.want {
			t.Errorf("pct(%d, %d) = %v, want %v", c.part, c.whole, got, c.want)
		}
	}
}

func TestTaskStatsAreTheCompletionRateAndTheMeanTimeInWholeMilliseconds(t *testing.T) {
	s := newTaskStats(10, 6, 3, 1, 61234.56)
	if s.CompletionRate != 60 || s.AvgMs != 61235 || s.Partial != 3 || s.Failed != 1 {
		t.Errorf("%+v", s)
	}
	if e := newTaskStats(0, 0, 0, 0, 0); e.CompletionRate != 0 || e.AvgMs != 0 {
		t.Errorf("nobody answered: %+v", e)
	}
	// ClickHouse answers NaN for the mean of nothing: it is 0, not an error in the JSON
	if n := newTaskStats(4, 0, 2, 2, nanValue()); n.AvgMs != 0 {
		t.Errorf("a mean of nothing is 0: %+v", n)
	}
}

func nanValue() float64 {
	var z float64
	return z / z
}

func TestSurveySeriesHaveOnePointForEveryDayAndMonthOfThePeriod(t *testing.T) {
	day := int64(24 * time.Hour / time.Millisecond)
	from := time.Date(2026, 11, 28, 15, 0, 0, 0, time.UTC).UnixMilli()
	to := time.Date(2026, 12, 2, 9, 0, 0, 0, time.UTC).UnixMilli()
	d0 := time.Date(2026, 11, 28, 0, 0, 0, 0, time.UTC).UnixMilli()
	cs := fillCSAT(from, to, fbDay, map[int64]csatPoint{d0 + day: {At: d0 + day, Responses: 4, Satisfied: 3, Average: 4.2}})
	if len(cs) != 5 || cs[0].At != d0 || cs[1].Responses != 4 || cs[1].Satisfied != 3 || cs[2].Responses != 0 || cs[4].At != d0+4*day {
		t.Errorf("csat %+v", cs)
	}
	ce := fillCES(from, to, fbDay, map[int64]cesPoint{d0: {At: d0, Responses: 2, Easy: 1, Average: 5.5}})
	if len(ce) != 5 || ce[0].Easy != 1 || ce[0].Average != 5.5 || ce[3].Responses != 0 {
		t.Errorf("ces %+v", ce)
	}
	tk := fillTasks(from, to, fbDay, map[int64]taskPoint{d0 + 2*day: {At: d0 + 2*day, Responses: 9, Completed: 7}})
	if len(tk) != 5 || tk[2].Completed != 7 || tk[0].Responses != 0 {
		t.Errorf("tasks %+v", tk)
	}
	// months: November and December of 2026
	months := fillTasks(from, to, fbMonth, nil)
	if len(months) != 2 || months[0].At != time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC).UnixMilli() || months[1].At != time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC).UnixMilli() {
		t.Errorf("months %+v", months)
	}
}

func TestSurveysNeedASignedInUserAndAValidPeriod(t *testing.T) {
	f := &fakeSurveys{}
	get := survRoutes(f)
	day := int64(24 * time.Hour / time.Millisecond)
	for _, c := range []struct {
		path, tok string
		want      int
	}{
		{"/v1/feedback/surveys?from=1000&to=2000", "", 401},
		{"/v1/feedback/surveys", token(false), 400},
		{"/v1/feedback/surveys?from=2000&to=1000", token(false), 400},
		{"/v1/feedback/surveys?from=0&to=1000", token(false), 400},
		{"/v1/feedback/surveys?from=x&to=1000", token(false), 400},
		{"/v1/feedback/surveys?from=1000&to=2000&bucket=week", token(false), 400},
		{"/v1/feedback/surveys?from=1000&to=" + strconv.FormatInt(1000+93*day, 10), token(false), 400}, // a daily period is at most 92 days
		{"/v1/feedback/surveys?from=1000&to=" + strconv.FormatInt(1000+92*day, 10), token(false), 200},
		{"/v1/feedback/surveys?from=1000&to=" + strconv.FormatInt(1000+800*day, 10) + "&bucket=month", token(false), 400}, // a monthly one is at most 25 months
		{"/v1/feedback/surveys?from=1000&to=" + strconv.FormatInt(1000+700*day, 10) + "&bucket=month", token(false), 200},
		{"/v1/feedback/surveys?from=1000&to=2000&app=" + strings.Repeat("a", 65), token(false), 400},
	} {
		if code, _ := get(c.path, c.tok); code != c.want {
			t.Errorf("%s: %d, want %d", c.path, code, c.want)
		}
	}
	if f.asked && f.app != "" {
		t.Errorf("an invalid app must not reach the source: %q", f.app)
	}
}

func TestSurveysAreOpenToEveryoneAndPassTheAppAndBucketOn(t *testing.T) {
	f := &fakeSurveys{}
	get := survRoutes(f)
	code, _ := get("/v1/feedback/surveys?from=1000&to=2000&bucket=month&app=checkout", tokenFor()) // someone with no detail access at all
	if code != 200 || f.app != "checkout" || f.unit != "month" || f.from != 1000 || f.to != 2000 {
		t.Fatalf("%d %+v", code, f)
	}
}

func TestSurveysAnswerWithTheContractShapeAndEmptyListsNotNull(t *testing.T) {
	f := &fakeSurveys{data: surveyData{
		csat:  csatBlock{Responses: 10, Average: 4.1, Satisfied: 8, CSAT: pct(8, 10), Scores: [5]uint64{0, 1, 1, 4, 4}},
		ces:   cesBlock{Responses: 4, Average: 5.5, Easy: 3, EasyRate: pct(3, 4), Scores: [7]uint64{0, 0, 1, 0, 1, 1, 1}},
		tasks: taskBlock{taskStats: newTaskStats(8, 5, 2, 1, 42000)},
	}}
	get := survRoutes(f)
	code, m := get("/v1/feedback/surveys?from=1000&to=2000", token(false))
	if code != 200 {
		t.Fatal(code)
	}
	csat := m["csat"].(map[string]any)
	if csat["responses"] != 10.0 || csat["average"] != 4.1 || csat["satisfied"] != 8.0 || csat["csat"] != 80.0 || len(csat["scores"].([]any)) != 5 {
		t.Errorf("csat %v", csat)
	}
	if series, ok := csat["series"].([]any); !ok || len(series) != 0 {
		t.Errorf("a source with no series answers [], not null: %v", csat["series"])
	}
	ces := m["ces"].(map[string]any)
	if ces["easy"] != 3.0 || ces["easyRate"] != 75.0 || len(ces["scores"].([]any)) != 7 {
		t.Errorf("ces %v", ces)
	}
	tasks := m["tasks"].(map[string]any)
	if tasks["responses"] != 8.0 || tasks["completed"] != 5.0 || tasks["partial"] != 2.0 || tasks["failed"] != 1.0 || tasks["completionRate"] != 62.5 || tasks["avgMs"] != 42000.0 {
		t.Errorf("tasks %v", tasks)
	}
	if by, ok := tasks["byTask"].([]any); !ok || len(by) != 0 {
		t.Errorf("byTask is [] when there is none: %v", tasks["byTask"])
	}
	if s, ok := tasks["series"].([]any); !ok || len(s) != 0 {
		t.Errorf("series is [] when there is none: %v", tasks["series"])
	}
}

func TestByTaskKeepsTheOrderOfTheSourceAndAtMostTwentyTasks(t *testing.T) {
	var by []taskByTask
	for i := 0; i < 25; i++ {
		by = append(by, taskByTask{Task: "task-" + strconv.Itoa(i), taskStats: newTaskStats(uint64(100-i), uint64(50-i), 0, 0, 0)})
	}
	f := &fakeSurveys{data: surveyData{tasks: taskBlock{ByTask: by}}}
	_, m := survRoutes(f)("/v1/feedback/surveys?from=1000&to=2000", token(false))
	got := m["tasks"].(map[string]any)["byTask"].([]any)
	if len(got) != maxByTask {
		t.Fatalf("%d tasks", len(got))
	}
	first := got[0].(map[string]any)
	last := got[len(got)-1].(map[string]any)
	if first["task"] != "task-0" || first["responses"] != 100.0 || first["completionRate"] != 50.0 || last["task"] != "task-19" {
		t.Errorf("%v ... %v", first, last)
	}
}

func TestSurveysFailWithAnErrorNotATrace(t *testing.T) {
	code, m := survRoutes(&fakeSurveys{err: errors.New("clickhouse down: secret detail")})("/v1/feedback/surveys?from=1000&to=2000", token(false))
	if code != 500 || m["error"] != "query failed" {
		t.Errorf("%d %v", code, m)
	}
}
