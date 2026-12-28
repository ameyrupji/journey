package main

import (
	"context"
	"fmt"
	"sort"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
)

// The ClickHouse side of the Issues page: which events are errors, and the text that groups them into one issue.
//
// The text is made so that the same mistake groups together whatever it was about: long numbers (ids, timestamps) and uuids in a
// message become <n> and <id>, and the ids in a path become :id. Short numbers stay, so "HTTP 503" and "HTTP 500" are different JavaScript issues.
// A failed API call is grouped by call and kind of failure (5xx, 4xx, no response), not by the exact status: a 500 and a 503 from the same call are one problem.

// normMessage turns the message in an event's attributes (a JavaScript error, or the status message of a failed backend span) into its grouping text.
const normMessage = `substring(replaceRegexpAll(replaceRegexpAll(JSONExtractString(attrs, 'message'),
  '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}', '<id>'), '[0-9]{4,}', '<n>'), 1, 200)`

const normPath = `replaceRegexpAll(replaceRegexpAll(splitByChar('?', JSONExtractString(attrs, 'path'))[1],
  '/[0-9a-fA-F]{8}-[0-9a-fA-F-]{27}', '/:id'), '/[0-9]+(/|$)', '/:id\\1')`

// issueEvents is every error event with its source and grouping text, from a time up to a time. %s is an extra condition (an app list), or empty.
const issueEvents = `SELECT app, session_id, event_id, ts, JSONExtractString(attrs, 'route') AS a_route,
  multiIf(type = 'error' AND name = 'js.error', '` + srcJS + `',
          name = '` + evAPICall + `' AND severity = 'error', '` + srcAPI + `',
          type = 'trace' AND severity = 'error' AND match(name, '` + serverSpanRe + `'), '` + srcBackend + `', '') AS a_source,
  multiIf(a_source = '` + srcJS + `', if(` + normMessage + ` = '', 'Unknown error', ` + normMessage + `),
          a_source = '` + srcAPI + `', concat(JSONExtractString(attrs, 'method'), ' ', ` + normPath + `, ' failed with ', multiIf(JSONExtractInt(attrs, 'status') >= 500, 'a server error (5xx)', JSONExtractInt(attrs, 'status') >= 400, 'a client error (4xx)', 'no response')),
          a_source = '` + srcBackend + `', concat(name, ' failed: ', if(` + normMessage + ` != '', ` + normMessage + `, toString(JSONExtractInt(attrs, 'http.status_code')))),
          '') AS a_key
FROM events WHERE ts >= fromUnixTimestamp64Milli(%d) AND ts < fromUnixTimestamp64Milli(%d) AND (type = 'error' OR type = 'trace')%s`

func issueEventsSQL(fromMs, toMs int64, appFilter bool) string {
	extra := ""
	if appFilter {
		extra = " AND app IN @apps"
	}
	return fmt.Sprintf(issueEvents, fromMs, toMs, extra)
}

type chIssues struct{ s *Server }

const lookbackMs = int64(issueLookback / time.Millisecond)

func (c chIssues) groups(ctx context.Context, fromMs, toMs int64, apps []string) ([]issueGroup, error) {
	inRange := fmt.Sprintf("ts >= fromUnixTimestamp64Milli(%d) AND ts < fromUnixTimestamp64Milli(%d)", fromMs, toMs)
	sql := `SELECT app, a_source, a_key, toInt64(min(toUnixTimestamp64Milli(ts))), toInt64(max(toUnixTimestamp64Milli(ts))),
  countIf(` + inRange + `), uniqExactIf(session_id, ` + inRange + `)
FROM (` + issueEventsSQL(toMs-lookbackMs, toMs, apps != nil) + `) WHERE a_source != '' AND a_key != ''
GROUP BY app, a_source, a_key HAVING countIf(` + inRange + `) > 0 ORDER BY countIf(` + inRange + `) DESC LIMIT ` + fmt.Sprint(2*maxIssueRows)
	var args []any
	if apps != nil {
		args = append(args, clickhouse.Named("apps", apps))
	}
	rows, err := c.s.ch.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []issueGroup
	for rows.Next() {
		var g issueGroup
		if err := rows.Scan(&g.App, &g.Source, &g.Key, &g.FirstSeen, &g.LastSeen, &g.Occurrences, &g.Sessions); err != nil {
			return nil, err
		}
		out = append(out, g)
	}
	return out, rows.Err()
}

