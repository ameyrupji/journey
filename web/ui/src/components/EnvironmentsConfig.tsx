import { useEffect, useState } from 'react';
import { ApiError } from '../api/client';
import type { EnvironmentsResponse } from '../api/types';
import { useAuth } from '../auth';
import { useEnvironments } from '../lib/environments';
import { MICRO_APPS } from '../lib/issues';
import { RowMenu, type RowMenuItem } from './RowMenu';
import { useMicroAppState } from '../lib/microapp';

/**
 * The Environments section of Journey configuration, for the micro app picked in the left menu (the first one when all are shown): the order of its environments from production (the highest) down to
 * the lowest. The pages show the highest by default. An environment appears here when an app reports it; one that has not reported yet can be
 * added by name. A move is saved at once. A name no data has come from (a typo) can be removed.
 */
export function EnvironmentsConfig() {
  const { api } = useAuth();
  const { reload } = useEnvironments();
  const [data, setData] = useState<EnvironmentsResponse | undefined>();
  const [message, setMessage] = useState<{ text: string; ok: boolean } | undefined>();
  const [busy, setBusy] = useState(false);
  const { app: menuApp } = useMicroAppState();
  const addApp = menuApp || MICRO_APPS[0]!; // the section follows the micro app picked in the menu
  const [name, setName] = useState('');
  const [removing, setRemoving] = useState('');

  useEffect(() => {
    const ac = new AbortController();
    api
      .getEnvironments(ac.signal)
      .then(setData)
      .catch((e: unknown) => {
        if ((e as Error).name !== 'AbortError') setMessage({ text: e instanceof ApiError ? e.message : 'Could not load the environments.', ok: false });
      });
    return () => ac.abort();
  }, [api]);

  const apps = MICRO_APPS.filter((a) => a === addApp && data?.apps[a]);
  const canEdit = !!data?.canEdit;

  const save = async (app: string, list: string[], text: string) => {
    setBusy(true);
    setMessage(undefined);
    try {
      setData(await api.putEnvironments(app, list));
      setMessage({ text, ok: true });
      reload();
    } catch (e) {
      setMessage({ text: e instanceof ApiError ? e.message : 'Could not save the order.', ok: false });
    } finally {
      setBusy(false);
    }
  };
  const move = (app: string, i: number, by: -1 | 1) => {
    const list = [...data!.apps[app]!.environments];
    const [e] = list.splice(i, 1);
    list.splice(i + by, 0, e!);
    void save(app, list, `Saved the order for ${app}: ${list.join(' › ')}. ${list[0]} is now the one shown first.`);
  };
  const remove = (app: string, e: string) => {
    setRemoving('');
    void save(app, data!.apps[app]!.environments.filter((x) => x !== e), `Removed ${e} from ${app}.`);
  };
  const valid = /^[a-z0-9][a-z0-9._-]{0,31}$/.test(name);
  const add = () => {
    const list = data!.apps[addApp]?.environments ?? [];
    if (list.includes(name)) {
      setMessage({ text: `${addApp} already has ${name}.`, ok: false });
      return;
    }
    void save(addApp, [...list, name], `Added ${name} to ${addApp}, below ${list[list.length - 1] ?? 'the others'}. Move it up to rank it higher.`).then(() => setName(''));
  };

  return (
    <section className="panel table-card" aria-labelledby="cfg-envs">
      <h2 id="cfg-envs">Environments</h2>
      <p className="muted small">The order of the environments of the micro app picked in the menu, from production (the highest) down to the lowest. A page shows one environment of an app at a time, the highest unless someone picks another.</p>
      {!data ? (
        <p className="muted pad">{message ? '' : 'Loading…'}</p>
      ) : apps.length === 0 ? (
        <p className="muted pad">This micro app has not reported an environment yet. Set the <code>environment</code> option of the SDK (<code>production</code>, <code>staging</code> …) and it appears here.</p>
      ) : (
        <ul className="cfg-list">
          {apps.map((app) => {
            const { environments, saved, seen } = data.apps[app]!;
            const menu = (e: string, i: number): RowMenuItem[] => [
              ...(i > 0 ? [{ id: 'up', label: 'Move up', onSelect: () => move(app, i, -1) }] : []),
              ...(i < environments.length - 1 ? [{ id: 'down', label: 'Move down', onSelect: () => move(app, i, 1) }] : []),
              ...(!seen.includes(e) ? [{ id: 'remove', label: 'Remove', danger: true, onSelect: () => setRemoving(`${app}:${e}`) }] : []), // one the data shows would come back
            ];
            return (
              <li key={app} className="cfg-row" aria-label={`Environments of ${app}`}>
                {saved.length === 0 && <span className="badge tone-muted">Order not set: by name, production first</span>}
                <ol className="env-list">
                  {environments.map((e, i) => (
                    <li key={e}>
                      <span className="env-rank" aria-hidden="true">{i + 1}</span>
                      <span className="envo-name">{e}</span>
                      {i === 0 && <span className="badge tone-good">Highest: shown first</span>}
                      {canEdit && <RowMenu label={`${e} of ${app}`} items={menu(e, i)} />}
                      {removing === `${app}:${e}` && (
                        <div className="cfg-confirm" role="alertdialog" aria-label={`Remove ${e}?`}>
                          <p className="small"><b>Remove {e} from {app}?</b> No data has come from it. If {app} reports it later it appears again, at the bottom.</p>
                          <div className="actions"><button type="button" className="danger" disabled={busy} onClick={() => remove(app, e)}>Remove</button> <button type="button" className="ghost" onClick={() => setRemoving('')}>Keep</button></div>
                        </div>
                      )}
                    </li>
                  ))}
                </ol>
              </li>
            );
          })}
        </ul>
      )}
      {data && canEdit && (
        <form className="env-add" aria-label="Add an environment" onSubmit={(e) => { e.preventDefault(); if (valid && !busy) add(); }}>
          <label>New environment<input value={name} placeholder="for example uat" maxLength={32} onChange={(e) => setName(e.target.value.toLowerCase())} /></label>
          <button type="submit" disabled={!valid || busy} title={valid ? undefined : 'A short name of letters, digits, . _ or -'}>Add environment</button>
        </form>
      )}
      {data && !canEdit && <p className="notice small" role="status"><span aria-hidden="true">🔒</span> Only admins can change the order.</p>}
      {message && <p role={message.ok ? 'status' : 'alert'} className={message.ok ? 'small' : 'error small'}>{message.text}</p>}
    </section>
  );
}
