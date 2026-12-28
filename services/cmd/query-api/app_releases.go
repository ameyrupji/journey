package main

import (
	"context"
	"net/http"
	"sort"
	"strconv"
	"time"
)

// A micro app ships on its own: its events carry the version of that app in `appRelease` (checkout 3.4.0), next to the release of the whole
// site on session.start. The charts mark these deploys, for the micro app on screen and for the others a person adds.

const evRouteChange = "route_change"

// appDeploy is one version of one micro app, and when its first event arrived: when it was deployed.
type appDeploy struct {
	Release   string `json:"release"`
	FirstSeen int64  `json:"firstSeen"`
}

type appRelRow struct {
	App, Release string
	FirstSeen    int64
}

// appReleaseSQL is every version each micro app has reported before the end of the period, with when it was first seen.
const appReleaseSQL = `SELECT app, JSONExtractString(attrs, 'appRelease') AS rel, toInt64(min(toUnixTimestamp64Milli(ts))) FROM events
WHERE name = '` + evRouteChange + `' AND ts < fromUnixTimestamp64Milli(?) AND rel != '' GROUP BY app, rel`

// appRelSource is where the versions come from (ClickHouse; a fake in the tests).
type appRelSource interface {
	rows(ctx context.Context, toMs int64) ([]appRelRow, error)
}

type chAppReleases struct{ s *Server }

func (c chAppReleases) rows(ctx context.Context, toMs int64) ([]appRelRow, error) {
	rs, err := c.s.ch.Query(ctx, appReleaseSQL, toMs)
	if err != nil {
		return nil, err
	}
	defer rs.Close()
	var out []appRelRow
	for rs.Next() {
		var r appRelRow
		if err := rs.Scan(&r.App, &r.Release, &r.FirstSeen); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rs.Err()
}

// deploysByApp keeps, for each micro app, the versions first seen inside [from, to), oldest first. The oldest version an app ever reported
// was already running when capture began, so it was not deployed in any period and is left out (as for the releases of the whole site).
func deploysByApp(rows []appRelRow, from, to int64) map[string][]appDeploy {
	by := map[string][]appRelRow{}
	for _, r := range rows {
		by[r.App] = append(by[r.App], r)
	}
	out := map[string][]appDeploy{}
	for app, rs := range by {
		sort.Slice(rs, func(i, j int) bool {
			if rs[i].FirstSeen != rs[j].FirstSeen {
				return rs[i].FirstSeen < rs[j].FirstSeen
			}
			return rs[i].Release < rs[j].Release
		})
		list := []appDeploy{}
		for _, r := range rs[1:] {
			if r.FirstSeen >= from && r.FirstSeen < to {
				list = append(list, appDeploy{Release: r.Release, FirstSeen: r.FirstSeen})
			}
		}
		out[app] = list
	}
	return out
}

// GET /v1/app-releases?from=&to=: the versions of each micro app deployed in the period, `{"apps":{"checkout":[{"release":"3.4.0","firstSeen":..}]}}`.
// A stack whose micro apps send no `appRelease` answers `{"apps":{}}` and the charts fall back to the releases of the whole site.
func (s *Server) appReleases(w http.ResponseWriter, r *http.Request, _ principal) {
	q := r.URL.Query()
	from, err1 := strconv.ParseInt(q.Get("from"), 10, 64)
	to, err2 := strconv.ParseInt(q.Get("to"), 10, 64)
	if err1 != nil || err2 != nil || from <= 0 || to <= from {
		writeErr(w, 400, "from and to are required (epoch ms), and to must be after from")
		return
	}
	if time.Duration(to-from)*time.Millisecond > 400*24*time.Hour {
		writeErr(w, 400, "the period is at most 400 days")
		return
	}
	rows, err := s.appRel.rows(r.Context(), to)
	if err != nil {
		s.log.Error("app releases", "err", err)
		writeErr(w, 500, "query failed")
		return
	}
	writeJSON(w, 200, map[string]any{"from": from, "to": to, "apps": deploysByApp(rows, from, to)})
}