// matching is the events of one issue.
func matching(toMs int64) string {
	return `SELECT * FROM (` + issueEventsSQL(toMs-lookbackMs, toMs, false) + `) WHERE a_source = @source AND a_key = @key AND app = @app`
}

func (c chIssues) occurrences(ctx context.Context, d issueDoc, fromMs, toMs int64, u bucketUnit) (issueDetail, error) {
	args := []any{clickhouse.Named("source", d.Source), clickhouse.Named("key", d.Key), clickhouse.Named("app", d.App)}
	inRange := fmt.Sprintf("ts >= fromUnixTimestamp64Milli(%d) AND ts < fromUnixTimestamp64Milli(%d)", fromMs, toMs)
	m := matching(toMs)
	var det issueDetail

	if err := c.s.ch.QueryRow(ctx, `SELECT toInt64(min(toUnixTimestamp64Milli(ts))), toInt64(max(toUnixTimestamp64Milli(ts))), countIf(`+inRange+`), uniqExactIf(session_id, `+inRange+`) FROM (`+m+`)`, args...).
		Scan(&det.FirstSeen, &det.LastSeen, &det.Occurrences, &det.Sessions); err != nil {
		return det, err
	}

	interval := "INTERVAL 1 HOUR"
	if u.name == "day" {
		interval = "INTERVAL 1 DAY"
	}
	rows, err := c.s.ch.Query(ctx, `SELECT toInt64(toUnixTimestamp(toStartOfInterval(ts, `+interval+`, 'UTC'))) * 1000 AS b, count() FROM (`+m+`) WHERE `+inRange+` GROUP BY b`, args...)
	if err != nil {
		return det, err
	}
	got := map[int64]uint64{}
	for rows.Next() {
		var at int64
		var n uint64
		if err := rows.Scan(&at, &n); err != nil {
			rows.Close()
			return det, err
		}
		got[at] = n
	}
	if err := rows.Err(); err != nil {
		return det, err
	}
	rows.Close()
	det.Buckets = fillBuckets(fromMs, toMs, u, nil)
	for i := range det.Buckets {
		det.Buckets[i].Sessions = got[det.Buckets[i].At]
	}

	// which releases it happened in, with each release's own first date so they read oldest to newest
	rows, err = c.s.ch.Query(ctx, `SELECT r.rel, count(), uniqExact(m.session_id) FROM (`+m+`) AS m
INNER JOIN (SELECT session_id, anyLast(JSONExtractString(attrs, 'release')) AS rel FROM events
  WHERE name = 'session.start' AND ts >= fromUnixTimestamp64Milli(`+fmt.Sprint(fromMs-172800000)+`) AND ts < fromUnixTimestamp64Milli(`+fmt.Sprint(toMs)+`)
  GROUP BY session_id HAVING rel != '') AS r ON m.session_id = r.session_id
WHERE `+inRange+` GROUP BY r.rel`, args...)
	if err != nil {
		return det, err
	}
	for rows.Next() {
		var rel issueRelease
		if err := rows.Scan(&rel.Release, &rel.Occurrences, &rel.Sessions); err != nil {
			rows.Close()
			return det, err
		}
		det.Releases = append(det.Releases, rel)
	}
	if err := rows.Err(); err != nil {
		return det, err
	}
	rows.Close()
	// a release belongs to a session, not to an app (the session.start event sits on the first app of the session), so deploys are looked up across all apps
	first := deployTimes(ctx, c, toMs, "")
	det.Releases = orderByDeploy(det.Releases, first)
	det.Deploys = deploysIn(first, fromMs, toMs)
	if det.Releases == nil {
		det.Releases = []issueRelease{}
	}
	return det, nil
}

