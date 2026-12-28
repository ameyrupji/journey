import type { CesBlock, CsatBlock, FbPoint, FbRelease, FbStats, FeedbackCommentsResponse, FeedbackResponse, FeedbackSurveysResponse, TaskRow, TasksBlock } from '../api/types';

const DAY = 24 * 3600 * 1000;

const stats = (responses: number, nps: number): FbStats => {
  // a quarter are passive; promoters minus detractors is the NPS
  const passives = Math.round(responses * 0.25);
  const promoters = Math.round((responses * (75 + nps)) / 200);
  const detractors = Math.max(0, responses - passives - promoters);
  const real = responses === 0 ? 0 : Math.round(((promoters - detractors) / responses) * 1000) / 10;
  return { responses, promoters, passives, detractors, nps: real, average: responses === 0 ? 0 : Math.round((7 + nps / 25) * 10) / 10 };
};

const nextMonth = (t: number) => {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
};

/** Three releases: 2.4.0 before the period, 2.4.1 (worse) 40% into it and 2.4.2 (better) 75% into it. */
export function mockFeedback(from: number, to: number, bucket: 'day' | 'month'): FeedbackResponse {
  const deploys = [{ release: '2.4.0', at: from - 10 * DAY, nps: 24 }, { release: '2.4.1', at: from + Math.round((to - from) * 0.4), nps: 6 }, { release: '2.4.2', at: from + Math.round((to - from) * 0.75), nps: 33 }];
  const releaseAt = (t: number) => [...deploys].reverse().find((d) => t >= d.at)!;
  const series: FbPoint[] = [];
  const per = bucket === 'day' ? 12 : 360;
  const start = bucket === 'day' ? Math.floor(from / DAY) * DAY : Date.UTC(new Date(from).getUTCFullYear(), new Date(from).getUTCMonth(), 1);
  for (let t = start; t < to; t = bucket === 'day' ? t + DAY : nextMonth(t)) {
    const len = bucket === 'day' ? DAY : nextMonth(t) - t;
    series.push({ at: t, ...stats(per, releaseAt(t + len / 2).nps) });
  }
  const sum = (list: FbStats[]): FbStats => {
    const r = list.reduce((a, s) => ({ responses: a.responses + s.responses, promoters: a.promoters + s.promoters, passives: a.passives + s.passives, detractors: a.detractors + s.detractors }), { responses: 0, promoters: 0, passives: 0, detractors: 0 });
    const nps = r.responses === 0 ? 0 : Math.round(((r.promoters - r.detractors) / r.responses) * 1000) / 10;
    return { ...r, nps, average: Math.round((7 + nps / 25) * 10) / 10 };
  };
  const totals = sum(series);
  const byRelease: FbRelease[] = deploys
    .map((d) => {
      const own = series.filter((p) => releaseAt(p.at + (bucket === 'day' ? DAY : nextMonth(p.at) - p.at) / 2).release === d.release);
      return { release: d.release, firstSeen: d.at, ...sum(own) };
    })
    .filter((r) => r.responses > 0);
  const scores = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((s) => Math.round(totals.responses * ([0.01, 0.01, 0.02, 0.02, 0.03, 0.05, 0.07, 0.12, 0.13, 0.19, 0.35][s] ?? 0)));
  return { from, to, bucket, totals, scores, series, releases: deploys.filter((d) => d.at >= from && d.at < to).map(({ release, at }) => ({ release, firstSeen: at })), byRelease };
}

