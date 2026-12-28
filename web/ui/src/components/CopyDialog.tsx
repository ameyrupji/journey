import { useEffect, useState } from 'react';
import { ApiError } from '../api/client';

/**
 * "Copy to another environment": a small confirmation (role=alertdialog, like the other questions these pages ask) that names the item, lets an admin pick
 * one of the app's OTHER environments, says whether something is already there and will be replaced, and does the copy when asked. The page supplies how to
 * look in the other environment (`exists`) and how to write there (`copy`): the copy is the normal PUT or POST of the item, so nothing new is needed on
 * the server, and a refusal (a flag under test, a bad document) is shown as the server worded it.
 */
export function CopyDialog({
  name,
  from,
  environments,
  exists,
  replaceText,
  newText,
  activateLabel,
  onCopy,
  onCancel,
}: {
  /** What is copied, as the person knows it ("Place order button", "the active configuration"). */
  name: string;
  from: string;
  /** The other environments of the app: where it can go. */
  environments: string[];
  /** Whether the item is already in that environment (false when it is not, or cannot be read). */
  exists: (env: string) => Promise<boolean>;
  /** What happens when it is already there / when it is not. */
  replaceText: string;
  newText: string;
  /** A choice the copy offers (the configuration: "Make it active there"), unticked at first, given to `onCopy`. */
  activateLabel?: string;
  /** Does the copy; throws what went wrong. Resolves once it is saved. */
  onCopy: (env: string, activate: boolean) => Promise<void>;
  onCancel: () => void;
}) {
  const [to, setTo] = useState(environments[0] ?? '');
  const [there, setThere] = useState<boolean | undefined>();
  const [activate, setActivate] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    setThere(undefined);
    if (to) exists(to).then((v) => live && setThere(v)).catch(() => live && setThere(false));
    return () => {
      live = false;
    };
    // `exists` is a new function on every render of the page: the pick is what matters
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [to]);
  const go = async () => {
    setBusy(true);
    setError('');
    try {
      await onCopy(to, activate);
    } catch (e) {
      setError(e instanceof ApiError || e instanceof Error ? e.message : 'Could not copy it.');
      setBusy(false);
    }
  };
  return (
    <div className="panel cfg-confirm copy-dialog" role="alertdialog" aria-label={`Copy ${name} to another environment`}>
      <p className="small"><b>Copy {name} from {from} to another environment</b></p>
      <label>Copy to
        <select value={to} onChange={(e) => setTo(e.target.value)} aria-label="Copy to">
          {environments.map((e) => <option key={e} value={e}>{e}</option>)}
        </select>
      </label>
      <p className="small" role="status">{there === undefined ? 'Looking in that environment…' : there ? replaceText.replace('{env}', to) : newText.replace('{env}', to)}</p>
      {activateLabel && <label className="inline"><input type="checkbox" checked={activate} onChange={(e) => setActivate(e.target.checked)} /> {activateLabel}</label>}
      {error && <p className="error small" role="alert">{error}</p>}
      <div className="actions">
        <button type="button" className="primary" disabled={busy || !to || there === undefined} onClick={() => void go()}>{busy ? 'Copying…' : 'Copy'}</button>{' '}
        <button type="button" className="ghost" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}
