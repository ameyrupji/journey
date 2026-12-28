import { useEffect, useState } from 'react';
import { ApiError } from '../api/client';
import type { RolloutRecord } from '../api/types';
import { useAuth } from '../auth';
import { APPS } from '../lib/apps';
import { useEnvironments } from '../lib/environments';
import { ago } from '../lib/issues';
import { navigate } from '../lib/route';
import { recorderApp } from '../pages/RolloutPage';
import { RowMenu } from './RowMenu';

type Row = { env: string; rec?: RolloutRecord; error?: string };

const versionOf = (r?: { version?: string }) => r?.version || 'the SDK’s own';

/**
 * Journey Configuration > Recorder: which version of rrweb, the recorder behind session replay, records each person's sessions, for each app and
 * environment. It is a platform setting (next to Capture): a new rrweb can go to a few named people, or to a share of everyone else, before it goes to all.
 * The rules, the approval and the history are those of Version Rollout; this is the overview, and a ⋯ menu per environment opens the page that manages them.
 * Admins only, because the rules name people.
 */
export function RecorderSection() {
  const { api, claims } = useAuth();
  const admin = !!claims?.journey_admin;
  const { apps: envApps } = useEnvironments();
  const envs = [...new Set(['production', ...envApps.flatMap((a) => a.environments)])];
  const suites = APPS.filter((a) => a.available);
  const [rows, setRows] = useState<Record<string, Row[]>>({});
  const key = `${suites.map((s) => s.id).join()}|${envs.join()}`;

  useEffect(() => {
    if (!admin) return;
    const ac = new AbortController();
    void Promise.all(
      suites.map(async (s) => {
        const list: Row[] = await Promise.all(
          envs.map((env) =>
            api
              .getRollout(recorderApp(s.id), env, ac.signal)
              .then((r): Row => ({ env, rec: r.record }))
              .catch((e: unknown): Row => ({ env, error: e instanceof ApiError ? e.message : 'Could not load.' })),
          ),
        );
        return [s.id, list] as const;
      }),
    ).then((all) => {
      if (!ac.signal.aborted) setRows(Object.fromEntries(all));
    });
    return () => ac.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, admin, key]);

  return (
    <section className="panel table-card" aria-labelledby="cfg-recorder">
      <h2 id="cfg-recorder">Recorder</h2>
      <p className="muted small">
        Sessions are recorded in the browser with rrweb. Choose which version records each person&apos;s sessions, so a new one can go to a few named people, or to a share of everyone, before it goes to all.
      </p>
      {!admin ? (
        <p className="notice small" role="status"><span aria-hidden="true">🔒</span> Only admins can see or change which version records sessions.</p>
      ) : (
        suites.map((s) => (
          <div key={s.id} className="cfg-recorder-app">
            <h3>{s.name}</h3>
            <div className="table-wrap">
              <table className="results" aria-label={`Recorder versions of ${s.name}`}>
                <thead><tr><th scope="col">Environment</th><th scope="col">Everyone else</th><th scope="col">Share</th><th scope="col">Named</th><th scope="col">Status</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
                <tbody>
                  {(rows[s.id] ?? []).map(({ env, rec, error }) => {
                    const a = rec?.active;
                    const named = Object.keys(a?.users ?? {}).length;
                    const empty = !rec || rec.rev === 0;
                    return (
                      <tr key={env}>
                        <th scope="row">{env}</th>
                        {error ? (
                          <td colSpan={4} className="error small">{error}</td>
                        ) : empty ? (
                          <td colSpan={4} className="muted small">No rules: everyone is recorded with the SDK’s own rrweb.</td>
                        ) : (
                          <>
                            <td className="mono">{versionOf(a?.default)}</td>
                            <td>{a?.percent && a.percent.value > 0 ? <><b>{a.percent.value}%</b> get <span className="mono">{versionOf(a.percent)}</span></> : <span className="muted">none</span>}</td>
                            <td>{named > 0 ? `${named} ${named === 1 ? 'person' : 'people'}` : <span className="muted">nobody</span>}</td>
                            <td>
                              {rec?.pending ? <span className="badge tone-warn" title={`Proposed by ${rec.pending.by} ${ago(rec.pending.at)}`}>Waiting for approval</span> : <span className="badge tone-good">In force</span>}
                            </td>
                          </>
                        )}
                        <td className="actions-cell">
                          <RowMenu label={`${s.name} ${env}`} items={[{ id: 'manage', label: 'Manage rollout', onSelect: () => navigate(`/configuration/recorder?app=${encodeURIComponent(s.id)}&env=${encodeURIComponent(env)}`) }]} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        ))
      )}
    </section>
  );
}
