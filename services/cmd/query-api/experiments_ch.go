package main

import (
	"context"
	"fmt"
	"sort"

	"github.com/ClickHouse/clickhouse-go/v2"

	"journeyaws/services/internal/flags"
)

// The ClickHouse side of experiments. A session is in an experiment from its first flag.exposure event for it (the variant it was shown),
// and reaches the goal if it has an event of the goal's name at or after that moment.

const evExposure = "flag.exposure"

type chFlags struct{ s *Server }

func (c chFlags) exposures(ctx context.Context, app, env string, fromMs, toMs int64) (map[string][]flags.Counts, error) {
	rows, err := c.s.ch.Query(ctx, fmt.Sprintf(`SELECT JSONExtractString(attrs, 'flag') AS f, JSONExtractString(attrs, 'variant') AS v, uniqExact(session_id)
FROM events WHERE name = '`+evExposure+`' AND app = @app AND (environment = @env OR environment = '') AND ts >= fromUnixTimestamp64Milli(%d) AND ts < fromUnixTimestamp64Milli(%d) AND f != '' AND v != ''
GROUP BY f, v`, fromMs, toMs), clickhouse.Named("app", app), clickhouse.Named("env", env))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string][]flags.Counts{}
	for rows.Next() {
		var f, v string
		var n uint64
		if err := rows.Scan(&f, &v, &n); err != nil {
			return nil, err
		}
		out[f] = append(out[f], flags.Counts{Key: v, N: n})
	}
	for _, l := range out {
		sort.Slice(l, func(i, j int) bool { return l[i].Key < l[j].Key })
	}
	return out, rows.Err()
}

func (c chFlags) results(ctx context.Context, e flags.Experiment, variants []string, toMs int64) ([]flags.Counts, []dayCounts, error) {
	end := toMs
	if e.EndedAt > 0 && e.EndedAt < end {
		end = e.EndedAt
	}
	// per session: the variant first shown, and when; then whether the goal came at or after
	sql := fmt.Sprintf(`SELECT v, toInt64(toUnixTimestamp(toStartOfDay(first_at, 'UTC'))) * 1000 AS day, count(), countIf(g.session_id != '' AND g.goal_at >= first_at)
FROM (
  SELECT session_id, argMin(JSONExtractString(attrs, 'variant'), ts) AS v, min(ts) AS first_at FROM events
  WHERE name = '`+evExposure+`' AND JSONExtractString(attrs, 'experiment') = @exp AND ts >= fromUnixTimestamp64Milli(%d) AND ts < fromUnixTimestamp64Milli(%d)
  GROUP BY session_id
) AS e
LEFT JOIN (
  SELECT session_id, min(ts) AS goal_at FROM events WHERE name = @goal AND ts >= fromUnixTimestamp64Milli(%d) AND ts < fromUnixTimestamp64Milli(%d) GROUP BY session_id
) AS g ON e.session_id = g.session_id
GROUP BY v, day ORDER BY day`, e.StartedAt, end, e.StartedAt, end)
	rows, err := c.s.ch.Query(ctx, sql, clickhouse.Named("exp", e.ID), clickhouse.Named("goal", e.Goal.Event))
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	total := map[string]*flags.Counts{}
	for _, v := range variants {
		total[v] = &flags.Counts{Key: v}
	}
	byDay := map[int64]map[string]*flags.Counts{}
	for rows.Next() {
		var v string
		var day int64
		var n, x uint64
		if err := rows.Scan(&v, &day, &n, &x); err != nil {
			return nil, nil, err
		}
		if total[v] == nil {
			total[v] = &flags.Counts{Key: v}
			variants = append(variants, v) // a variant that was removed from the flag after the test began still counts
		}
		total[v].N += n
		total[v].X += x
		if byDay[day] == nil {
			byDay[day] = map[string]*flags.Counts{}
		}
		byDay[day][v] = &flags.Counts{Key: v, N: n, X: x}
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	counts := make([]flags.Counts, 0, len(variants))
	for _, v := range variants {
		counts = append(counts, *total[v])
	}
	days := make([]dayCounts, 0, len(byDay))
	for day, m := range byDay {
		d := dayCounts{Day: day}
		for _, v := range variants {
			if c, ok := m[v]; ok {
				d.Arms = append(d.Arms, *c)
			} else {
				d.Arms = append(d.Arms, flags.Counts{Key: v})
			}
		}
		days = append(days, d)
	}
	sort.Slice(days, func(i, j int) bool { return days[i].Day < days[j].Day })
	return counts, days, nil
}
