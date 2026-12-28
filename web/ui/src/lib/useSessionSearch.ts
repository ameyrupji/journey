import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError } from '../api/client';
import type { QueryApi } from '../api/client';
import type { SearchResult, SessionSummary } from '../api/types';
import { CHECKOUT_APP } from '../config';
import { outcomeOf } from './analytics';
import { navigate } from './route';

export type By = 'username' | 'sessionId';
const REFRESH_MS = 5000;
const dayStart = (d: string) => Date.parse(`${d}T00:00:00Z`);

/** How many sessions one request asks for: the list grows by this much each time the user asks for more. */
export const SESSIONS_PAGE = 10;

/** What a session can be asked to have. A session must have all of those chosen. */
export const SESSION_FILTERS = [
  { id: 'errors', label: 'Errors', hint: 'at least one error' },
  { id: 'clicks', label: 'Page clicks', hint: 'at least one click' },
  { id: 'feedback', label: 'Feedback', hint: 'an answer to the NPS question' },
  { id: 'rage', label: 'Rage clicks', hint: 'at least one burst of rage clicks' },
] as const;
export type SessionFilter = (typeof SESSION_FILTERS)[number]['id'];

/** The filters named in `has=` (comma separated), in the order they are shown, without repeats or names that do not exist. */
export function readHas(value: string | null): SessionFilter[] {
  const named = new Set((value ?? '').split(',').map((s) => s.trim()));
  return SESSION_FILTERS.map((f) => f.id).filter((id) => named.has(id));
}

/**
 * Sessions matching the filters in the URL (by, q, from, to, has, outcome), a page at a time: the first page loads at once and the rest only when
 * the user asks for it, so the backend never has to answer for all of them. The first page is refreshed while the page is on screen, until
 * more have been loaded (a refresh would shift what is under the pages already loaded). The URL is the source of truth, so views are shareable and survive reload.
 */
export function useSessionSearch(api: QueryApi, params: URLSearchParams, basePath: string) {
  const by = (params.get('by') === 'sessionId' ? 'sessionId' : 'username') as By;
  const q = params.get('q') ?? '';
  const from = params.get('from') ?? '';
  const to = params.get('to') ?? '';
  const outcome = params.get('outcome') ?? '';
  const has = readHas(params.get('has'));
  const hasKey = has.join(',');
  const filterKey = [by, q, from, to, hasKey].join('|');

  const [result, setResult] = useState<SearchResult | undefined>();
  const [more, setMore] = useState<SessionSummary[]>([]);
  const [cursor, setCursor] = useState<string | undefined>();
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  const keyNow = useRef(filterKey);
  keyNow.current = filterKey;
  const paged = useRef(false); // more than the first page was loaded for this search

  const setParam = (patch: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) (v ? next.set(k, v) : next.delete(k));
    navigate(`${basePath}?${next}`);
  };

  const query = useCallback(
    (extra: { cursor?: string }, signal?: AbortSignal) =>
      api.searchSessions(
        {
          ...(q ? (by === 'username' ? { username: q } : { sessionId: q }) : {}),
          ...(from ? { from: dayStart(from) } : {}),
          ...(to ? { to: dayStart(to) + 86_399_999 } : {}),
          ...(hasKey ? { has: hasKey.split(',') } : {}),
          ...(extra.cursor ? { cursor: extra.cursor } : {}),
          limit: SESSIONS_PAGE,
        },
        signal,
      ),
    [api, by, q, from, to, hasKey],
  );

  // A different search starts again from the first page.
  useEffect(() => {
    paged.current = false;
    setMore([]);
    setCursor(undefined);
    setResult(undefined);
    setTick(0);
  }, [filterKey]);

  useEffect(() => {
    const ac = new AbortController();
    if (tick === 0) setLoading(true);
    setError('');
    query({}, ac.signal)
      .then((r) => {
        setResult(r);
        if (!paged.current) setCursor(r.nextCursor);
      })
      .catch((e: unknown) => {
        if ((e as Error).name !== 'AbortError') setError(e instanceof ApiError ? e.message : 'Could not load journeys.');
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoading(false);
      });
    return () => ac.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, tick]);

  const isPaged = more.length > 0;
  useEffect(() => {
    if (isPaged) return; // more were loaded: leave them where they are
    const id = window.setInterval(() => {
      if (!document.hidden) setTick((n) => n + 1);
    }, REFRESH_MS);
    return () => window.clearInterval(id);
  }, [isPaged]);

  const loadMore = async () => {
    if (!cursor || loadingMore) return;
    const key = filterKey;
    setLoadingMore(true);
    setError('');
    try {
      const r = await query({ cursor });
      if (keyNow.current !== key) return; // the search changed while this was loading
      paged.current = true;
      setMore((cur) => {
        const seen = new Set([...(result?.sessions ?? []), ...cur].map((s) => s.sessionId));
        return [...cur, ...r.sessions.filter((s) => !seen.has(s.sessionId))];
      });
      setCursor(r.nextCursor);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not load more sessions.');
    } finally {
      setLoadingMore(false);
    }
  };

  const sessions = useMemo(
    () => [...(result?.sessions ?? []), ...more].filter((s) => !outcome || outcomeOf(s, CHECKOUT_APP) === outcome),
    [result, more, outcome],
  );
  return {
    by, q, from, to, outcome, has, result, loading, loadingMore, error, sessions, hasMore: !!cursor, loadMore,
    filtered: Boolean(q || from || to || outcome || has.length), setParam,
  };
}
