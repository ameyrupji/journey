import { useRef, useState } from 'react';
import { useEnvironments } from '../lib/environments';
import { useMicroAppState } from '../lib/microapp';
import { useDismiss } from './RangePicker';

const Layers = () => (
  <svg className="tr-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
    <path d="M8 2 1.8 5.2 8 8.4l6.2-3.2L8 2Zm-6.2 6L8 11.2 14.2 8M1.8 10.8 8 14l6.2-3.2" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" strokeLinecap="round" />
  </svg>
);

/**
 * The environment shown, in the same row as the time range (left of it). With one micro app on screen it lists that app's environments, the
 * highest first; with all of them it has one line per app, since each app is in an environment of its own. Only one environment of an app
 * can be shown at a time, and until one is picked it is the highest in the list. Not shown when no app reports an environment.
 */
export function EnvPicker() {
  const { apps, selected, pick } = useEnvironments();
  const { app } = useMicroAppState();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useDismiss(open, root, () => setOpen(false));
  if (apps.length === 0) return null;
  const one = apps.find((a) => a.app === app);
  const shown = one ? [one] : apps;
  const names = new Set(shown.map((a) => selected(a.app)));
  const label = names.size === 1 ? [...names][0]! : 'per app';
  return (
    <div className="tr" ref={root}>
      <button type="button" className="tr-trigger" aria-haspopup="dialog" aria-expanded={open} aria-label={`Environment: ${label}`} title="The environment shown" onClick={() => setOpen((o) => !o)}>
        <Layers />
        <span>{label}</span>
        <span className="tr-caret" aria-hidden="true">{open ? '▴' : '▾'}</span>
      </button>
      {open && (
        <div className="tr-panel tr-panel-narrow env-panel" role="dialog" aria-label="Environment">
          {one ? (
            <div className="tr-quick" role="group" aria-label={`Environments of ${one.app}`}>
              <h3>Environment of {one.app}</h3>
              {one.environments.map((e, i) => (
                <button key={e} type="button" className={selected(one.app) === e ? 'on' : ''} aria-pressed={selected(one.app) === e} onClick={() => { pick(one.app, e); setOpen(false); }}>
                  {e}
                  {i === 0 && <span className="env-top">highest</span>}
                </button>
              ))}
            </div>
          ) : (
            <div className="env-each" role="group" aria-label="Environment of each micro app">
              <h3>Environment of each micro app</h3>
              {apps.map((a) => (
                <label key={a.app}>
                  {a.app}
                  <select value={selected(a.app)} onChange={(e) => pick(a.app, e.target.value)}>
                    {a.environments.map((e, i) => <option key={e} value={e}>{i === 0 ? `${e} (highest)` : e}</option>)}
                  </select>
                </label>
              ))}
            </div>
          )}
          <p className="tr-foot muted small">One environment at a time. The highest is the default; the order is set in Journey configuration.</p>
        </div>
      )}
    </div>
  );
}
