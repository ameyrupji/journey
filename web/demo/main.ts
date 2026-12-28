import { initJourney, type ClientEvent, type JourneyInstance, type Release } from '@journey/sdk';
import type { Cart, MfeManifest, MfeName, MountContext, MountedApp, Product } from '@maple/mfe-contract';
import { setupFeedbackTab } from './feedback';
import { loadRrweb, type Loaded } from './modules';
import { loadApp, loadManifest, MFE_NAMES, resolveVersion, type Resolved } from './mfe';

const q = new URLSearchParams(location.search);
const KEYS = { shell: 'key-shell', catalog: 'key-catalog', checkout: 'key-checkout', rrweb: 'key-rrweb' } as const;
type App = keyof typeof KEYS;

/**
 * This page is the shell of Maple Market: it signs people in, starts Journey once for the whole page, draws the header and the feedback tab, and
 * loads the micro frontends (the catalog, and the checkout, which owns /checkout and /confirmation) at run time, in the version Journey says this
 * visitor gets (Version rollout: see mfe.ts). Who gets which version, and on which channel (a blue or green backend), is decided in Journey, not here.
 */

/** Which micro app owns a path. Used to attribute auto-captured navigation, clicks and API calls. */
function appForPath(path: string): App {
  if (path.startsWith('/catalog') || path.startsWith('/api/products') || path.startsWith('/api/recommendations')) return 'catalog';
  if (path.startsWith('/checkout') || path.startsWith('/confirmation') || path.startsWith('/api/cart') || path.startsWith('/api/checkout')) return 'checkout';
  return 'shell';
}

// ---------- sign-in state ----------
// The demo "signs in" with just a username; the demo API hands back a token that the Journey ingest accepts.
// The SDK only runs while someone is signed in: sign-in starts a Journey session, sign-out ends it.
const AUTH_KEY = 'demo.auth';
interface Auth { username: string; token: string }

