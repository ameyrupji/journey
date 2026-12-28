import type { CesBlock, CsatBlock, TasksBlock } from '../api/types';
import { linePoints, pathOf } from '../lib/overview';
import { overlayLift, type OverlayApp } from '../lib/overlay';
import {
  avgOf, averageText, cesRating, cesSide, cesSplit, csatRating, csatSide, csatSplit, pctOf, percentText, SIDE_CLASS, taskName, taskRating, timeText, toneClass, type Rating, type Side,
} from '../lib/surveys';
import { Axis, geo, Markers, title, W, type Mark } from './FeedbackParts';
import { OverlayLegend } from './ReleaseOverlay';

interface Tile {
  label: string;
  value: string;
  hint?: string;
  rating?: Rating;
}

/** The key numbers of a question. A rated number says its rating in words under it, so the colour is never the only signal. */
function Tiles({ tiles }: { tiles: Tile[] }) {
  return (
    <div className="tiles" role="region" aria-label="Key numbers">
      {tiles.map((t) => (
        <div key={t.label} className="tile" title={t.hint}>
          <span>{t.label}</span>
          <strong className={toneClass(t.rating)}>{t.value}</strong>
          {t.rating && <small className={`fb-rating ${toneClass(t.rating)}`}>{t.rating.text}</small>}
        </div>
      ))}
    </div>
  );
}

/** One line over time: a value for each day or month, a gap where nobody answered, a dashed line at every release (and the ones of other micro apps added). */
function SeriesChart({ heading, hint, name, bucket, points, values, min, max, ticks, tickText, valueText, overlay, marks }: {
  heading: string;
  hint: string;
  name: string;
  bucket: 'day' | 'month';
  points: Array<{ at: number; responses: number }>;
  values: Array<number | undefined>;
  min: number;
  max: number;
  ticks: number[];
  tickText: (v: number) => string;
  valueText: (v: number) => string;
  overlay: OverlayApp[];
  marks: Mark[];
}) {
  const lift = overlayLift(overlay.length);
  const { box, H } = geo(lift);
  const y = (v: number) => box.top + box.height - ((v - min) / (max - min)) * box.height;
  const xs = linePoints(values.map((v) => v ?? 0), box, 1).map((p) => p.x);
  const pts = values.map((v, i) => ({ x: xs[i]!, y: v === undefined ? 0 : y(v) }));
  const runs: number[][] = [];
  let cur: number[] = [];
  values.forEach((v, i) => {
    if (v === undefined) {
      if (cur.length) runs.push(cur);
      cur = [];
    } else cur.push(i);
  });
  if (cur.length) runs.push(cur);
  const has = values.some((v) => v !== undefined);
  return (
    <article className="card-panel fb-chart">
      <h2>{heading}</h2>
      <p className="muted small">{hint}</p>
      {!has ? (
        <p className="muted pad">Nobody answered in this period.</p>
      ) : (
        <svg className="wk-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${heading} by ${bucket}, with the releases marked`}>
          {ticks.map((t) => (
            <g key={t}>
              <line className="wk-grid" x1={box.left} x2={box.left + box.width} y1={y(t)} y2={y(t)} />
              <text className="wk-tick" x={box.left - 6} y={y(t) + 4} textAnchor="end">{tickText(t)}</text>
            </g>
          ))}
          <Axis points={points} bucket={bucket} lift={lift} />
          <Markers series={points} overlay={overlay} marks={marks} />
          <g className="pf-series pf-s0">
            {runs.map((run) => (run.length > 1 ? <path key={run[0]} className="pf-line" d={pathOf(run.map((i) => pts[i]!))} /> : null))}
            {values.map((v, i) =>
              v === undefined ? null : (
                <g key={i} className="fb-dot">
                  <circle className="fb-hit" cx={pts[i]!.x} cy={pts[i]!.y} r={10} />
                  <circle className="pf-point" cx={pts[i]!.x} cy={pts[i]!.y} r={3} />
                  <g className="fb-tip" pointerEvents="none">
                    <rect x={Math.min(Math.max(pts[i]!.x - 70, 2), W - 142)} y={Math.max(pts[i]!.y - 46, 2)} width={140} height={34} rx={5} />
                    <text x={Math.min(Math.max(pts[i]!.x, 72), W - 72)} y={Math.max(pts[i]!.y - 46, 2) + 14} textAnchor="middle" className="fb-tip-nps">{name} {valueText(v)}</text>
                    <text x={Math.min(Math.max(pts[i]!.x, 72), W - 72)} y={Math.max(pts[i]!.y - 46, 2) + 28} textAnchor="middle" className="fb-tip-sub">{title(points[i]!.at, bucket)} · {points[i]!.responses} answers</text>
                  </g>
                  <title>{`${title(points[i]!.at, bucket)} · ${name} ${valueText(v)} from ${points[i]!.responses} answers`}</title>
                </g>
              ),
            )}
          </g>
        </svg>
      )}
      <p className="note pf-legend">
        <span><span className="pf-key pf-k0" aria-hidden="true" /> {name}</span>
        {marks.length > 0 && <span><span className="pf-key pf-krel" aria-hidden="true" /> release deployed</span>}
        <OverlayLegend data={overlay} />
      </p>
      <table className="sr-only">
        <caption>{heading}</caption>
        <thead><tr><th scope="col">{bucket === 'month' ? 'Month' : 'Day'}</th><th scope="col">{name}</th><th scope="col">Answers</th></tr></thead>
        <tbody>{points.map((p, i) => <tr key={p.at}><th scope="row">{title(p.at, bucket)}</th><td>{values[i] === undefined ? '—' : valueText(values[i]!)}</td><td>{p.responses}</td></tr>)}</tbody>
      </table>
    </article>
  );
}

