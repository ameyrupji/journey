import { useEffect, useMemo, useState } from 'react';
import { ApiError } from '../api/client';
import type { CatalogFields, CatalogService } from '../api/types';
import { useAuth } from '../auth';
import { isEmail, isMapped } from '../lib/catalog';
import { CREATE_PATH, navigate } from '../lib/route';
import { RowMenu } from '../components/RowMenu';
import { useCatalogList } from '../lib/useCatalog';

export const LIMITS: Record<keyof CatalogFields, number> = { apiUrl: 300, appId: 64, appName: 120, team: 120, contact: 200, category: 80 };
export const COLS: Array<{ key: keyof CatalogFields; label: string }> = [
  { key: 'apiUrl', label: 'API URL' },
  { key: 'appId', label: 'App id' },
  { key: 'appName', label: 'App name' },
  { key: 'team', label: 'Team' },
  { key: 'contact', label: 'Contact' },
  { key: 'category', label: 'Category' },
];
export const EMPTY: CatalogFields = { apiUrl: '', appId: '', appName: '', team: '', contact: '', category: '' };
export const fieldsOf = (c?: CatalogService): CatalogFields => ({ apiUrl: c?.apiUrl ?? '', appId: c?.appId ?? '', appName: c?.appName ?? '', team: c?.team ?? '', contact: c?.contact ?? '', category: c?.category ?? '' });
export const SERVICE_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const URL_RE = /^(\/(?!\/)|https?:\/\/[^\s/]+)\S*$/;

/** What is wrong with a service and its fields, or '' when it can be saved. */
export function serviceProblem(service: string, fields: CatalogFields): string {
  if (!SERVICE_RE.test(service)) return 'A service name is 1 to 128 letters, digits, dots, dashes, underscores or colons.';
  if (!fields.appId.trim() && !fields.appName.trim()) return 'Give the app an id or a name.';
  if (fields.apiUrl.trim() && !URL_RE.test(fields.apiUrl.trim())) return 'The API URL is a path starting with / or an http(s) URL.';
  return '';
}

/**
 * The form of a service of the API catalog: its name and who owns it. The same form adds one (`#/catalog/new`) and changes one (`#/catalog/edit`),
 * where the service name is fixed.
 */