/** 23 comments, newest first, so the page has more than two pages of 10; the cursor is the position of the next one. */
export function mockFeedbackComments(from: number, to: number, detail: string[], limit = 10, cursor = ''): FeedbackCommentsResponse {
  const apps = ['catalog', 'checkout', 'shell'].filter((a) => detail.includes('*') || detail.includes(a));
  if (apps.length === 0) return { canSeeComments: false, responses: [] };
  const texts: Array<[number, string]> = [
    [10, 'Booking was quick and the reminders are great.'],
    [3, 'Checkout failed twice before it worked.'],
    [8, 'Good, but the search could be faster.'],
    [2, 'The page took ages to load on my phone.'],
    [9, 'Easy to find my results.'],
  ];
  const all = Array.from({ length: 23 }, (_, i) => {
    const [score, comment] = texts[i % texts.length]!;
    return { at: to - (i + 1) * 5 * 3600 * 1000, app: apps[i % apps.length]!, score, comment: i < texts.length ? comment : `${comment} (${i + 1})`, release: i < 2 ? '2.4.2' : '2.4.1', sessionId: `sess-fb-${i}` };
  }).filter((r) => r.at >= from);
  const start = cursor ? Number(cursor.replace('c', '')) : 0;
  const page = all.slice(start, start + limit);
  return { canSeeComments: true, responses: page, ...(start + limit < all.length ? { nextCursor: `c${start + limit}` } : {}) };
}

/** The answers of two fixture sessions: one promoter, one detractor. Like the real API, an answer is shown only for an app the caller has detail access to. */
const ANSWERS: Record<string, { score: number; comment: string; app: string; at: number }> = {
  's-1001': { score: 10, comment: 'Clear and quick.', app: 'billing', at: 0 },
  's-1003': { score: 3, comment: 'The invoice page was slow.', app: 'billing', at: 0 },
};
export function mockSessionFeedback(sessionId: string, detail: string[], endedAt: number, withComment: boolean) {
  const a = ANSWERS[sessionId];
  if (!a || !(detail.includes('*') || detail.includes(a.app))) return undefined;
  return { score: a.score, at: endedAt - 60_000, app: a.app, ...(withComment ? { comment: a.comment } : {}) };
}

/**
 * CSAT, CES and task completion, by day or month, scaled with the period like `mockFeedback` and moving with the same three releases:
 * 2.4.1 (40% into the period) is worse, 2.4.2 (75%) better. Every total is the sum of its points, so the numbers always agree.
 */
