package main

import (
	"context"
	"net/http"
	"strconv"
	"time"
)

// More questions beside NPS (see docs/contracts.md, "CSAT, CES and task completion"): customer satisfaction (`feedback.csat`, score 1 to 5), customer
// effort (`feedback.ces`, 1 to 7) and task completion (`feedback.task`, task + outcome completed|partial|failed + optional durationMs). Ingest keeps
// only those attributes (scrub.Answer). Like the NPS score they are numbers with no person in them, so every signed-in user sees them; the comments
// are kept but not returned here.

const (
	evCSAT = "feedback.csat"
	evCES  = "feedback.ces"
	evTask = "feedback.task"
)

const (
	csatSatisfiedMin = 4 // 4 and 5 are satisfied
	cesEasyMin       = 5 // 5 to 7 is easy
	maxByTask        = 20
)

type csatPoint struct {
	At        int64   `json:"at"`
	Responses uint64  `json:"responses"`
	Satisfied uint64  `json:"satisfied"`
	Average   float64 `json:"average"`
}

type csatBlock struct {
	Responses uint64      `json:"responses"`
	Average   float64     `json:"average"`
	Satisfied uint64      `json:"satisfied"`
	CSAT      float64     `json:"csat"`   // % of the answers that are 4 or 5
	Scores    [5]uint64   `json:"scores"` // Scores[i] is how many gave i+1
	Series    []csatPoint `json:"series"`
}

type cesPoint struct {
	At        int64   `json:"at"`
	Responses uint64  `json:"responses"`
	Easy      uint64  `json:"easy"`
	Average   float64 `json:"average"`
}

type cesBlock struct {
	Responses uint64     `json:"responses"`
	Average   float64    `json:"average"`
	Easy      uint64     `json:"easy"`
	EasyRate  float64    `json:"easyRate"` // % of the answers that are 5 to 7
	Scores    [7]uint64  `json:"scores"`   // Scores[i] is how many gave i+1
	Series    []cesPoint `json:"series"`
}

type taskPoint struct {
	At        int64  `json:"at"`
	Responses uint64 `json:"responses"`
	Completed uint64 `json:"completed"`
}

type taskStats struct {
	Responses      uint64  `json:"responses"`
	Completed      uint64  `json:"completed"`
	Partial        uint64  `json:"partial"`
	Failed         uint64  `json:"failed"`
	CompletionRate float64 `json:"completionRate"` // completed / all, in percent
	AvgMs          float64 `json:"avgMs"`          // the mean duration of completed tasks that have one (0 if none)
}

type taskByTask struct {
	Task string `json:"task"`
	taskStats
}

type taskBlock struct {
	taskStats
	Series []taskPoint  `json:"series"`
	ByTask []taskByTask `json:"byTask"`
}

type surveyData struct {
	csat  csatBlock
	ces   cesBlock
	tasks taskBlock
}

// surveySource is where the numbers come from (ClickHouse; a fake in the tests).
type surveySource interface {
	load(ctx context.Context, fromMs, toMs int64, u feedbackUnit, app string) (surveyData, error)
}

// pct is part as a percentage of whole, to one decimal; with no whole there is no rate.
func pct(part, whole uint64) float64 {
	if whole == 0 {
		return 0
	}
	return round1(float64(part) * 100 / float64(whole))
}

// bucketStarts is the start of every day or month of the period, as feedbackUnit counts them (the same points as GET /v1/feedback).
func bucketStarts(fromMs, toMs int64, u feedbackUnit) []int64 {
	out := []int64{}
	for t, end := u.startOf(time.UnixMilli(fromMs)), time.UnixMilli(toMs).UTC(); t.Before(end); t = u.next(t) {
		out = append(out, t.UnixMilli())
	}
	return out
}

func fillCSAT(fromMs, toMs int64, u feedbackUnit, got map[int64]csatPoint) []csatPoint {
	out := []csatPoint{}
	for _, at := range bucketStarts(fromMs, toMs, u) {
		p := got[at]
		p.At = at
		out = append(out, p)
	}
	return out
}

func fillCES(fromMs, toMs int64, u feedbackUnit, got map[int64]cesPoint) []cesPoint {
	out := []cesPoint{}
	for _, at := range bucketStarts(fromMs, toMs, u) {
		p := got[at]
		p.At = at
		out = append(out, p)
	}
	return out
}

func fillTasks(fromMs, toMs int64, u feedbackUnit, got map[int64]taskPoint) []taskPoint {
	out := []taskPoint{}
	for _, at := range bucketStarts(fromMs, toMs, u) {
		p := got[at]
		p.At = at
		out = append(out, p)
	}
	return out
}

func newTaskStats(responses, completed, partial, failed uint64, avgMs float64) taskStats {
	return taskStats{Responses: responses, Completed: completed, Partial: partial, Failed: failed, CompletionRate: pct(completed, responses), AvgMs: finiteRound(avgMs)}
}