/** How many gave each score, in bars coloured by which side of the scale it is on; the legend says it in words. */
function Spread({ heading, hint, scores, side, legend, labels, what = 'score' }: { heading: string; hint: string; scores: number[]; side: (score: number) => Side; legend: string[]; labels?: string[]; what?: string }) {
  const max = Math.max(1, ...scores);
  const name = (i: number) => labels?.[i] ?? String(i + 1);
  return (
    <article className="card-panel fb-chart">
      <h2>{heading}</h2>
      <p className="muted small">{hint}</p>
      <div className="fb-scores" role="img" aria-label={`Answers by ${what}: ${scores.map((n, i) => `${name(i)}: ${n}`).join(', ')}`}>
        {scores.map((n, i) => (
          <div key={i} className="fb-score" title={`${n} × ${name(i)}`}>
            <span className="small">{n}</span>
            <span className={`fb-bar ${SIDE_CLASS[side(i + 1)]}`} style={{ height: `${Math.max(2, (n / max) * 100)}px` }} />
            <span className="small muted">{name(i)}</span>
          </div>
        ))}
      </div>
      <p className="note pf-legend">
        <span><span className="fb-key fb-pro" aria-hidden="true" /> {legend[0]}</span>
        <span><span className="fb-key fb-pas" aria-hidden="true" /> {legend[1]}</span>
        <span><span className="fb-key fb-det" aria-hidden="true" /> {legend[2]}</span>
      </p>
    </article>
  );
}

/** What to do when nobody has answered a question yet: the one line that asks it. */
function Empty({ name, kind }: { name: string; kind: 'csat' | 'ces' | 'task' }) {
  return (
    <p className="notice small" role="status">
      Nobody has answered the {name} question in this period. Ask it from a micro app with <code>journey.feedback.prompt({'{'} kind: '{kind}' {'}'})</code>, or record an answer yourself with <code>journey.feedback.{kind}(…)</code>.
    </p>
  );
}

interface PanelProps {
  bucket: 'day' | 'month';
  overlay: OverlayApp[];
  marks: Mark[];
}

export function CsatPanel({ block, ...p }: PanelProps & { block: CsatBlock }) {
  const split = csatSplit(block);
  const rating = csatRating(block.csat, block.responses);
  return (
    <>
      <Tiles
        tiles={[
          { label: 'CSAT', value: block.responses ? `${block.csat}%` : '—', hint: 'Percent of answers that are 4 or 5 on "How satisfied were you?"', ...(rating ? { rating } : {}) },
          { label: 'Answers', value: block.responses.toLocaleString('en-US') },
          { label: 'Satisfied (4-5)', value: percentText(split.satisfied, block.responses) },
          { label: 'Neutral (3)', value: percentText(split.neutral, block.responses) },
          { label: 'Unsatisfied (1-2)', value: percentText(split.unsatisfied, block.responses) },
          { label: 'Average score', value: averageText(block.average, block.responses), hint: 'The mean score from 1 to 5' },
        ]}
      />
      {block.responses === 0 && <Empty name="CSAT" kind="csat" />}
      <div className="pf-grid">
        <SeriesChart
          heading="CSAT over time"
          hint={`Percent of answers that are 4 or 5 for each ${p.bucket}.`}
          name="CSAT"
          bucket={p.bucket}
          points={block.series}
          values={block.series.map((s) => pctOf(s.satisfied, s.responses))}
          min={0}
          max={100}
          ticks={[0, 25, 50, 75, 100]}
          tickText={(v) => `${v}%`}
          valueText={(v) => `${v}%`}
          overlay={p.overlay}
          marks={p.marks}
        />
        <Spread heading="Scores" hint="How many people gave each score, from 1 (very unsatisfied) to 5 (very satisfied)." scores={block.scores} side={csatSide} legend={['Satisfied (4-5)', 'Neutral (3)', 'Unsatisfied (1-2)']} />
      </div>
    </>
  );
}

