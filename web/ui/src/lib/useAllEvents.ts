import { useEffect, useState } from 'react';
import type { QueryApi } from '../api/client';
import type { TimelineEvent } from '../api/types';

const PAGE = 200; // server maximum
const MAX_PAGES = 30; // 6,000 events; beyond that the charts say so

export interface AllEvents {
  events: TimelineEvent[];
  loading: boolean;
  truncated: boolean;
  error?: string;
}

/** Loads every timeline page for a session so the charts can show the whole journey. */
export function useAllEvents(api: QueryApi, sessionId: string): AllEvents {
  const [state, setState] = useState<AllEvents>({ events: [], loading: true, truncated: false });

  useEffect(() => {
    const ac = new AbortController();
    setState({ events: [], loading: true, truncated: false });
    (async () => {
      const all: TimelineEvent[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const r = await api.getTimeline(sessionId, { cursor, limit: PAGE }, ac.signal);
        all.push(...r.events);
        cursor = r.nextCursor;
        if (!cursor) break;
      }
      if (!ac.signal.aborted) setState({ events: all, loading: false, truncated: Boolean(cursor) });
    })().catch((e: unknown) => {
      if ((e as Error).name !== 'AbortError') setState({ events: [], loading: false, truncated: false, error: 'Could not load the charts.' });
    });
    return () => ac.abort();
  }, [api, sessionId]);

  return state;
}