// ---- ClickHouse

func surveyWhere(event string) string {
	return `e.type = 'ui' AND e.name = '` + event + `' AND e.ts >= fromUnixTimestamp64Milli(?) AND e.ts < fromUnixTimestamp64Milli(?) AND (? = '' OR e.app = ?) AND JSONHas(e.attrs, 'score')`
}

const surveyScore = `JSONExtractInt(e.attrs, 'score')`

// a CSAT or CES answer counts only with a score in the range of its scale (ingest already guarantees it; this keeps a hand-made event out)
func scoreWhere(event string, hi int) string {
	return surveyWhere(event) + ` AND ` + surveyScore + ` BETWEEN 1 AND ` + strconv.Itoa(hi)
}

const taskWhere = `e.type = 'ui' AND e.name = '` + evTask + `' AND e.ts >= fromUnixTimestamp64Milli(?) AND e.ts < fromUnixTimestamp64Milli(?) AND (? = '' OR e.app = ?) AND JSONExtractString(e.attrs, 'outcome') IN ('completed', 'partial', 'failed')`
const taskOutcome = `JSONExtractString(e.attrs, 'outcome')`
const taskSelect = `count(), countIf(` + taskOutcome + ` = 'completed'), countIf(` + taskOutcome + ` = 'partial'), countIf(` + taskOutcome + ` = 'failed'), toFloat64(avgIf(JSONExtractInt(e.attrs, 'durationMs'), ` + taskOutcome + ` = 'completed' AND JSONHas(e.attrs, 'durationMs')))`

type chSurveys struct{ s *Server }

type rowScanner interface {
	Scan(...any) error
}

func scanTask(sc rowScanner, lead ...any) (taskStats, error) {
	var n, c, p, f uint64
	var avg float64
	if err := sc.Scan(append(lead, &n, &c, &p, &f, &avg)...); err != nil {
		return taskStats{}, err
	}
	return newTaskStats(n, c, p, f, avg), nil
}

func (c chSurveys) load(ctx context.Context, fromMs, toMs int64, u feedbackUnit, app string) (surveyData, error) {
	var d surveyData
	var err error
	if d.csat, err = c.csat(ctx, fromMs, toMs, u, app); err != nil {
		return d, err
	}
	if d.ces, err = c.ces(ctx, fromMs, toMs, u, app); err != nil {
		return d, err
	}
	d.tasks, err = c.tasks(ctx, fromMs, toMs, u, app)
	return d, err
}

func (c chSurveys) csat(ctx context.Context, fromMs, toMs int64, u feedbackUnit, app string) (csatBlock, error) {
	var b csatBlock
	where := scoreWhere(evCSAT, 5)
	var avg float64
	if err := c.s.ch.QueryRow(ctx, `SELECT count(), countIf(`+surveyScore+` >= 4), toFloat64(avg(`+surveyScore+`)) FROM events AS e WHERE `+where, fromMs, toMs, app, app).Scan(&b.Responses, &b.Satisfied, &avg); err != nil {
		return b, err
	}
	b.Average, b.CSAT = round1(avg), pct(b.Satisfied, b.Responses)
	rows, err := c.s.ch.Query(ctx, `SELECT `+surveyScore+` AS s, count() FROM events AS e WHERE `+where+` GROUP BY s`, fromMs, toMs, app, app)
	if err != nil {
		return b, err
	}
	for rows.Next() {
		var s int64
		var n uint64
		if err := rows.Scan(&s, &n); err != nil {
			rows.Close()
			return b, err
		}
		if s >= 1 && s <= 5 {
			b.Scores[s-1] = n
		}
	}
	rows.Close()
	rows, err = c.s.ch.Query(ctx, `SELECT `+fbBucketSQL(u)+` AS at, count(), countIf(`+surveyScore+` >= 4), toFloat64(avg(`+surveyScore+`)) FROM events AS e WHERE `+where+` GROUP BY at ORDER BY at`, fromMs, toMs, app, app)
	if err != nil {
		return b, err
	}
	got := map[int64]csatPoint{}
	for rows.Next() {
		var p csatPoint
		var a float64
		if err := rows.Scan(&p.At, &p.Responses, &p.Satisfied, &a); err != nil {
			rows.Close()
			return b, err
		}
		p.Average = round1(a)
		got[p.At] = p
	}
	err = rows.Err()
	rows.Close()
	b.Series = fillCSAT(fromMs, toMs, u, got)
	return b, err
}

