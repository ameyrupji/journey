import { useEffect, useRef, useState } from 'react';
import type { IssueDetail, IssueOccurrence } from '../api/types';

const top = (xs: Array<string | undefined>) => {
  const n = new Map<string, number>();
  for (const x of xs) if (x) n.set(x, (n.get(x) ?? 0) + 1);
  return [...n.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
};

/** The made-up answer: built from what the page already knows about the issue, so the demo reads as if it had looked at it. */
export function demoInsight(d: IssueDetail, events: IssueOccurrence[]) {
  const i = d.issue;
  const first = d.releases[0]?.release;
  const route = top(events.map((e) => e.route));
  const browser = top(events.map((e) => e.browser));
  const share = d.releases.length > 1 && first ? Math.round(((d.releases[0]?.occurrences ?? 0) / Math.max(1, i.occurrences)) * 100) : undefined;
  return {
    summary: `${i.occurrences.toLocaleString('en-US')} events in ${i.sessions.toLocaleString('en-US')} sessions of ${i.app}${route ? `, mostly on ${route}` : ''}${browser ? ` in ${browser}` : ''}. The sessions that hit it usually end within a minute, so people probably leave.`,
    cause: first
      ? `It first appears with release ${first}${share !== undefined ? ` (${share}% of the events)` : ''}. A change in that release most likely reads a value before it is loaded.`
      : 'No release is known for these sessions, so the cause cannot be tied to a deploy.',
    fix: `Guard the access with a check for an empty value, and show the page's loading state until the data has arrived.${route ? ` Start in the code behind ${route}.` : ''}`,
    confidence: first ? 'Medium' : 'Low',
  };
}

/** A demo of what an AI summary of an issue could look like. Nothing is sent anywhere: the answer is canned and says so. */
export function AiInsights({ d, events }: { d: IssueDetail; events: IssueOccurrence[] }) {
  const [state, setState] = useState<'idle' | 'working' | 'done'>('idle');
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => setState('idle'), [d.issue.number]);
  const run = () => {
    setState('working');
    timer.current = window.setTimeout(() => setState('done'), 1200);
  };
  const r = state === 'done' ? demoInsight(d, events) : undefined;
  return (
    <section className="card-panel ai-insights" aria-labelledby="iss-ai">
      <div className="ai-head">
        <h2 id="iss-ai">AI insights <span className="badge tone-muted" title="A sketch of what is possible: no model is called and the text is made up from this page">Demo</span></h2>
        {state !== 'working' && <button type="button" onClick={run}>{state === 'done' ? 'Run again' : 'Analyse this issue'}</button>}
      </div>
      <div aria-live="polite">
        {state === 'idle' && <p className="muted small">Summarises what happened, the likely cause and a first fix to try, from the events, releases and sessions of this issue.</p>}
        {state === 'working' && <p className="muted">Reading {d.issue.occurrences.toLocaleString('en-US')} events and {d.releases.length} {d.releases.length === 1 ? 'release' : 'releases'}…</p>}
        {r && (
          <dl className="ai-answer">
            <dt>What happened</dt><dd>{r.summary}</dd>
            <dt>Likely cause</dt><dd>{r.cause}</dd>
            <dt>Suggested fix</dt><dd>{r.fix}</dd>
            <dt>Confidence</dt><dd>{r.confidence}</dd>
          </dl>
        )}
      </div>
      {r && <p className="muted small">Demo answer: written from this page’s numbers, not by a model.</p>}
    </section>
  );
}
