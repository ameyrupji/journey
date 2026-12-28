import { useMicroApp } from '../lib/microapp';
import { useEffect, useState } from 'react';
import { ApiError } from '../api/client';
import type { LayerRow } from '../api/types';
import { useAuth } from '../auth';
import { KEY_RE, slugify, STATUS_TEXT, STATUS_TONE } from '../lib/experiments';
import { CREATE_PATH, navigate } from '../lib/route';
import { RowMenu } from '../components/RowMenu';

/** How a layer's 100% is shared: a segment for each experiment (running ones are solid), and what is still free. */
function Allocation({ layer }: { layer: LayerRow }) {
  const running = layer.experiments.filter((e) => e.status === 'running');
  return (
    <div>
      <div className="alloc" role="img" aria-label={`${layer.used}% of the layer is used by running experiments, ${100 - layer.used}% is free`}>
        {running.map((e) => (
          <span key={e.id} className="alloc-seg" style={{ left: `${e.layerStart / 100}%`, width: `${e.traffic}%` }} title={`${e.name}: ${e.traffic}%`}>
            {e.traffic >= 12 ? `${e.traffic}%` : ''}
          </span>
        ))}
      </div>
      <p className="small muted alloc-legend">{layer.used}% used · {100 - layer.used}% free</p>
    </div>
  );
}

