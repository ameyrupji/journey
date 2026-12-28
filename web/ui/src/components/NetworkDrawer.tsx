import { useState } from 'react';
import type { SessionDetail, TimelineEvent } from '../api/types';
import { canSeeDetail } from '../lib/access';
import { formatDuration } from '../lib/format';
import { buildEnvelope, callInfo, isFailed, isServerSpan } from '../lib/lanes';
import { netDetail, type KV } from '../lib/netdetail';
import type { WaterfallRow } from './ApiWaterfall';
import { Drawer } from './Drawer';

const TABS = ['Headers', 'Payload', 'Response', 'Timing', 'Backend', 'Envelope'] as const;
type Tab = (typeof TABS)[number];

function Pairs({ rows, empty }: { rows: KV; empty: string }) {
  if (rows.length === 0) return <p className="muted small">{empty}</p>;
  return (
    <dl className="kv">
      {rows.map(([k, v]) => (
        <div key={k}>
          <dt className="mono">{k}</dt>
          <dd className="mono">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function Body({ text, empty }: { text?: string; empty: string }) {
  return text ? <pre className="envelope body-pre" aria-label="Body">{text}</pre> : <p className="muted small">{empty}</p>;
}

/** The flyout for one network call: Headers, Payload, Response, Timing and the raw envelope. Detail needs access to the app. */
export interface NetworkDrawerProps {
  row: WaterfallRow;
  session: SessionDetail;
  events: TimelineEvent[];
  /** Backend spans of the same trace as this call, in time order. */
  trace: TimelineEvent[];
  /** Open the Backend tab on a span. */
  onOpenBackend: (span: TimelineEvent) => void;
  onClose: () => void;
}

export function NetworkDrawer({ row, session, events, trace, onOpenBackend, onClose }: NetworkDrawerProps) {
  const [tab, setTab] = useState<Tab>('Headers');
  const e = row.client ?? row.server ?? row.event;
  const allowed = canSeeDetail(session.detailApps, e.app);
  const d = netDetail(row.client, row.server);
  const failed = row.failed;
  const general: KV = [['Request URL', d.path ?? ''], ['Method', d.method ?? ''], ['Status', d.status === undefined ? '' : `${d.status}${d.statusText ? ` ${d.statusText}` : ''}`], ['Trace id', d.traceId ?? '']];
  const none = d.hasExtras ? 'None were captured for this call.' : 'This call was recorded without them. Update the SDK, and turn on captureBodies for bodies.';

  return (
    <Drawer
      label="Network call"
      onClose={onClose}
      title={
        <>
          <span className="method-pill mono">{d.method ?? 'GET'}</span> <span className="mono">{d.path ?? row.label}</span>
          {d.status !== undefined && <span className={`status${failed ? ' bad' : ''}`}> {d.status}{d.statusText ? ` ${d.statusText}` : ''}</span>}
        </>
      }
    >
      <div className="tabs drawer-tabs" role="tablist" aria-label="Call details">
        {TABS.map((t) => (
          <button key={t} type="button" role="tab" aria-selected={t === tab} className={t === tab ? 'on' : ''} onClick={() => setTab(t)}>{t}</button>
        ))}
      </div>
      {allowed && row.client && (
        <div className="trace-link">
          {row.server ? (
            <button type="button" className={row.failed ? '' : 'ghost'} onClick={() => onOpenBackend(row.server!)}>
              {row.failed ? 'Why did it fail? ' : ''}Go to the backend span →
            </button>
          ) : (
            <span className="muted small">No backend span joined this call (the service may not be instrumented, or you may lack access to its app).</span>
          )}
        </div>
      )}
      {!allowed ? (
        <p className="notice small"><span aria-hidden="true">🔒</span> Detail for {e.app} needs access to that app.</p>
      ) : (
        <div className="drawer-body">
          {tab === 'Headers' && (
            <>
              <h4>General</h4>
              <Pairs rows={general.filter((r) => r[1])} empty="" />
              <h4>Response headers</h4>
              <Pairs rows={d.responseHeaders} empty={none} />
              <h4>Request headers</h4>
              <Pairs rows={d.requestHeaders} empty={none} />
              <p className="muted small">Only a safe list of headers is kept. Authorization, cookies and custom headers are never captured.</p>
            </>
          )}
          {tab === 'Payload' && <Body text={d.payload} empty={d.hasExtras ? 'No request body was captured (none sent, not JSON, or captureBodies is off).' : none} />}
          {tab === 'Response' && <Body text={d.response} empty={d.hasExtras ? 'No response body was captured (not JSON, too large, or captureBodies is off).' : none} />}
          {tab === 'Timing' &&
            (d.timing.length === 0 ? (
              <p className="muted small">No timing was recorded.</p>
            ) : (
              <table className="results timing-table" aria-label="Timing">
                <tbody>
                  {d.timing.map((t) => (
                    <tr key={t.label}>
                      <th scope="row">{t.label}</th>
                      <td className="mono">{formatDuration(t.ms)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ))}
          {tab === 'Backend' &&
            (trace.length === 0 ? (
              <p className="muted small">No backend spans share this call's trace id.</p>
            ) : (
              <ul className="trace-list" aria-label="Backend spans in this trace">
                {trace.map((sp) => {
                  const i = callInfo(sp);
                  const bad = isFailed(sp, i.status);
                  return (
                    <li key={sp.spanId ?? `${sp.ts}-${sp.name}`}>
                      <button type="button" className="ghost trace-item" onClick={() => onOpenBackend(sp)}>
                        <span className="mono">{isServerSpan(sp) ? `${i.method ?? ''} ${i.path ?? sp.name}`.trim() : sp.name}</span>
                        {bad && <span className="status bad">failed</span>}
                        {sp.durationMs !== undefined && <small className="muted">{formatDuration(sp.durationMs)}</small>}
                      </button>
                    </li>
                  );
                })}
              </ul>
            ))}
          {tab === 'Envelope' && <pre className="envelope body-pre" aria-label="Event envelope JSON">{JSON.stringify(buildEnvelope(e, Math.max(0, events.indexOf(e)), session), null, 2)}</pre>}
        </div>
      )}
    </Drawer>
  );
}
