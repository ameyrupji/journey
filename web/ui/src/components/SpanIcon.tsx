import type { ReactNode } from 'react';
import type { TimelineEvent } from '../api/types';
import { isServerSpan } from '../lib/lanes';

export type SpanKind = 'db' | 'http' | 'cache' | 'log' | 'work';

/** What a backend span is doing, from its name and attributes: a database call, an HTTP request or API call, a cache lookup. */
export function spanKind(e: TimelineEvent): SpanKind {
  const a = e.attrs ?? {};
  const name = e.name.toLowerCase();
  if (a['db.system'] || /^(db|sql|mongo|redis-query)[.\s_:-]/.test(name)) return 'db';
  if (/^cache[.\s_:-]/.test(name)) return 'cache';
  if (isServerSpan(e) || a['span.kind'] === 'client' || a['http.method'] || a['http.request.method'] || /^(get|post|put|patch|delete|head|options) /.test(name)) return 'http';
  if (e.type === 'log') return 'log';
  return 'work';
}

const PATHS: Record<SpanKind, ReactNode> = {
  db: (
    <>
      <ellipse cx="12" cy="5.5" rx="7" ry="3" />
      <path d="M5 5.5v13c0 1.7 3.1 3 7 3s7-1.3 7-3v-13M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3" />
    </>
  ),
  http: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z" />
    </>
  ),
  cache: <path d="M13 2 4 14h7l-1 8 9-12h-7z" />,
  log: <path d="M5 4h14v16H5zM8 9h8M8 13h8M8 17h5" />,
  work: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1" />
    </>
  ),
};
const LABEL: Record<SpanKind, string> = { db: 'Database', http: 'HTTP request', cache: 'Cache', log: 'Log', work: 'Internal work' };

export function SpanIcon({ event }: { event: TimelineEvent }) {
  const kind = spanKind(event);
  return (
    <svg className={`span-icon span-icon-${kind}`} viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" role="img" aria-label={LABEL[kind]}>
      <title>{LABEL[kind]}</title>
      {PATHS[kind]}
    </svg>
  );
}