/** The form of a new layer. It has its own page (`#/layers/new`), so the list holds no form. */
export function LayerForm({ app, onCreated, onCancel }: { app: string; onCreated: (l: { id: string; name: string }) => void; onCancel: () => void }) {
  const { api } = useAuth();
  const [name, setName] = useState('');
  const [id, setId] = useState('');
  const [idTouched, setIdTouched] = useState(false);
  const [description, setDescription] = useState('');
  const [error, setError] = useState('');
  const problem = !name.trim() ? 'Give the layer a name.' : !KEY_RE.test(id) ? 'The id is lower case letters, digits, - and _.' : '';
  const create = async () => {
    setError('');
    try {
      await api.putLayer({ app, id, name: name.trim(), description: description.trim() });
      onCreated({ id, name: name.trim() });
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not save the layer.');
    }
  };
  return (
    <form className="panel flag-form" aria-label="New layer" onSubmit={(e) => { e.preventDefault(); if (!problem) void create(); }}>
      <h2>New layer in {app}</h2>
      <div className="form-grid">
        <label>Name<input value={name} maxLength={80} placeholder="Checkout page" onChange={(e) => { setName(e.target.value); if (!idTouched) setId(slugify(e.target.value)); }} /></label>
        <label>Id<input className="mono" value={id} onChange={(e) => { setIdTouched(true); setId(e.target.value); }} /></label>
        <label className="wide">Description<input value={description} maxLength={400} onChange={(e) => setDescription(e.target.value)} placeholder="Which tests belong here" /></label>
      </div>
      {problem && name !== '' && <p className="error small" role="alert">{problem}</p>}
      {error && <p className="error small" role="alert">{error}</p>}
      <div className="actions">
        <button type="submit" className="primary" disabled={!!problem}>Create layer</button>
        <button type="button" className="ghost" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

/**
 * Changing an existing layer: its name and description. The id stays as it is (experiments refer to the layer by it). This is the form of the edit
 * page (`#/layers/edit`), as `LayerForm` is the form of the new-layer page.
 */
function LayerEditForm({ app, layer, onSaved, onCancel }: { app: string; layer: LayerRow; onSaved: (name: string) => void; onCancel: () => void }) {
  const { api } = useAuth();
  const [name, setName] = useState(layer.name);
  const [description, setDescription] = useState(layer.description ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const changed = name.trim() !== layer.name || description.trim() !== (layer.description ?? '');
  const problem = !name.trim() ? 'Give the layer a name.' : '';
  const save = async () => {
    setError('');
    setBusy(true);
    try {
      await api.putLayer({ app, id: layer.id, name: name.trim(), description: description.trim() });
      onSaved(name.trim());
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not save the layer.');
      setBusy(false);
    }
  };
  return (
    <form className="panel flag-form" aria-label="Edit layer" onSubmit={(e) => { e.preventDefault(); if (!problem && changed && !busy) void save(); }}>
      <h2>{layer.name} <span className="mono muted small">{layer.id}</span></h2>
      <div className="form-grid top">
        <label>Name<input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} autoFocus /></label>
        <div>
          <span className="small">Id</span>
          <p className="mono small">{layer.id}</p>
          <p className="muted small">It cannot change: experiments refer to the layer by it.</p>
        </div>
        <label className="wide">Description<input value={description} maxLength={400} onChange={(e) => setDescription(e.target.value)} placeholder="Which tests belong here" /></label>
      </div>
      {problem && <p className="error small" role="alert">{problem}</p>}
      {error && <p className="error small" role="alert">{error}</p>}
      <div className="actions">
        <button type="submit" className="primary" disabled={!!problem || !changed || busy}>{busy ? 'Saving…' : 'Save changes'}</button>
        <button type="button" className="ghost" onClick={onCancel}>Cancel</button>
        {!changed && !problem && <span className="muted small">Nothing changed yet.</span>}
      </div>
    </form>
  );
}

/**
 * The page that changes one layer (`#/layers/edit?app=&id=`), like the page that creates one: a back link, the form, and back to the list with a note.
 * It also says where a layer's percentages are set, because the layer has none of its own: each experiment in it takes a share of the layer.
 */
export function LayerEditPage({ params }: { params: URLSearchParams }) {
  const { api, claims } = useAuth();
  const app = useMicroApp(params, true);
  const id = params.get('id') ?? '';
  const admin = !!claims?.journey_admin;
  const [layer, setLayer] = useState<LayerRow | null | undefined>(); // undefined while it loads, null when there is no such layer
  const [error, setError] = useState('');
  const back = (query = '') => navigate(`/layers?app=${encodeURIComponent(app)}${query}`);
  useEffect(() => {
    const ac = new AbortController();
    setError('');
    setLayer(undefined);
    api
      .getLayers(app, ac.signal)
      .then((r) => setLayer(r.layers.find((l) => l.id === id) ?? null))
      .catch((e: unknown) => {
        if ((e as Error).name !== 'AbortError') setError(e instanceof ApiError ? e.message : 'Could not load the layer.');
      });
    return () => ac.abort();
  }, [api, app, id]);
  return (
    <div className="new-page">
      <p className="small"><a href={`#/layers?app=${encodeURIComponent(app)}`}>← Layers</a></p>
      <div className="catalog-head">
        <div>
          <h1>Edit Layer</h1>
          <p className="muted small">In the micro app <b>{app}</b>: the name and description of the layer.</p>
        </div>
      </div>
      {error && <p role="alert" className="error">{error}</p>}
      {!admin ? (
        <p className="notice small" role="status"><span aria-hidden="true">🔒</span> Only admins can create or change layers.</p>
      ) : layer === undefined && !error ? (
        <p className="muted">Loading…</p>
      ) : layer === null ? (
        <p className="muted">There is no layer “{id}” in {app}. <a href={`#/layers?app=${encodeURIComponent(app)}`}>Back to the layers</a>.</p>
      ) : layer ? (
        <>
          <LayerEditForm app={app} layer={layer} onCancel={() => back()} onSaved={(name) => back(`&edited=${encodeURIComponent(name)}`)} />
          <section className="panel" aria-label="Traffic in this layer">
            <h2>Traffic in this layer</h2>
            <p className="muted small">A layer has no percentage of its own: it is 100% of the sessions, and <b>each experiment in it takes a share</b> of that, set on the experiment (its Traffic, while it is a draft). Experiments in one layer never overlap.</p>
            <Allocation layer={layer} />
            {layer.experiments.length === 0 ? (
              <p className="muted small">No experiments in this layer yet. Pick the layer, and a share of it, when you <a href="#/experiments/new">create an experiment</a>.</p>
            ) : (
              <ul className="layer-exps">
                {layer.experiments.map((e) => (
                  <li key={e.id}>
                    <a href={`#/experiments/${e.id}`}>{e.name}</a> <span className={`badge ${STATUS_TONE[e.status]}`}>{STATUS_TEXT[e.status]}</span>
                    <span className="muted small"> · {e.traffic}% of the layer</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}

/**
 * Layers: groups of experiments of one micro app that cannot overlap. A session is in at most one experiment of a layer, because each
 * running experiment owns its own slice of the layer's traffic. Tests on the same page belong in one layer, so they do not disturb each other.
 */
export function LayersPage({ params }: { params: URLSearchParams }) {
  const { api } = useAuth();
  const app = useMicroApp(params, true);
  const [layers, setLayers] = useState<LayerRow[] | undefined>();
  const [canEdit, setCanEdit] = useState(false);
  const [error, setError] = useState('');
  const saved = params.get('saved');
  const edited = params.get('edited');
  const [note, setNote] = useState(saved ? `Created ${saved}.` : edited ? `Saved ${edited}.` : '');
  const [tick, setTick] = useState(0);
  const [confirming, setConfirming] = useState('');

  const setParam = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) (v ? next.set(k, v) : next.delete(k));
    navigate(`/layers?${next}`);
  };

  useEffect(() => {
    const ac = new AbortController();
    setError('');
    api
      .getLayers(app, ac.signal)
      .then((r) => {
        setLayers(r.layers);
        setCanEdit(r.canEdit);
      })
      .catch((e: unknown) => {
        if ((e as Error).name !== 'AbortError') setError(e instanceof ApiError ? e.message : 'Could not load the layers.');
      });
    return () => ac.abort();
  }, [api, app, tick]);

  const remove = async (l: LayerRow) => {
    setConfirming('');
    setError('');
    try {
      await api.deleteLayer(app, l.id);
      setNote(`Deleted ${l.name}.`);
      setTick((n) => n + 1);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not delete the layer.');
    }
  };

  return (
    <div>
      <div className="catalog-head">
        <div>
          <h1>Layers</h1>
          <p className="muted small">A layer is a group of experiments that cannot overlap. A session is in at most one experiment of a layer, so tests on the same page do not disturb each other. A layer has no percentage of its own: each experiment takes a share of it, set on the experiment.</p>
        </div>
        <div className="hm-controls">
          {canEdit && <a className="btn primary" href={`#${CREATE_PATH.layer}`}>New layer</a>}
        </div>
      </div>
      <div aria-live="polite">{error && <p role="alert" className="error">{error}</p>}{note && <p role="status" className="small">{note}</p>}</div>
      {layers && !canEdit && <p className="notice small" role="status"><span aria-hidden="true">🔒</span> Only admins can create or change layers.</p>}
      {!layers ? (
        <p className="muted">Loading…</p>
      ) : layers.length === 0 ? (
        <p className="muted pad">{app} has no layers yet.{canEdit ? ' Create one with New layer, then pick it when you create an experiment.' : ''}</p>
      ) : (
        <div className="layers-grid">
          {layers.map((l) => (
            <article key={l.id} className="card-panel has-menu" aria-label={l.name}>
              {canEdit && confirming !== l.id && (
                <div className="card-menu">
                  <RowMenu
                    label={l.name}
                    items={[
                      { id: 'edit', label: 'Edit', onSelect: () => navigate(`/layers/edit?app=${encodeURIComponent(app)}&id=${encodeURIComponent(l.id)}`) },
                      { id: 'delete', label: 'Delete', danger: true, onSelect: () => setConfirming(l.id) },
                    ]}
                  />
                </div>
              )}
              <h2>{l.name} <span className="mono muted small">{l.id}</span></h2>
              {l.description && <p className="muted small">{l.description}</p>}
              <Allocation layer={l} />
              {l.experiments.length === 0 ? (
                <p className="muted small">No experiments in this layer yet.</p>
              ) : (
                <ul className="layer-exps">
                  {l.experiments.map((e) => (
                    <li key={e.id}>
                      <a href={`#/experiments/${e.id}`}>{e.name}</a> <span className={`badge ${STATUS_TONE[e.status]}`}>{STATUS_TEXT[e.status]}</span>
                      <span className="muted small"> · flag <span className="mono">{e.flag}</span> · {e.traffic}% of the layer</span>
                    </li>
                  ))}
                </ul>
              )}
              {canEdit && confirming === l.id && (
                <div className="actions">
                  <span role="alertdialog" aria-label={`Delete ${l.name}?`}>
                    <button type="button" className="danger" onClick={() => void remove(l)}>Delete it</button>{' '}
                    <button type="button" className="ghost" onClick={() => setConfirming('')}>Keep</button>
                  </span>
                </div>
              )}
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