func (c chSurveys) ces(ctx context.Context, fromMs, toMs int64, u feedbackUnit, app string) (cesBlock, error) {
	var b cesBlock
	where := scoreWhere(evCES, 7)
	var avg float64
	if err := c.s.ch.QueryRow(ctx, `SELECT count(), countIf(`+surveyScore+` >= 5), toFloat64(avg(`+surveyScore+`)) FROM events AS e WHERE `+where, fromMs, toMs, app, app).Scan(&b.Responses, &b.Easy, &avg); err != nil {
		return b, err
	}
	b.Average, b.EasyRate = round1(avg), pct(b.Easy, b.Responses)
	rows, err := c.s.ch.Query(ctx, `SELECT `+surveyScore+` AS s, count() FROM events AS e WHERE `+where+` GROUP BY s`, fromMs, toMs, app, app)
	if err != nil {
		return b, err
	}
	for rows.Next() {
		var s int64
		var n uint64
		if err := rows.Scan(&s, &n); err != nil {
			rows.Close()
			return b, err
		}
		if s >= 1 && s <= 7 {
			b.Scores[s-1] = n
		}
	}
	rows.Close()
	rows, err = c.s.ch.Query(ctx, `SELECT `+fbBucketSQL(u)+` AS at, count(), countIf(`+surveyScore+` >= 5), toFloat64(avg(`+surveyScore+`)) FROM events AS e WHERE `+where+` GROUP BY at ORDER BY at`, fromMs, toMs, app, app)
	if err != nil {
		return b, err
	}
	got := map[int64]cesPoint{}
	for rows.Next() {
		var p cesPoint
		var a float64
		if err := rows.Scan(&p.At, &p.Responses, &p.Easy, &a); err != nil {
			rows.Close()
			return b, err
		}
		p.Average = round1(a)
		got[p.At] = p
	}
	err = rows.Err()
	rows.Close()
	b.Series = fillCES(fromMs, toMs, u, got)
	return b, err
}

func (c chSurveys) tasks(ctx context.Context, fromMs, toMs int64, u feedbackUnit, app string) (taskBlock, error) {
	var b taskBlock
	var err error
	if b.taskStats, err = scanTask(c.s.ch.QueryRow(ctx, `SELECT `+taskSelect+` FROM events AS e WHERE `+taskWhere, fromMs, toMs, app, app)); err != nil {
		return b, err
	}
	rows, err := c.s.ch.Query(ctx, `SELECT `+fbBucketSQL(u)+` AS at, count(), countIf(`+taskOutcome+` = 'completed') FROM events AS e WHERE `+taskWhere+` GROUP BY at ORDER BY at`, fromMs, toMs, app, app)
	if err != nil {
		return b, err
	}
	got := map[int64]taskPoint{}
	for rows.Next() {
		var p taskPoint
		if err := rows.Scan(&p.At, &p.Responses, &p.Completed); err != nil {
			rows.Close()
			return b, err
		}
		got[p.At] = p
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return b, err
	}
	b.Series = fillTasks(fromMs, toMs, u, got)
	rows, err = c.s.ch.Query(ctx, `SELECT JSONExtractString(e.attrs, 'task') AS task, `+taskSelect+` FROM events AS e WHERE `+taskWhere+` AND task != '' GROUP BY task ORDER BY count() DESC, task LIMIT `+strconv.Itoa(maxByTask), fromMs, toMs, app, app)
	if err != nil {
		return b, err
	}
	defer rows.Close()
	b.ByTask = []taskByTask{}
	for rows.Next() {
		var t taskByTask
		if t.taskStats, err = scanTask(rows, &t.Task); err != nil {
			return b, err
		}
		b.ByTask = append(b.ByTask, t)
	}
	return b, rows.Err()
}

// GET /v1/feedback/surveys?from=&to=&bucket=day|month&app=: CSAT, CES and task completion over the period, with the same checks and the same days or
// months as GET /v1/feedback.
func (s *Server) feedbackSurveys(w http.ResponseWriter, r *http.Request, _ principal) {
	from, to, app, u, ok := feedbackPeriod(w, r)
	if !ok {
		return
	}
	d, err := s.surveys.load(r.Context(), from, to, u, app)
	if err != nil {
		s.log.Error("feedback surveys", "err", err)
		writeErr(w, 500, "query failed")
		return
	}
	// a source that has nothing returns empty lists, never null
	if d.csat.Series == nil {
		d.csat.Series = []csatPoint{}
	}
	if d.ces.Series == nil {
		d.ces.Series = []cesPoint{}
	}
	if d.tasks.Series == nil {
		d.tasks.Series = []taskPoint{}
	}
	if d.tasks.ByTask == nil {
		d.tasks.ByTask = []taskByTask{}
	}
	if len(d.tasks.ByTask) > maxByTask {
		d.tasks.ByTask = d.tasks.ByTask[:maxByTask]
	}
	writeJSON(w, 200, map[string]any{"from": from, "to": to, "bucket": u.name, "csat": d.csat, "ces": d.ces, "tasks": d.tasks})
}
