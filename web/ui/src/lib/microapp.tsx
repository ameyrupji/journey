import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { MICRO_APPS } from './issues';

/** Pages that work on one micro app at a time, so "all micro apps" has no meaning there (the first app is used). */
export const ONE_APP_PATHS = ['/flags', '/content', '/app-config', '/rollouts', '/layers'];
/** Every page the micro app in the left menu applies to. Other pages show all apps. */
export const APP_PATHS = ['/issues', '/experiments', '/performance', '/releases', '/feedback', '/pages', '/heatmaps', ...ONE_APP_PATHS];

const STORE = 'journey.microapp';

interface Ctx {
  /** '' means all micro apps. */
  app: string;
  setApp: (app: string) => void;
}
const MicroAppContext = createContext<Ctx>({ app: '', setApp: () => {} });

export const isMicroApp = (a: string | null | undefined): a is string => !!a && MICRO_APPS.includes(a);

function stored(): string {
  try {
    const v = localStorage.getItem(STORE);
    return isMicroApp(v) ? v : '';
  } catch {
    return '';
  }
}

/** The micro app picked in the left menu, kept for the next visit. */
export function MicroAppProvider({ children }: { children: ReactNode }) {
  const [app, set] = useState(stored);
  const setApp = useCallback((a: string) => {
    const v = isMicroApp(a) ? a : '';
    set(v);
    try {
      localStorage.setItem(STORE, v);
    } catch {
      /* storage can be blocked: the choice then lasts until the page is closed */
    }
  }, []);
  const value = useMemo(() => ({ app, setApp }), [app, setApp]);
  return <MicroAppContext.Provider value={value}>{children}</MicroAppContext.Provider>;
}

export const useMicroAppState = () => useContext(MicroAppContext);

/**
 * The micro app a page shows. A link can name one (`?app=checkout`) and wins; otherwise it is the one picked in the left menu.
 * A page that works on one app at a time (`oneOnly`) never gets "all": it falls back to the first app.
 */
export function useMicroApp(params: URLSearchParams, oneOnly = false): string {
  const { app } = useMicroAppState();
  const fromLink = params.get('app');
  const picked = isMicroApp(fromLink) ? fromLink : app;
  return picked || (oneOnly ? MICRO_APPS[0]! : '');
}