export function CesPanel({ block, ...p }: PanelProps & { block: CesBlock }) {
  const split = cesSplit(block);
  const rating = cesRating(block.average, block.responses);
  return (
    <>
      <Tiles
        tiles={[
          { label: 'Effort score', value: averageText(block.average, block.responses), hint: 'The mean from 1 to 7 on "It was easy to ...". Higher is easier.', ...(rating ? { rating } : {}) },
          { label: 'Answers', value: block.responses.toLocaleString('en-US') },
          { label: 'Easy (5-7)', value: percentText(split.easy, block.responses), hint: 'Percent of answers that agree it was easy' },
          { label: 'Neutral (4)', value: percentText(split.neutral, block.responses) },
          { label: 'Hard (1-3)', value: percentText(split.hard, block.responses) },
        ]}
      />
      {block.responses === 0 && <Empty name="CES" kind="ces" />}
      <div className="pf-grid">
        <SeriesChart
          heading="Effort score over time"
          hint={`The mean of 1 to 7 for each ${p.bucket}. Higher is easier.`}
          name="Effort"
          bucket={p.bucket}
          points={block.series}
          values={block.series.map((s) => avgOf(s.average, s.responses))}
          min={1}
          max={7}
          ticks={[1, 2, 3, 4, 5, 6, 7]}
          tickText={(v) => String(v)}
          valueText={(v) => v.toFixed(1)}
          overlay={p.overlay}
          marks={p.marks}
        />
        <Spread heading="Scores" hint="How many people gave each score, from 1 (strongly disagree it was easy) to 7 (strongly agree)." scores={block.scores} side={cesSide} legend={['Easy (5-7)', 'Neutral (4)', 'Hard (1-3)']} />
      </div>
    </>
  );
}

export function TasksPanel({ block, ...p }: PanelProps & { block: TasksBlock }) {
  const rating = taskRating(block.completionRate, block.responses);
  return (
    <>
      <Tiles
        tiles={[
          { label: 'Completion rate', value: block.responses ? `${block.completionRate}%` : '—', hint: 'Percent of answers that could do what they came to do', ...(rating ? { rating } : {}) },
          { label: 'Answers', value: block.responses.toLocaleString('en-US') },
          { label: 'Completed', value: percentText(block.completed, block.responses) },
          { label: 'Partly', value: percentText(block.partial, block.responses), hint: 'Did some of what they came to do' },
          { label: 'Could not', value: percentText(block.failed, block.responses) },
          { label: 'Time to complete', value: timeText(block.avgMs), hint: 'The mean time of completed tasks that reported one' },
        ]}
      />
      {block.responses === 0 && <Empty name="task completion" kind="task" />}
      <div className="pf-grid">
        <SeriesChart
          heading="Completion over time"
          hint={`Percent of tasks completed for each ${p.bucket}.`}
          name="Completed"
          bucket={p.bucket}
          points={block.series}
          values={block.series.map((s) => pctOf(s.completed, s.responses))}
          min={0}
          max={100}
          ticks={[0, 25, 50, 75, 100]}
          tickText={(v) => `${v}%`}
          valueText={(v) => `${v}%`}
          overlay={p.overlay}
          marks={p.marks}
        />
        <Spread heading="Outcomes" hint="How many tasks were completed, done partly, or could not be done." scores={[block.completed, block.partial, block.failed]} side={(n) => (n === 1 ? 'good' : n === 2 ? 'neutral' : 'bad')} legend={['Completed', 'Partly', 'Could not']} labels={['Completed', 'Partly', 'Could not']} what="outcome" />
      </div>
      <section className="panel table-card" aria-labelledby="fb-tasks">
        <h2 id="fb-tasks">By task</h2>
        <p className="muted small">The busiest tasks first. A task is completed, done partly, or could not be done.</p>
        {block.byTask.length === 0 ? (
          <p className="muted pad">No task was reported in this period.</p>
        ) : (
          <div className="table-wrap">
            <table className="results pf-table" aria-label="By task">
              <thead>
                <tr><th scope="col">Task</th><th scope="col">Answers</th><th scope="col">Completed</th><th scope="col">Partly</th><th scope="col">Could not</th><th scope="col">Time to complete</th></tr>
              </thead>
              <tbody>
                {block.byTask.map((r) => {
                  const rt = taskRating(r.completionRate, r.responses);
                  return (
                    <tr key={r.task}>
                      <th scope="row" title={r.task}>{taskName(r.task)}</th>
                      <td>{r.responses.toLocaleString('en-US')}</td>
                      <td>{r.completionRate}% {rt && <span className={`badge tone-${rt.tone}`}>{rt.text}</span>}</td>
                      <td>{r.partial.toLocaleString('en-US')}</td>
                      <td>{r.failed.toLocaleString('en-US')}</td>
                      <td>{timeText(r.avgMs)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
