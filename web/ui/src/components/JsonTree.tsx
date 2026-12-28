import { useState } from 'react';
import { addTo, defaultFor, getAt, isContainer, KEY_RE, kindOf, KINDS, KIND_LABEL, pathOf, removeAt, renameKey, SECRET_LIKE, setAt, type Json, type Kind, type Seg } from '../lib/appconfig';

// ---------------------------------------------------------------- the editor

const asKind = (k: Kind): Json => defaultFor(k);

function Scalarinput({ v, onChange, label }: { v: Json; onChange: (v: Json) => void; label: string }) {
  switch (kindOf(v)) {
    case 'string':
      return <input className="jt-input" value={v as string} onChange={(e) => onChange(e.target.value)} aria-label={label} />;
    case 'number':
      return <input className="jt-input jt-input-num mono" type="number" step="any" value={Number.isFinite(v as number) ? (v as number) : 0} onChange={(e) => onChange(e.target.value === '' ? 0 : Number(e.target.value))} aria-label={label} />;
    case 'boolean':
      return (
        <select className="jt-input" value={String(v)} onChange={(e) => onChange(e.target.value === 'true')} aria-label={label}>
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      );
    default:
      return <span className="muted">null</span>;
  }
}

/** Adds a key (or a list item): a name, a kind and a button. */
function AddRow({ isList, onAdd, taken }: { isList: boolean; onAdd: (key: string | undefined, kind: Kind) => void; taken: string[] }) {
  const [key, setKey] = useState('');
  const [kind, setKind] = useState<Kind>('string');
  const problem = isList ? '' : key === '' ? '' : !KEY_RE.test(key) ? 'Letters, digits, - and _ only.' : SECRET_LIKE.test(key) ? 'This looks like a secret: never store those here.' : taken.includes(key) ? 'That key is already there.' : '';
  return (
    <div className="jt-add">
      {!isList && <input className="jt-input mono" placeholder="new key" value={key} onChange={(e) => setKey(e.target.value)} aria-label="New key" aria-invalid={!!problem} />}
      <select className="jt-input" value={kind} onChange={(e) => setKind(e.target.value as Kind)} aria-label={isList ? 'Kind of the new item' : 'Kind of the new key'}>
        {KINDS.map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
      </select>
      <button type="button" className="ghost" disabled={!isList && (key === '' || !!problem)} onClick={() => { onAdd(isList ? undefined : key, kind); setKey(''); }}>{isList ? 'Add item' : 'Add key'}</button>
      {problem && <span className="error small" role="alert">{problem}</span>}
    </div>
  );
}

function EditNode({ doc, segs, onChange }: { doc: Json; segs: Seg[]; onChange: (d: Json) => void }) {
  const value = getAt(doc, segs) as Json;
  const label = pathOf(segs) || 'configuration';
  const kind = kindOf(value);
  const last = segs[segs.length - 1];
  const parentIsList = typeof last === 'number';
  const [draft, setDraft] = useState<string | undefined>();
  const keyProblem = draft !== undefined && draft !== last && (!KEY_RE.test(draft) ? 'Letters, digits, - and _ only.' : SECRET_LIKE.test(draft) ? 'This looks like a secret.' : Object.keys(getAt(doc, segs.slice(0, -1)) as object).includes(draft) ? 'That key is already there.' : '');

  const head = (
    <div className="jt-edit-head">
      {parentIsList ? (
        <span className="jt-key">[{last as number}]</span>
      ) : (
        <input
          className="jt-input jt-key-input mono"
          value={draft ?? String(last)}
          aria-label={`Key of ${label}`}
          aria-invalid={!!keyProblem}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => { if (draft !== undefined && draft !== last && !keyProblem && draft !== '') onChange(renameKey(doc, segs, draft)); setDraft(undefined); }}
          onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') setDraft(undefined); }}
        />
      )}
      <select className="jt-input" value={kind} onChange={(e) => onChange(setAt(doc, segs, asKind(e.target.value as Kind)))} aria-label={`Kind of ${label}`}>
        {KINDS.map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
      </select>
      {!isContainer(value) && <Scalarinput v={value} onChange={(v) => onChange(setAt(doc, segs, v))} label={`Value of ${label}`} />}
      <button type="button" className="ghost jt-remove" onClick={() => onChange(removeAt(doc, segs))} aria-label={`Remove ${label}`}>Remove</button>
      {keyProblem && <span className="error small" role="alert">{keyProblem}</span>}
    </div>
  );
  if (!isContainer(value)) return <li className="jt-edit-row">{head}</li>;
  const isList = Array.isArray(value);
  const childSegs: Seg[] = isList ? (value as Json[]).map((_, i) => i) : Object.keys(value as object);
  return (
    <li className="jt-edit-row jt-edit-group">
      {head}
      <ul className="jt jt-edit">
        {childSegs.map((s) => <EditNode key={`${label}/${s}`} doc={doc} segs={[...segs, s]} onChange={onChange} />)}
      </ul>
      <AddRow isList={isList} taken={isList ? [] : Object.keys(value as object)} onAdd={(key, k) => onChange(addTo(doc, segs, key, asKind(k)))} />
    </li>
  );
}

/** The pretty editor: change values in place, rename keys, change what kind an element is, add and remove keys and list items. */
export function JsonTreeEditor({ doc, onChange }: { doc: Record<string, Json>; onChange: (d: Record<string, Json>) => void }) {
  const keys = Object.keys(doc);
  const change = (d: Json) => onChange(d as Record<string, Json>);
  return (
    <div className="jt-editor" aria-label="Configuration editor">
      <ul className="jt jt-edit">
        {keys.map((k) => <EditNode key={k} doc={doc} segs={[k]} onChange={change} />)}
      </ul>
      {keys.length === 0 && <p className="muted small">Nothing here yet. Add a key.</p>}
      <AddRow isList={false} taken={keys} onAdd={(key, kind) => change(addTo(doc, [], key, asKind(kind)))} />
    </div>
  );
}