// recent is one page of the latest events of an issue, newest first, with the release, browser and device of each one's session.
// It asks for one more than `limit` to know whether there is another page.
func (c chIssues) recent(ctx context.Context, d issueDoc, fromMs, toMs int64, limit, offset int) ([]issueOccurrence, bool, error) {
	args := []any{clickhouse.Named("source", d.Source), clickhouse.Named("key", d.Key), clickhouse.Named("app", d.App)}
	inRange := fmt.Sprintf("ts >= fromUnixTimestamp64Milli(%d) AND ts < fromUnixTimestamp64Milli(%d)", fromMs, toMs)
	m := matching(toMs)
	rows, err := c.s.ch.Query(ctx, `SELECT toInt64(toUnixTimestamp64Milli(ts)), session_id, a_route FROM (`+m+`) WHERE `+inRange+` ORDER BY ts DESC, event_id LIMIT `+fmt.Sprint(limit+1)+` OFFSET `+fmt.Sprint(offset), args...)
	if err != nil {
		return nil, false, err
	}
	out := []issueOccurrence{}
	var ids []string
	for rows.Next() {
		var o issueOccurrence
		if err := rows.Scan(&o.At, &o.SessionID, &o.Route); err != nil {
			rows.Close()
			return nil, false, err
		}
		out = append(out, o)
		ids = append(ids, o.SessionID)
	}
	if err := rows.Err(); err != nil {
		return nil, false, err
	}
	rows.Close()
	if len(ids) > 0 {
		fr, err := c.s.ch.Query(ctx, `SELECT session_id, any(JSONExtractString(attrs, 'release')), any(JSONExtractString(attrs, 'browser')), any(JSONExtractString(attrs, 'device'))
FROM events WHERE name = 'session.start' AND session_id IN @ids GROUP BY session_id`, clickhouse.Named("ids", ids))
		if err != nil {
			return nil, false, err
		}
		facts := map[string][3]string{}
		for fr.Next() {
			var id string
			var f [3]string
			if err := fr.Scan(&id, &f[0], &f[1], &f[2]); err != nil {
				fr.Close()
				return nil, false, err
			}
			facts[id] = f
		}
		if err := fr.Err(); err != nil {
			fr.Close()
			return nil, false, err
		}
		fr.Close()
		for i := range out {
			f := facts[out[i].SessionID]
			out[i].Release, out[i].Browser, out[i].Device = f[0], f[1], f[2]
		}
	}

	more := len(out) > limit
	if more {
		out = out[:limit]
	}
	return out, more, nil
}

// deployTimes is when each release of the app first ran, before the end of the period. A failed lookup only leaves the times empty.
func deployTimes(ctx context.Context, c chIssues, toMs int64, app string) map[string]int64 {
	first := map[string]int64{}
	if rows, err := c.s.ch.Query(ctx, releaseFirstSeenSQL, toMs); err == nil {
		for rows.Next() {
			var rel string
			var at int64
			if rows.Scan(&rel, &at) == nil {
				first[rel] = at
			}
		}
		rows.Close()
	}
	return first
}

// deploysIn are the releases first seen inside the period, oldest first, to mark on the chart. The oldest release of all (the baseline)
// is left out: its first session is only where the data starts, not a deploy.
func deploysIn(first map[string]int64, fromMs, toMs int64) []issueRelease {
	baseline := ""
	for rel, at := range first {
		if baseline == "" || at < first[baseline] {
			baseline = rel
		}
	}
	out := []issueRelease{}
	for rel, at := range first {
		if rel != baseline && at >= fromMs && at < toMs {
			out = append(out, issueRelease{Release: rel, FirstSeen: at})
		}
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].FirstSeen < out[j].FirstSeen || (out[i].FirstSeen == out[j].FirstSeen && out[i].Release < out[j].Release)
	})
	return out
}

// orderByDeploy fills in when each release first ran and sorts oldest first.
func orderByDeploy(list []issueRelease, first map[string]int64) []issueRelease {
	for i := range list {
		list[i].FirstSeen = first[list[i].Release]
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].FirstSeen != list[j].FirstSeen {
			return list[i].FirstSeen < list[j].FirstSeen
		}
		return list[i].Release < list[j].Release
	})
	return list
}