export function ServiceForm({ initialService, initialFields, editing = false, onSaved, onCancel }: { initialService: string; initialFields?: CatalogFields; editing?: boolean; onSaved: (service: string) => void; onCancel: () => void }) {
  const { api } = useAuth();
  const [service, setService] = useState(initialService);
  const [fields, setFields] = useState<CatalogFields>(initialFields ?? EMPTY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const problem = serviceProblem(service.trim(), fields);
  const save = async () => {
    setBusy(true);
    setError('');
    try {
      const clean = Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.trim()])) as unknown as CatalogFields;
      await api.putOverride(service.trim(), clean);
      onSaved(service.trim());
    } catch (e) {
      setError(e instanceof ApiError || e instanceof Error ? e.message : 'Could not save the service.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="panel flag-form" aria-label={editing ? 'Edit service' : 'New service'} onSubmit={(e) => { e.preventDefault(); if (!problem && !busy) void save(); }}>
      <h2>{editing ? <>Edit <span className="mono">{service}</span></> : 'New service'}</h2>
      <div className="form-grid">
        <label>Service name<input className="mono" value={service} disabled={editing} maxLength={128} autoComplete="off" placeholder="checkout-api" onChange={(e) => setService(e.target.value)} /></label>
        {COLS.map((c) => (
          <label key={c.key}>{c.label}
            <input value={fields[c.key]} maxLength={LIMITS[c.key]} autoComplete="off" list={c.key === 'team' ? 'cat-teams' : c.key === 'category' ? 'cat-categories' : undefined} onChange={(e) => setFields((f) => ({ ...f, [c.key]: e.target.value }))} />
          </label>
        ))}
      </div>
      {problem && service !== '' && <p className="error small" role="alert">{problem}</p>}
      {error && <p className="error small" role="alert">{error}</p>}
      <div className="actions">
        <button type="submit" className="primary" disabled={!!problem || busy}>{busy ? 'Saving…' : editing ? 'Save changes' : 'Add service'}</button>
        <button type="button" className="ghost" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

/**
 * The page that changes one service of the API catalog (`#/catalog/edit?service=`), like the page that adds one: a back link, the form with the service's
 * current values, and back to the grid with a note. Also where an old link (`#/catalog?service=`) lands for a service that is in the catalog.
 */
export function CatalogEditPage({ params }: { params: URLSearchParams }) {
  const { api, claims } = useAuth();
  const admin = !!claims?.journey_admin;
  const { list, loading, failed } = useCatalogList(api);
  const wanted = params.get('service') ?? '';
  const found = list.find((s) => s.service.toLowerCase() === wanted.toLowerCase());
  const optionsOf = (pick: (s: CatalogService) => string | undefined) => [...new Set(list.map(pick).filter((x): x is string => !!x))].sort((a, b) => a.localeCompare(b));
  return (
    <div className="new-page">
      <p className="small"><a href="#/catalog">← API catalog</a></p>
      <div className="catalog-head">
        <div>
          <h1>Edit Service</h1>
          <p className="muted small">Which app, team and category owns the service. For display only: it never changes who can see a span.</p>
        </div>
      </div>
      {failed && <p className="notice" role="alert">The API catalog could not be loaded.</p>}
      {!admin ? (
        <p className="notice small" role="status"><span aria-hidden="true">🔒</span> Only admins can change the API catalog.</p>
      ) : loading ? (
        <p className="muted">Loading…</p>
      ) : !found ? (
        !failed && <p className="muted">There is no service “{wanted}” in the catalog. <a href={`#${CREATE_PATH.service}?service=${encodeURIComponent(wanted)}`}>Add it</a> or <a href="#/catalog">go back to the catalog</a>.</p>
      ) : (
        <>
          <datalist id="cat-teams">{optionsOf((s) => s.team).map((t) => <option key={t} value={t} />)}</datalist>
          <datalist id="cat-categories">{optionsOf((s) => s.category).map((t) => <option key={t} value={t} />)}</datalist>
          <ServiceForm key={found.service} editing initialService={found.service} initialFields={fieldsOf(found)} onCancel={() => navigate('/catalog')} onSaved={(service) => navigate(`/catalog?edited=${encodeURIComponent(service)}`)} />
        </>
      )}
    </div>
  );
}

/** Every backend service the catalog knows, as a grid. Admins change a service on its own page; everyone signed in can read it. */
export function CatalogPage({ params }: { params: URLSearchParams }) {
  const { api, claims } = useAuth();
  const admin = !!claims?.journey_admin;
  const { list, loading, failed, reload } = useCatalogList(api);
  const [q, setQ] = useState('');
  const [team, setTeam] = useState('');
  const [category, setCategory] = useState('');
  const [only, setOnly] = useState<'' | 'unmapped'>('');
  // A new service, and changing one, have pages of their own. This is the service whose mapping is being reset (asking first).
  const [confirming, setConfirming] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const edited = params.get('edited');
  const [note, setNote] = useState(edited ? `Saved ${edited}.` : '');

  // An old link (#/catalog?service=x), for example from the Backend view, opens that service on its page: to change it, or to add it when it is not in the catalog yet.
  const wanted = params.get('service') ?? '';
  useEffect(() => {
    if (!admin || !wanted || loading) return;
    const c = list.find((s) => s.service.toLowerCase() === wanted.toLowerCase());
    navigate(c ? `/catalog/edit?service=${encodeURIComponent(c.service)}` : `${CREATE_PATH.service}?service=${encodeURIComponent(wanted)}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted, admin, loading]);

  const options = useMemo(() => {
    const uniq = (xs: Array<string | undefined>) => [...new Set(xs.filter((x): x is string => !!x))].sort((a, b) => a.localeCompare(b));
    return { teams: uniq(list.map((s) => s.team)), categories: uniq(list.map((s) => s.category)) };
  }, [list]);

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return list
      .filter((s) => (team ? s.team === team : true) && (category ? s.category === category : true) && (only === 'unmapped' ? !isMapped(s) : true))
      .filter((s) => !needle || [s.service, s.apiUrl, s.appId, s.appName, s.team, s.contact, s.category].some((v) => v?.toLowerCase().includes(needle)))
      .sort((a, b) => a.service.localeCompare(b.service));
  }, [list, q, team, category, only]);

  const reset = async (service: string) => {
    setBusy(true);
    setConfirming('');
    setError('');
    setNote('');
    try {
      await api.deleteOverride(service);
      await reload();
      setNote(`Reset ${service}.`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="catalog-page">
      <div className="catalog-head">
        <div>
          <h1>API Catalog</h1>
          <p className="muted small">Which app, team and category owns each backend service. For display only: it never changes who can see a span.</p>
        </div>
        {admin && <a className="btn primary" href={`#${CREATE_PATH.service}`}>Add service</a>}
      </div>

      <div className="filters-bar" role="search" aria-label="Catalog filters">
        <label className="grow">
          Search
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Service, URL, app, team, contact…" autoComplete="off" />
        </label>
        <label>
          Team
          <select value={team} onChange={(e) => setTeam(e.target.value)} aria-label="Filter by team">
            <option value="">All teams</option>
            {options.teams.map((t) => <option key={t}>{t}</option>)}
          </select>
        </label>
        <label>
          Category
          <select value={category} onChange={(e) => setCategory(e.target.value)} aria-label="Filter by category">
            <option value="">All categories</option>
            {options.categories.map((c) => <option key={c}>{c}</option>)}
          </select>
        </label>
        <label>
          Show
          <select value={only} onChange={(e) => setOnly(e.target.value as '' | 'unmapped')} aria-label="Filter by mapping">
            <option value="">All services</option>
            <option value="unmapped">Without an app</option>
          </select>
        </label>
      </div>

      {failed && <p className="notice" role="alert">The API catalog could not be loaded.</p>}
      {error && <p className="notice" role="alert">{error}</p>}
      {note && <p role="status" className="small">{note}</p>}
      <datalist id="cat-teams">{options.teams.map((t) => <option key={t} value={t} />)}</datalist>
      <datalist id="cat-categories">{options.categories.map((c) => <option key={c} value={c} />)}</datalist>

      <div className="panel">
        <div className="table-wrap">
        <table className="results catalog-grid" aria-label="API catalog">
          <thead>
            <tr>
              <th scope="col">Service</th>
              {COLS.map((c) => <th key={c.key} scope="col">{c.label}</th>)}
              <th scope="col">Source</th>
              {admin && <th scope="col"><span className="sr-only">Actions</span></th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={s.service} className={isMapped(s) ? '' : 'is-unmapped'}>
                <th scope="row" className="mono">{s.service}</th>
                {COLS.map((c) => (
                  <td key={c.key}>
                    {c.key === 'apiUrl' ? <span className="mono">{s.apiUrl}</span> : c.key === 'contact' && s.contact && isEmail(s.contact) ? <a href={`mailto:${s.contact}`}>{s.contact}</a> : (s[c.key] ?? '')}
                  </td>
                ))}
                <td className="small muted">
                  {!isMapped(s) ? 'No app' : s.imported ? (s.overridden.length ? `Imported, edited: ${s.overridden.join(', ')}` : 'Imported') : 'Added by hand'}
                  {s.updatedBy && s.overridden.length > 0 && <> by {s.updatedBy}</>}
                </td>
                {admin && (
                  <td className="cat-actions">
                    {confirming === s.service ? (
                      <span role="alertdialog" aria-label={`${s.imported ? 'Reset' : 'Remove the mapping of'} ${s.service}?`}>
                        <button type="button" className="danger" disabled={busy} onClick={() => void reset(s.service)}>{s.imported ? 'Reset it' : 'Remove it'}</button>{' '}
                        <button type="button" className="ghost" onClick={() => setConfirming('')}>Keep</button>
                      </span>
                    ) : (
                      <>
                        <a className="cat-edit" href={`#/catalog/edit?service=${encodeURIComponent(s.service)}`} aria-label={`Edit ${s.service}`}>Edit</a>
                        {s.overridden.length > 0 && (
                          <RowMenu label={s.service} items={[{ id: 'reset', label: s.imported ? 'Reset to imported' : 'Remove mapping', danger: true, onSelect: () => setConfirming(s.service) }]} />
                        )}
                      </>
                    )}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
        </div>
        {!loading && rows.length === 0 && (
          <p className="muted">{list.length === 0 ? 'The catalog is empty. Import it, or add a service.' : 'No services match these filters.'}</p>
        )}
      </div>
    </div>
  );
}
