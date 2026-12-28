import { useCallback, useEffect, useState } from 'react';
import type { QueryApi } from '../api/client';
import type { CatalogService } from '../api/types';
import { indexCatalog, type CatalogIndex } from './catalog';

export interface CatalogState {
  index?: CatalogIndex;
  loading: boolean;
  /** The catalog could not be loaded. The session still works; spans just show no app. */
  failed: boolean;
  /** Load the catalog again (after an edit). The old catalog stays on screen until the new one arrives. */
  reload: () => void;
}

/** Loads the API catalog once. A failure is not fatal: the Backend view works without it. */
export function useCatalog(api: QueryApi): CatalogState {
  const [state, setState] = useState<Omit<CatalogState, 'reload'>>({ loading: true, failed: false });
  const [n, setN] = useState(0);
  useEffect(() => {
    const ac = new AbortController();
    api
      .getCatalog(ac.signal)
      .then((list) => setState({ index: indexCatalog(list), loading: false, failed: false }))
      .catch((e: unknown) => {
        if ((e as Error).name !== 'AbortError') setState((s) => ({ ...s, loading: false, failed: true }));
      });
    return () => ac.abort();
  }, [api, n]);
  const reload = useCallback(() => setN((x) => x + 1), []);
  return { ...state, reload };
}

export interface CatalogListState {
  list: CatalogService[];
  loading: boolean;
  failed: boolean;
  /** Load the list again; resolves when the new list is in. */
  reload: () => Promise<void>;
}

/** The raw catalog rows, for the API catalog page. */
export function useCatalogList(api: QueryApi): CatalogListState {
  const [s, setS] = useState({ list: [] as CatalogService[], loading: true, failed: false });
  const load = useCallback(
    (signal?: AbortSignal) =>
      api.getCatalog(signal).then(
        (list) => setS({ list, loading: false, failed: false }),
        (e: unknown) => {
          if ((e as Error).name !== 'AbortError') setS((x) => ({ ...x, loading: false, failed: true }));
        },
      ),
    [api],
  );
  useEffect(() => {
    const ac = new AbortController();
    void load(ac.signal);
    return () => ac.abort();
  }, [load]);
  return { ...s, reload: () => load() };
}