function usernameOf(token: string): string {
  try {
    const p = JSON.parse(atob(token.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/')));
    return String(p.preferred_username ?? p.sub ?? 'user');
  } catch {
    return 'user';
  }
}
function saveAuth(a: Auth | undefined) {
  try {
    if (a) sessionStorage.setItem(AUTH_KEY, JSON.stringify(a));
    else sessionStorage.removeItem(AUTH_KEY);
  } catch { /* storage may be blocked */ }
}
function loadAuth(): Auth | undefined {
  const fromQuery = q.get('token'); // automation shortcut: ?token=<jwt> signs in as that token's user
  if (fromQuery) {
    const a = { username: usernameOf(fromQuery), token: fromQuery };
    saveAuth(a);
    return a;
  }
  try {
    const a = JSON.parse(sessionStorage.getItem(AUTH_KEY) ?? 'null') as Auth | null;
    return a?.token ? a : undefined;
  } catch {
    return undefined;
  }
}

let auth = loadAuth();
let j: JourneyInstance | undefined;

// The "Give feedback" tab on the right edge: an answer is recorded for the micro app of the page the person is on.
const feedbackTab = setupFeedbackTab((score, comment) => {
  if (!j) return false;
  return j.forApp(KEYS[appForPath(location.pathname)]).feedback.nps(score, { comment });
});

function startJourney() {
  if (j || !auth) return;
  // Land on /catalog before the SDK starts so the first recorded navigation is the catalog, not the bare host path.
  if (['/', '/index.html', '/login'].includes(location.pathname)) history.replaceState({}, '', '/catalog' + location.search);
  j = initJourney({
    ingestUrl: q.get('ingest') ?? 'http://127.0.0.1:8080',
    appKey: KEYS.shell,
    // What is running and where, sent with the session and with every error (like Sentry's release and environment).
    release: q.get('release') ?? '2.4.1',
    environment: q.get('env') ?? 'local',
    getToken: () => auth?.token ?? '',
    flushIntervalMs: 1500,
    resolveAppKey: (path) => KEYS[appForPath(path.replace(/^https?:\/\/[^/]+/, ''))],
    // Console capture is off by default in the SDK (log text can hold sensitive data). This demo logs nothing sensitive.
    trackConsole: true,
    // The demo's API carries no patient data, so its JSON bodies are safe to show in the Network tab (sensitive keys are still masked).
    captureBodies: ['/api/'],
    debug: q.has('debug'),
    // Which rrweb records this session is Journey's decision too (Version Rollout, app "rrweb"): the loader asks once, after sign-in, and loads that build.
    // `j` is set a moment after this call returns, so the loader waits one tick before it uses it.
    loadRecorder: async () => {
      await Promise.resolve();
      return loadRrweb(() => j!.forApp(KEYS.rrweb).release(), (l) => { rrweb = l; document.documentElement.dataset.rrweb = l.version; j?.setMetadata({ rrweb: l.version }); }) as never;
    },
  });
  (window as any).journey = j;
  j.onContent(applyContent);
  void j.forApp(KEYS.catalog).configReady();
  void j.contentReady().then(applyContent);
  // Which release of each micro app this visitor gets (a version, and the channel whose configuration and request headers go with it): Journey decides,
  // the SDK asks once after sign-in, caches the answer and never waits more than 1.5 s for it.
  versions = Promise.all([loadManifest(), ...MFE_NAMES.map((a) => j!.forApp(KEYS[a]).release())]).then(([m, ...rels]) => {
    manifest = m;
    MFE_NAMES.forEach((a, i) => (releases[a] = rels[i]));
    const mine = resolved();
    // Facts shown on the session header in Journey (short, not sensitive), with the version of each micro app that was served.
    j?.setMetadata({ tier: 'member', store: 'maple-main', ...Object.fromEntries(mine.map((x) => [`${x.app}_mfe`, x.version])) });
  });
}

let manifest: MfeManifest = {};
/** Which rrweb records this session: sent with the session (its header in Journey shows it) and set as `data-rrweb` on the page. */
let rrweb: Loaded | undefined;
const releases: Partial<Record<MfeName, Release>> = {};
let versions: Promise<void> = Promise.resolve();
const resolved = (): Resolved[] => MFE_NAMES.map((a) => resolveVersion(a, manifest, releases[a])).filter((x): x is Resolved => !!x);

// Dynamic content: the banner at the top is written in Journey (App Management > Dynamic content) and changes while the app runs. The text goes in
// with textContent, never as HTML. (The catalog's heading is the catalog micro frontend's own.)
function applyContent() {
  if (!j) return;
  const banner = document.getElementById('banner');
  const item = j.contentItem('site-banner');
  if (banner) {
    banner.hidden = !item;
    banner.textContent = item?.value ?? '';
    if (item?.severity) banner.dataset.severity = item.severity;
  }
}
const track = (app: App, e: Parameters<JourneyInstance['track']>[0]) => j?.track(e, KEYS[app]);

// ---------- theme ----------
document.getElementById('theme')!.addEventListener('click', () => {
  const root = document.documentElement;
  const dark = root.dataset.theme === 'dark' || (!root.dataset.theme && matchMedia('(prefers-color-scheme: dark)').matches);
  const next = dark ? 'light' : 'dark';
  root.dataset.theme = next;
  try { localStorage.setItem('demo.theme', next); } catch { /* storage may be blocked */ }
});

// ---------- the cart (the shell's: the header shows its count, the catalog fills it, the checkout empties it) ----------
const $ = (id: string) => document.getElementById(id)!;
const items: Product[] = [];
const cartListeners = new Set<() => void>();
const changedCart = () => cartListeners.forEach((cb) => cb());
const cart: Cart = {
  items: () => items,
  add(p) {
    items.push(p);
    changedCart();
  },
  clear() {
    items.length = 0;
    changedCart();
  },
  total: () => items.reduce((n, p) => n + p.price, 0),
  onChange(cb) {
    cartListeners.add(cb);
    return () => void cartListeners.delete(cb);
  },
};
cart.onChange(() => ($('cart-count').textContent = String(items.length)));

async function api(path: string, init?: RequestInit) {
  const res = await fetch(path, init);
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body };
}

// ---------- the micro frontends ----------
interface Live {
  app: MfeName;
  resolved: Resolved;
  handle: MountedApp;
  el: HTMLElement;
}
let live: Live | undefined;
let mounting = 0; // a counter: a load that finishes after the person moved on is dropped

function unmountLive() {
  mounting++;
  live?.handle.unmount();
  live = undefined;
}

function contextFor(app: MfeName, version: string, path: string): MountContext {
  return {
    app,
    version,
    path,
    journey: j!,
    channel: j!.forApp(KEYS[app]),
    track: (e: ClientEvent) => j?.track(e, KEYS[app]),
    cart,
    navigate: go,
    note(text) {
      const n = $('limit-note');
      n.hidden = text === undefined;
      if (text !== undefined) n.textContent = text;
    },
  };
}

async function showApp(app: MfeName, path: string) {
  if (live?.app === app) {
    live.handle.update(path);
    return;
  }
  unmountLive();
  const mine = ++mounting;
  const el = $(app === 'catalog' ? 'view-catalog' : 'view-checkout');
  el.innerHTML = `<p class="muted" role="status">Loading ${app}…</p>`;
  await versions;
  const want = resolveVersion(app, manifest, releases[app]);
  const loaded = want && (await loadApp(want, manifest));
  if (mine !== mounting || !j || !auth) return; // the person moved on, or signed out, while it loaded
  if (!loaded) {
    el.innerHTML = `<p class="bad" role="alert">The ${app} could not be loaded. Please try again in a moment.</p>`;
    return;
  }
  const { resolved: r, mod } = loaded;
  el.innerHTML = '';
  live = { app, resolved: r, el, handle: mod.mount(el, contextFor(app, r.version, path)) };
  track('shell', { type: 'ui', name: 'mfe.mount', attrs: { app, version: r.version, source: r.source, channel: r.channel } });
}

const views = ['login', 'catalog', 'checkout', 'confirmation'] as const;
function route() {
  // Signed out: only the login view. Signed in: the login URL is not a place to stay.
  if (!auth && location.pathname !== '/login') history.replaceState({}, '', '/login');
  if (auth && location.pathname === '/login') history.replaceState({}, '', '/catalog');
  const name = views.find((v) => location.pathname.startsWith(`/${v}`)) ?? 'catalog';
  const section = name === 'confirmation' ? 'checkout' : name; // the checkout micro frontend draws both /checkout and /confirmation
  for (const v of ['login', 'catalog', 'checkout']) $(`view-${v}`).hidden = v !== section;
  $('main-nav').hidden = !auth;
  feedbackTab.setSignedIn(!!auth);
  $('who').hidden = $('logout').hidden = !auth;
  $('who').textContent = auth ? `Signed in as ${auth.username}` : '';
  if (!auth) $('username').focus();
  document.querySelectorAll<HTMLAnchorElement>('nav a').forEach((a) => {
    if (a.dataset.route === `/${name}` || (name === 'confirmation' && a.dataset.route === '/checkout')) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  document.title = `${name[0]!.toUpperCase()}${name.slice(1)} · Maple Market`;
  if (!auth || !j) {
    unmountLive();
    return;
  }
  if (name === 'catalog' || name === 'checkout' || name === 'confirmation') void showApp(name === 'catalog' ? 'catalog' : 'checkout', location.pathname);
}
function go(path: string) {
  if (location.pathname === path) return;
  history.pushState({}, '', path);
  route();
}
addEventListener('popstate', route);
document.addEventListener('click', (e) => {
  const a = (e.target as Element).closest<HTMLAnchorElement>('a[data-route]');
  if (a) {
    e.preventDefault();
    go(a.dataset.route!);
  }
});

// ---------- the "AWS" badge: only on a copy published to AWS (scripts/deploy-maple-market.sh sets VITE_DEPLOY_LABEL) ----------
{
  const label = import.meta.env.VITE_DEPLOY_LABEL as string | undefined;
  const badge = document.getElementById('deploy-badge');
  if (label && badge) {
    const [where, ...rest] = label.split(' · ');
    badge.innerHTML = `<strong></strong>${rest.length ? '<span></span>' : ''}`;
    badge.querySelector('strong')!.textContent = where!;
    if (rest.length) badge.querySelector('span')!.textContent = ' ' + rest.join(' · ');
    badge.title = (import.meta.env.VITE_DEPLOY_INFO as string | undefined) || label;
    badge.hidden = false;
  }
}

// ---------- sign in / sign out ----------
$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('login-error');
  err.hidden = true;
  const username = ($('username') as HTMLInputElement).value.trim();
  $('login').setAttribute('disabled', '');
  try {
    // Not tracked: the SDK has not started yet, so the sign-in call itself is not part of the session.
    const r = await api('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username }) });
    if (!r.ok) {
      err.textContent = (r.body as { error?: string }).error ?? 'Could not sign in.';
      err.hidden = false;
      return;
    }
    auth = r.body as Auth;
    saveAuth(auth);
    history.replaceState({}, '', '/catalog'); // so the first recorded navigation is the catalog
    startJourney();
    track('shell', { type: 'ui', name: 'login' });
    route();
  } finally {
    $('login').removeAttribute('disabled');
  }
});

$('logout').addEventListener('click', async () => {
  const instance = j;
  track('shell', { type: 'ui', name: 'logout' });
  // Stop tracking first so nothing recorded after this point leaks into the old session, then flush and end it.
  unmountLive();
  j = undefined;
  cart.clear();
  await instance?.endSession(); // the final flush still needs the token, so clear it afterwards
  auth = undefined;
  saveAuth(undefined);
  delete (window as any).journey;
  ($('username') as HTMLInputElement).value = '';
  route();
});

startJourney(); // only when already signed in (page reload or ?token=)
route();
