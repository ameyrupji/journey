import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useAuth } from '../auth';
import type { EnvironmentsResponse } from '../api/types';
import { setEnvParam } from './envstate';
import { MICRO_APPS } from './issues';

/**
 * Environments of the micro apps. Each app can run in several (production, staging, dev …); Journey configuration keeps them in order from
 * production down to the lowest. The page shows one environment of each app: the one picked, and until one is picked the first of the
 * list, the one closest to production. The pick is kept in the browser for the next visit.
 */

const STORE = 'journey.env';

function stored(): Record<string, string> {
  try {
    const v = JSON.parse(localStorage.getItem(STORE) ?? '{}') as unknown;
    return v && typeof v === 'object' ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
}

interface Ctx {
  /** False until the lists have been read (or could not be): pages wait for it so they do not load twice. */
  loaded: boolean;
  /** The micro apps that have environments, with their environments from the highest to the lowest. */
  apps: Array<{ app: string; environments: string[] }>;
  /** The environment shown for an app ('' when it has none). */
  selected: (app: string) => string;
  pick: (app: string, env: string) => void;
  /** Reads the lists again (after an admin changed the order). */
  reload: () => void;
  /** Changes when the picks change: a page uses it as its `key` to load again. */
  param: string;
}

const NONE: Ctx = { loaded: true, apps: [], selected: () => '', pick: () => {}, reload: () => {}, param: '' };
const EnvContext = createContext<Ctx>(NONE);

export function EnvProvider({ children }: { children: ReactNode }) {
  const { api, token } = useAuth();
  const [data, setData] = useState<EnvironmentsResponse['apps'] | undefined>();
  const [loaded, setLoaded] = useState(false);
  const [picks, setPicks] = useState(stored);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!token) return;
    const ac = new AbortController();
    api
      .getEnvironments(ac.signal)
      .then((r) => setData(r.apps ?? {}))
      .catch(() => {
        if (!ac.signal.aborted) setData({}); // an older server: no environments, nothing is narrowed
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoaded(true);
      });
    return () => ac.abort();
  }, [api, token, tick]);

  const apps = useMemo(
    () => MICRO_APPS.filter((a) => (data?.[a]?.environments.length ?? 0) > 0).map((a) => ({ app: a, environments: data![a]!.environments })),
    [data],
  );
  const selected = useCallback(
    (app: string) => {
      const list = apps.find((a) => a.app === app)?.environments ?? [];
      const p = picks[app];
      return p && list.includes(p) ? p : list[0] ?? '';
    },
    [apps, picks],
  );
  const param = useMemo(() => apps.map((a) => `${a.app}:${selected(a.app)}`).join(','), [apps, selected]);
  setEnvParam(param); // read by the API client during the calls a page makes after it renders
  const pick = useCallback((app: string, env: string) => {
    setPicks((p) => {
      const next = { ...p, [app]: env };
      try {
        localStorage.setItem(STORE, JSON.stringify(next));
      } catch {
        /* storage can be blocked: the pick then lasts until the page is closed */
      }
      return next;
    });
  }, []);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  const value = useMemo(() => ({ loaded: loaded || !token, apps, selected, pick, reload, param }), [loaded, token, apps, selected, pick, reload, param]);
  return <EnvContext.Provider value={value}>{children}</EnvContext.Provider>;
}

export const useEnvironments = () => useContext(EnvContext);

/** An environment name, as the API takes it. */
export const ENV_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export interface AppEnvironment {
  /** The environment the page works in: the one named by a link, else the one picked, else the highest of the app, else production. */
  env: string;
  /** Every environment of the app, highest first (empty when none is known). */
  environments: string[];
  /** The environments other than this one: where something can be copied to. */
  others: string[];
  /** False until the lists of environments have been read, so a page does not load twice. */
  ready: boolean;
}

/**
 * The environment an App Management page (Feature Flags, Dynamic Content, App Configuration) works in. These pages work on one micro app and one
 * environment at a time, picked with the same environment picker as everywhere else. A link can name one (`?env=staging`): it wins when the address
 * changes, and becomes the pick; afterwards the pick rules, and, when `mirrorPath` is given, the address keeps it whenever it is not the app's highest
 * environment (so a copied address opens the same environment, and the highest one needs no `env`).
 * The New and Edit pages call it without a `mirrorPath`: they carry the environment in the address and never rewrite it.
 */
export function useAppEnvironment(app: string, params: URLSearchParams, mirrorPath = ''): AppEnvironment {
  const { apps, selected, pick, loaded } = useEnvironments();
  const environments = useMemo(() => apps.find((a) => a.app === app)?.environments ?? [], [apps, app]);
  const asked = params.get('env') ?? '';
  const fromAddress = ENV_RE.test(asked) && (environments.length === 0 || environments.includes(asked)) ? asked : '';
  const picked = selected(app);
  const lastAsked = useRef<string | undefined>(undefined);
  const fresh = lastAsked.current !== asked; // the address changed since the last render (or this is the first one)
  const env = fresh && fromAddress ? fromAddress : ENV_RE.test(picked) ? picked : 'production';

  useEffect(() => {
    if (!loaded) return; // the address is adopted once the environments of the app are known, so the pick can be made
    lastAsked.current = asked;
    if (fresh && fromAddress && environments.length > 0 && picked !== fromAddress) pick(app, fromAddress);
  });
  useEffect(() => {
    if (!mirrorPath || environments.length === 0) return;
    const want = env === environments[0] ? '' : env;
    if (asked === want) return;
    const next = new URLSearchParams(params);
    if (want) next.set('env', want);
    else next.delete('env');
    const url = new URL(window.location.href);
    url.hash = `${mirrorPath}?${next}`;
    window.location.replace(url.toString()); // replaces the entry: the Back button must not bounce between the two addresses
  }, [mirrorPath, environments, env, asked, params]);

  return { env, environments, others: environments.filter((e) => e !== env), ready: loaded };
}