export function mockFeedbackSurveys(from: number, to: number, bucket: 'day' | 'month'): FeedbackSurveysResponse {
  // satisfied share, mean effort and completion share before the period / in 2.4.1 / in 2.4.2
  const phases = [{ at: from - 10 * DAY, sat: 0.8, ces: 5.3, done: 0.86 }, { at: from + Math.round((to - from) * 0.4), sat: 0.62, ces: 4.2, done: 0.68 }, { at: from + Math.round((to - from) * 0.75), sat: 0.86, ces: 5.8, done: 0.91 }];
  const phaseAt = (t: number) => [...phases].reverse().find((p) => t >= p.at)!;
  const start = bucket === 'day' ? Math.floor(from / DAY) * DAY : Date.UTC(new Date(from).getUTCFullYear(), new Date(from).getUTCMonth(), 1);
  const csatScores = [0, 0, 0, 0, 0];
  const cesScores = [0, 0, 0, 0, 0, 0, 0];
  const csat: CsatBlock = { responses: 0, average: 0, satisfied: 0, csat: 0, scores: csatScores, series: [] };
  const ces: CesBlock = { responses: 0, average: 0, easy: 0, easyRate: 0, scores: cesScores, series: [] };
  const tasks: TasksBlock = { responses: 0, completed: 0, partial: 0, failed: 0, completionRate: 0, avgMs: 0, series: [], byTask: [] };
  const names = [['checkout', 0.5, 95_000], ['find-product', 0.35, 42_000], ['update-profile', 0.15, 64_000]] as const;
  const rows: TaskRow[] = names.map(([task]) => ({ task, responses: 0, completed: 0, partial: 0, failed: 0, completionRate: 0, avgMs: 0 }));
  let csatSum = 0;
  let cesSum = 0;
  let msSum = 0;
  let msN = 0;
  const rowMs = names.map(() => ({ sum: 0, n: 0 }));
  const r1 = (v: number) => Math.round(v * 10) / 10;
  for (let t = start; t < to; t = bucket === 'day' ? t + DAY : nextMonth(t)) {
    const len = bucket === 'day' ? DAY : nextMonth(t) - t;
    const ph = phaseAt(t + len / 2);
    const n = bucket === 'day' ? 12 : 360;
    // CSAT: the satisfied are 60% fives and 40% fours, the rest are mostly threes
    const sat = Math.round(n * ph.sat);
    const five = Math.round(sat * 0.6);
    const rest = n - sat;
    const three = Math.round(rest * 0.45);
    const two = Math.round(rest * 0.3);
    const cs = [rest - three - two, two, three, sat - five, five];
    cs.forEach((c, i) => (csatScores[i]! += c));
    const csum = cs.reduce((a, c, i) => a + c * (i + 1), 0);
    csatSum += csum;
    csat.responses += n;
    csat.satisfied += sat;
    csat.series.push({ at: t, responses: n, satisfied: sat, average: r1(csum / n) });
    // CES: easy answers (5 to 7) follow the mean effort
    const easy = Math.round(n * Math.min(0.95, Math.max(0.1, (ph.ces - 1) / 6.2)));
    const sevens = Math.round(easy * 0.4);
    const sixes = Math.round(easy * 0.35);
    const hard = Math.round((n - easy) * 0.5);
    const four = n - easy - hard;
    const ce = [Math.round(hard * 0.3), Math.round(hard * 0.3), hard - 2 * Math.round(hard * 0.3), four, easy - sevens - sixes, sixes, sevens];
    ce.forEach((c, i) => (cesScores[i]! += c));
    const esum = ce.reduce((a, c, i) => a + c * (i + 1), 0);
    cesSum += esum;
    ces.responses += n;
    ces.easy += easy;
    ces.series.push({ at: t, responses: n, easy, average: r1(esum / n) });
    // tasks: split over three tasks; of those not completed, two thirds are partly done
    let done = 0;
    names.forEach(([, share, ms], k) => {
      const m = Math.round(n * share);
      const c = Math.round(m * ph.done);
      const p = Math.round((m - c) * 0.65);
      const row = rows[k]!;
      row.responses += m;
      row.completed += c;
      row.partial += p;
      row.failed += m - c - p;
      rowMs[k]!.sum += c * ms * (ph.done < 0.8 ? 1.35 : 1);
      rowMs[k]!.n += c;
      done += c;
      tasks.responses += m;
      tasks.completed += c;
      tasks.partial += p;
      tasks.failed += m - c - p;
      msSum += c * ms * (ph.done < 0.8 ? 1.35 : 1);
      msN += c;
    });
    tasks.series.push({ at: t, responses: names.reduce((a, [, sh]) => a + Math.round(n * sh), 0), completed: done });
  }
  csat.average = csat.responses ? r1(csatSum / csat.responses) : 0;
  csat.csat = csat.responses ? r1((csat.satisfied / csat.responses) * 100) : 0;
  ces.average = ces.responses ? r1(cesSum / ces.responses) : 0;
  ces.easyRate = ces.responses ? r1((ces.easy / ces.responses) * 100) : 0;
  tasks.completionRate = tasks.responses ? r1((tasks.completed / tasks.responses) * 100) : 0;
  tasks.avgMs = msN ? Math.round(msSum / msN) : 0;
  rows.forEach((r, k) => {
    r.completionRate = r.responses ? r1((r.completed / r.responses) * 100) : 0;
    r.avgMs = rowMs[k]!.n ? Math.round(rowMs[k]!.sum / rowMs[k]!.n) : 0;
  });
  tasks.byTask = rows.filter((r) => r.responses > 0).sort((a, b) => b.responses - a.responses);
  return { from, to, bucket, csat, ces, tasks };
}
