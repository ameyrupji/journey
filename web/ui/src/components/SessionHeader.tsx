import type { SessionDetail } from '../api/types';
import type { Outcome } from '../lib/analytics';
import { outcomeTone, scoreTone } from '../lib/analytics';
import type { SessionInfo } from '../lib/activity';
import { npsKind, NPS_TONE } from '../lib/feedback';
import { formatDateTime, formatDuration } from '../lib/format';
import { Badge } from './Dashboard';

export interface SessionHeaderProps {
  session: SessionDetail;
  outcome: Outcome;
  score: number | undefined;
  info: SessionInfo;
  live: boolean;
}

/** Who the user is, when and on what (browser, system, screen), the facts the app attached, and how the session went. */
export function SessionHeader({ session, outcome, score, info, live }: SessionHeaderProps) {
  const st = session.stats;
  const device = [info.browser, info.os, info.device].filter(Boolean).join(', ');
  return (
    <header className="session-head">
      <span className="avatar" aria-hidden="true">{(session.username ?? '?').charAt(0).toUpperCase()}</span>
      <div className="who-block">
        <h1>
          {session.username ?? <span className="muted">User hidden</span>}
          <span className="mono sid" title="Session id">{session.sessionId.slice(0, 8)}</span>
        </h1>
        <p className="meta">
          <span>{formatDateTime(session.startedAt)}</span>
          <span>{formatDuration(session.endedAt - session.startedAt)} long</span>
          {device && <span>{device}</span>}
          {info.viewport && <span>{info.viewport}</span>}
          {info.timezone && <span>{info.timezone}</span>}
          {info.network && <span title="Network quality">{info.network}</span>}
          {info.hardware && <span title="Device memory and CPU cores">{info.hardware}</span>}
          {!session.username && <span className="muted">Username and browser details need access to an app in this journey.</span>}
        </p>
      </div>
      <div className="chips" aria-label="Session summary">
        {info.release && <span className="meta-chip" title={info.sdk ? `Recorded by ${info.sdk}` : undefined}><small>release</small> {info.release}{info.dist ? ` (${info.dist})` : ''}</span>}
        {info.environment && <span className="meta-chip env-chip"><small>env</small> {info.environment}</span>}
        {Object.entries(info.metadata).map(([k, v]) => (
          <span key={k} className="meta-chip">
            <small>{k}</small> {v}
          </span>
        ))}
        {session.path && session.path.length > 0 && <span className="meta-chip"><small>path</small> {session.path.join(' → ')}</span>}
        {st?.apiCalls ? <span className="meta-chip"><small>API p95</small> {st.apiP95Ms} ms{st.apiErrors ? ` · ${st.apiErrors} failed` : ''}</span> : null}
        <Badge tone={outcomeTone(outcome)}>{outcome}</Badge>
        {score !== undefined && <span className="score"><small>Experience score</small> <Badge tone={scoreTone(score)}>{score}</Badge></span>}
        {session.feedback && (
          <span className="score" title={`The answer to: how likely are you to recommend us? Given in ${session.feedback.app}.`}>
            <small>Feedback</small> <Badge tone={NPS_TONE[npsKind(session.feedback.score)]}>{session.feedback.score} · {npsKind(session.feedback.score)}</Badge>
          </span>
        )}
        {session.feedback?.comment && <span className="meta-chip fb-quote" title="Their comment"><small>said</small> “{session.feedback.comment}”</span>}
        {live && <span className="live">● live</span>}
      </div>
    </header>
  );
}
