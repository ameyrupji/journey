import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { QueryApi } from './api/client';
import { QUERY_API_URL } from './config';
import { isExpired, parseClaims, type Claims } from './lib/jwt';

const KEY = 'journey.ui.token';

interface AuthState {
  token: string | undefined;
  claims: Claims | undefined;
  login(token: string): boolean;
  logout(): void;
  api: QueryApi;
}

const Ctx = createContext<AuthState | undefined>(undefined);

function load(): string | undefined {
  try {
    const t = sessionStorage.getItem(KEY) ?? undefined;
    if (t && !isExpired(parseClaims(t))) return t;
    sessionStorage.removeItem(KEY);
  } catch {
    /* storage blocked */
  }
  return undefined;
}

export function AuthProvider({ children, fetchImpl }: { children: ReactNode; fetchImpl?: typeof fetch }) {
  const [token, setToken] = useState<string | undefined>(load);

  const logout = useCallback(() => {
    try {
      sessionStorage.removeItem(KEY);
    } catch {
      /* ignore */
    }
    setToken(undefined);
  }, []);

  const login = useCallback((t: string) => {
    const trimmed = t.trim().replace(/^Bearer\s+/i, '');
    const claims = parseClaims(trimmed);
    if (!claims || isExpired(claims)) return false;
    try {
      sessionStorage.setItem(KEY, trimmed);
    } catch {
      /* ignore */
    }
    setToken(trimmed);
    return true;
  }, []);

  const api = useMemo(
    () =>
      new QueryApi({
        baseUrl: QUERY_API_URL,
        getToken: () => token,
        onUnauthorized: logout,
        fetchImpl,
      }),
    [token, logout, fetchImpl],
  );

  const value = useMemo<AuthState>(
    () => ({ token, claims: token ? parseClaims(token) : undefined, login, logout, api }),
    [token, login, logout, api],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthState {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAuth outside AuthProvider');
  return v;
}
