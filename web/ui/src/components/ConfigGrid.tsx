import { useMemo, useState } from 'react';
import type { ConfigProv } from '../api/types';
import { isContainer, kindOf, KIND_LABEL, summary } from '../lib/appconfig';
import { formatDateTime } from '../lib/format';
import { ago } from '../lib/issues';

interface Row {
  path: string;
  name: string;
  depth: number;
  value: unknown;
}

const childrenOf = (value: unknown, path: string): Array<[string, unknown, string]> =>
  Array.isArray(value) ? value.map((c, i) => [`[${i}]`, c, `${path}[${i}]`]) : Object.entries(value as object).map(([k, c]) => [k, c, path ? `${path}.${k}` : k]);

/** The paths of every group and list in the document: what Expand all opens. */
function containers(value: unknown, path = ''): string[] {
  if (!isContainer(value)) return [];
  return childrenOf(value, path).flatMap(([, c, p]) => (isContainer(c) ? [p, ...containers(c, p)] : []));
}

/** The rows to show: a group's rows follow it only while it is open. */
function visibleRows(doc: Record<string, unknown>, open: Set<string>): Row[] {
  const out: Row[] = [];
  const walk = (value: unknown, path: string, depth: number) => {
    for (const [name, c, p] of childrenOf(value, path)) {
      out.push({ path: p, name, depth, value: c });
      if (isContainer(c) && open.has(p)) walk(c, p, depth + 1);
    }
  };
  walk(doc, '', 0);
  return out;
}

function Scalar({ v }: { v: unknown }) {
  const k = kindOf(v);
  return <span className={`jt-val jt-${k}`}>{k === 'string' ? `"${v as string}"` : String(v === undefined ? null : v)}</span>;
}

/** A version chip with who and when: "v2 · seed · 8 minutes ago". The full date is in the title. */
function Stamp({ version, by, at, updated = false, extra }: { version: number; by: string; at: number; updated?: boolean; extra?: string }) {
  return (
    <span title={formatDateTime(at)}>
      <span className={`jt-v${updated ? ' jt-v-upd' : ''}`}>v{version}</span> <span className="small">{by} · {ago(at)}{extra}</span>
    </span>
  );
}

/**
 * The configuration as a grid: a row for every key, with its kind and value, and groups and lists that open and close (the first level is open,
 * Expand all and Collapse all do the rest). With `audit` (admins) two more columns say which version introduced each element and which last changed it, with who and when.
 */
export function ConfigGrid({ doc, prov, audit }: { doc: Record<string, unknown>; prov?: Record<string, ConfigProv>; audit: boolean }) {
  const all = useMemo(() => containers(doc), [doc]);
  const [open, setOpen] = useState<Set<string>>(() => new Set(Object.keys(doc).filter((k) => isContainer(doc[k]))));
  const rows = useMemo(() => visibleRows(doc, open), [doc, open]);
  const toggle = (path: string) =>
    setOpen((cur) => {
      const next = new Set(cur);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  if (Object.keys(doc).length === 0) return <p className="muted">The configuration is empty: {'{}'}</p>;
  return (
    <div className="cfg-grid-wrap">
      {all.length > 0 && (
        <div className="cfg-grid-tools">
          <span className="muted small">{all.length} {all.length === 1 ? 'group or list' : 'groups and lists'}</span>
          <div className="actions">
            <button type="button" className="ghost" onClick={() => setOpen(new Set(all))} disabled={open.size === all.length}>Expand all</button>
            <button type="button" className="ghost" onClick={() => setOpen(new Set())} disabled={open.size === 0}>Collapse all</button>
          </div>
        </div>
      )}
      <div className="table-wrap">
        <table className="results cfg-grid" aria-label={audit ? 'Configuration with who changed what and when' : 'Configuration'}>
          <thead>
            <tr>
              <th scope="col">Key</th>
              <th scope="col">Kind</th>
              <th scope="col">Value</th>
              {audit && <th scope="col" title="The version that added it, and who and when">Introduced</th>}
              {audit && <th scope="col" title="The last version that changed it, and who and when">Last changed</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const group = isContainer(r.value);
              const isOpen = group && open.has(r.path);
              const p = audit ? prov?.[r.path] : undefined;
              const changed = !!p && (p.updatedIn !== p.introducedIn || p.updates > 0);
              return (
                <tr key={r.path} data-path={r.path} className={group ? 'cfg-group-row' : undefined}>
                  <th scope="row" className="cfg-key-cell">
                    <span className="cfg-key" style={{ paddingLeft: r.depth * 20 }}>
                      {group ? (
                        <button type="button" className="cfg-toggle" aria-expanded={isOpen} aria-label={`${isOpen ? 'Collapse' : 'Expand'} ${r.path}`} onClick={() => toggle(r.path)}>
                          <span aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
                        </button>
                      ) : (
                        <span className="cfg-toggle-gap" aria-hidden="true" />
                      )}
                      <span className="jt-key">{r.name}</span>
                    </span>
                  </th>
                  <td className="muted small">{KIND_LABEL[kindOf(r.value)]}</td>
                  <td>{group ? <span className="muted small">{summary(r.value)}</span> : <Scalar v={r.value} />}</td>
                  {audit && <td>{p ? <Stamp version={p.introducedIn} by={p.introducedBy} at={p.introducedAt} /> : <span className="muted">—</span>}</td>}
                  {audit && <td>{p && changed ? <Stamp version={p.updatedIn} by={p.updatedBy} at={p.updatedAt} updated extra={p.updates > 1 ? ` (${p.updates} changes)` : ''} /> : <span className="muted" title="Not changed since it was added">—</span>}</td>}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
