import { useState, type FormEvent } from 'react';
import { useAuth } from '../auth';
import { AUTH_URL, USE_MOCK } from '../config';
import { makeDevToken } from '../lib/jwt';
import { navigate } from '../lib/route';
import { Wordmark } from '../components/Wordmark';

const exp = () => Math.floor(Date.now() / 1000) + 8 * 3600;

const QUICK = [
  { label: 'Admin (all apps)', claims: { sub: 'u-admin', preferred_username: 'admin', journey_admin: true } },
  { label: 'Claims analyst (claims detail only)', claims: { sub: 'u-claims', preferred_username: 'claims.analyst', journey_apps: ['claims'] } },
  { label: 'Viewer (journey steps only, no detail)', claims: { sub: 'u-viewer', preferred_username: 'viewer', journey_apps: [] } },
];

const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * The hand-over from the sign-in page to the app: the page fades up and out, then the app (menu and page) fades in
 * (`html.just-signed-in`, styles.css). Skipped when the person asks for less motion.
 */
async function playExit(setLeaving: (v: boolean) => void) {
  if (reduced()) return;
  setLeaving(true);
  await new Promise((r) => setTimeout(r, 380));
  // The app arrives now (main holds the sign-in page too, so its entrance must not start before the page has left).
  document.documentElement.classList.add('just-signed-in');
  setTimeout(() => document.documentElement.classList.remove('just-signed-in'), 1500);
}

export function LoginPage() {
  const { login } = useAuth();
  const [username, setUsername] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [leaving, setLeaving] = useState(false);

  // Demo sign-in, as in Maple Market: any username, no password. The sample auth app answers with a signed token
  // (the user named admin may change settings); the query API still verifies it.
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const r = await fetch(`${AUTH_URL}/api/journey/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: username.trim() }),
      });
      const body = (await r.json().catch(() => ({}))) as { token?: string; error?: string };
      if (r.ok && body.token) {
        await playExit(setLeaving);
        if (login(body.token)) navigate('/');
        else setError('Could not sign in.');
      } else setError(body.error ?? 'Could not sign in.');
    } catch {
      setError('Could not reach the sign-in service. Is the stack running?');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={`card narrow login${leaving ? ' leaving' : ''}`}>
      <h1 className="login-brand">
        <Wordmark duration={2} />
      </h1>
      <h2 className="login-lead">Sign in to continue</h2>
      {USE_MOCK && (
        <section aria-labelledby="quick-h">
          <h2 id="quick-h">Demo sign-in (mock data)</h2>
          <ul className="plain">
            {QUICK.map((q) => (
              <li key={q.label}>
                <button
                  type="button"
                  onClick={() => {
                    login(makeDevToken({ ...q.claims, exp: exp() }));
                    navigate('/');
                  }}
                >
                  {q.label}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <form onSubmit={submit}>
        <label htmlFor="username">Username</label>
        <input
          id="username"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          autoComplete="username"
          spellCheck={false}
          autoFocus
          placeholder="e.g. admin"
          aria-describedby={error ? 'login-error' : 'login-hint'}
          aria-invalid={error ? true : undefined}
        />
        {error && (
          <p id="login-error" role="alert" className="error">
            {error}
          </p>
        )}
        <button type="submit" className="primary" disabled={!username.trim() || busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
        <p id="login-hint" className="muted small login-note">
          Demo: any username, no password. <strong>admin</strong> can change settings.
        </p>
      </form>
    </div>
  );
}
