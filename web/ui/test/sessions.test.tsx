import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { AuthProvider } from '../src/auth';
import { SESSION_FILTERS, readHas, SESSIONS_PAGE } from '../src/lib/useSessionSearch';
import { SESSIONS } from '../src/mock/fixtures';
import { createMockFetch, resetMockCatalog } from '../src/mock/handler';
import { SessionsPage } from '../src/pages/SessionsPage';
import { admin, renderAuthed } from './helpers';

beforeEach(() => {
  resetMockCatalog();
  window.location.hash = '';
});

const page = (q = '') => <SessionsPage params={new URLSearchParams(q)} />;
const rowsOf = () => within(screen.getByRole('table', { name: 'Sessions, newest first' })).getAllByRole('row').slice(1);
const idsOf = () => rowsOf().map((r) => within(r).getAllByRole('link')[0]!.textContent);

describe('the session filters', () => {
  it('read what is named in the address, in the order they are shown, once each, ignoring names that do not exist', () => {
    expect(readHas('rage,errors,bogus,errors')).toEqual(['errors', 'rage']);
    expect(readHas(null)).toEqual([]);
    expect(readHas('')).toEqual([]);
    expect(SESSION_FILTERS.map((f) => f.label)).toEqual(['Errors', 'Page clicks', 'Feedback', 'Rage clicks']);
    expect(SESSIONS_PAGE).toBe(10);
  });
});

describe('the Sessions page filter drop-down', () => {
  it('is one drop-down with a check box each for errors, page clicks, feedback and rage clicks, closed until opened', async () => {
    const user = userEvent.setup();
    renderAuthed(page());
    const btn = await screen.findByRole('button', { name: /Anything|Errors|Feedback|Page clicks|Rage clicks/ });
    expect(btn).toHaveTextContent('Anything');
    expect(btn).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    await user.click(btn);
    const group = within(screen.getByRole('group', { name: 'Show only sessions that have' }));
    expect(group.getAllByRole('checkbox').map((c) => c.parentElement?.textContent?.split(' ')[0])).toEqual(['Errors', 'Page', 'Feedback', 'Rage']);
    for (const name of ['Errors', 'Page clicks', 'Feedback', 'Rage clicks']) expect(group.getByRole('checkbox', { name: new RegExp(`^${name}`) })).not.toBeChecked();
    expect(group.getByText('A session must have every one you tick.')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: 'Show only sessions that have' })).not.toBeInTheDocument();
  });

  it('puts the ticked filters in the address, in the order they are shown, and Clear takes them out', async () => {
    const user = userEvent.setup();
    const first = renderAuthed(page());
    await user.click(await screen.findByRole('button', { name: /Anything|Errors|Feedback|Page clicks|Rage clicks/ }));
    await user.click(screen.getByRole('checkbox', { name: /^Rage clicks/ }));
    expect(window.location.hash).toContain('has=rage');
    first.unmount();
    renderAuthed(page('has=rage')); // rage clicks were ticked first, then errors
    await user.click(await screen.findByRole('button', { name: /Anything|Errors|Feedback|Page clicks|Rage clicks/ }));
    await user.click(screen.getByRole('checkbox', { name: /^Errors/ }));
    expect(window.location.hash).toContain('has=errors%2Crage'); // errors first, as shown, whatever was ticked first
  });

  it('shows what is ticked on the button, and Clear unticks them all', async () => {
    const user = userEvent.setup();
    renderAuthed(page('has=errors,feedback'));
    const btn = await screen.findByRole('button', { name: /Anything|Errors|Feedback|Page clicks|Rage clicks/ });
    expect(btn).toHaveTextContent('Errors + Feedback');
    await user.click(btn);
    expect(screen.getByRole('checkbox', { name: /^Errors/ })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /^Feedback/ })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /^Page clicks/ })).not.toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Clear' }));
    expect(window.location.hash).not.toContain('has=');
  });

  it('lists only the sessions that have what is asked for', async () => {
    const withErrors = SESSIONS.filter((s) => s.summary.errorCount > 0).map((s) => s.summary.sessionId).sort();
    renderAuthed(page('has=errors'));
    await waitFor(() => expect(idsOf().slice().sort()).toEqual(withErrors));
    expect(withErrors.length).toBeGreaterThan(0);
    expect(withErrors.length).toBeLessThan(SESSIONS.length);
  });

  it('needs a session to have every one that is ticked (AND, not OR)', async () => {
    // errors: 1001 and 1003; feedback: 1001 and 1003; rage clicks: whichever the fixtures have
    const rage = SESSIONS.filter((s) => (s.summary.stats?.rageClicks ?? 0) > 0).map((s) => s.summary.sessionId);
    const errors = SESSIONS.filter((s) => s.summary.errorCount > 0).map((s) => s.summary.sessionId);
    const both = errors.filter((id) => rage.includes(id)).sort();
    const either = [...new Set([...errors, ...rage])];
    expect(both.length).toBeLessThan(either.length); // the data tells AND from OR apart
    renderAuthed(page('has=errors,rage'));
    if (both.length === 0) {
      expect(await screen.findByText(/No sessions match these filters/)).toBeInTheDocument();
    } else {
      await waitFor(() => expect(idsOf().slice().sort()).toEqual(both));
    }
  });

  it('keeps the sessions that gave feedback, and says so when none match', async () => {
    renderAuthed(page('has=feedback'));
    await waitFor(() => expect(idsOf().slice().sort()).toEqual(['s-1001', 's-1003']));
    expect(screen.queryByText(/No sessions match/)).not.toBeInTheDocument();
    renderAuthed(page('has=feedback,errors,clicks,rage&by=username&q=nobody'));
    expect(await screen.findByText(/No sessions match these filters/)).toBeInTheDocument();
  });
});

// ---- a page at a time ----

const generated = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    ...SESSIONS[0]!.summary,
    sessionId: `g-${String(i).padStart(2, '0')}`,
    startedAt: 1_700_000_000_000 - i * 60_000,
    endedAt: 1_700_000_000_000 - i * 60_000 + 30_000,
  }));

/** A backend that holds `all` and answers the way the real one does: `limit` of them from `cursor`, with `nextCursor` while there are more. */
function pagedBackend(all: ReturnType<typeof generated>, { empty = false }: { empty?: boolean } = {}) {
  const calls: URL[] = [];
  const inner = createMockFetch(0);
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname !== '/v1/sessions') return inner(input, init);
    calls.push(url);
    const limit = Number(url.searchParams.get('limit'));
    const at = Number(url.searchParams.get('cursor')?.replace('c', '') ?? 0);
    const slice = empty ? [] : all.slice(at, at + limit);
    const more = at + limit < all.length;
    return new Response(JSON.stringify({ sessions: slice, ...(more ? { nextCursor: `c${at + limit}` } : {}) }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function renderWith(fetchImpl: typeof fetch, q = '') {
  sessionStorage.setItem('journey.ui.token', admin());
  return render(
    <AuthProvider fetchImpl={fetchImpl}>
      <SessionsPage params={new URLSearchParams(q)} />
    </AuthProvider>,
  );
}

describe('the Sessions page loads a page at a time', () => {
  it('asks for ten sessions, shows ten, and loads ten more only when asked', async () => {
    const user = userEvent.setup();
    const { fetchImpl, calls } = pagedBackend(generated(25));
    renderWith(fetchImpl);
    await waitFor(() => expect(rowsOf()).toHaveLength(10));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.searchParams.get('limit')).toBe('10'); // the backend is asked for ten, not for them all
    expect(calls[0]!.searchParams.get('cursor')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Showing 10 sessions.');
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('· 10+');

    await user.click(screen.getByRole('button', { name: 'Load more sessions' }));
    await waitFor(() => expect(rowsOf()).toHaveLength(20));
    expect(calls.at(-1)!.searchParams.get('cursor')).toBe('c10');
    expect(idsOf()[10]).toBe('g-10'); // the next ten, after the first ten

    await user.click(screen.getByRole('button', { name: 'Load more sessions' }));
    await waitFor(() => expect(rowsOf()).toHaveLength(25));
    expect(calls.at(-1)!.searchParams.get('cursor')).toBe('c20');
    expect(screen.queryByRole('button', { name: 'Load more sessions' })).not.toBeInTheDocument(); // the last page: nothing more to ask for
    expect(screen.getByRole('status')).toHaveTextContent('Showing 25 sessions, the end of the list.');
    expect(new Set(idsOf()).size).toBe(25); // no session twice
  });

  it('has no Load more button when ten or fewer sessions exist', async () => {
    const { fetchImpl } = pagedBackend(generated(7));
    renderWith(fetchImpl);
    await waitFor(() => expect(rowsOf()).toHaveLength(7));
    expect(screen.queryByRole('button', { name: /Load more|further back/ })).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('the end of the list');
  });

  it('sends the filters ticked with every request for a page, so each page is filtered by the backend', async () => {
    const user = userEvent.setup();
    const { fetchImpl, calls } = pagedBackend(generated(25));
    renderWith(fetchImpl, 'has=rage,errors');
    await waitFor(() => expect(rowsOf()).toHaveLength(10));
    expect(calls[0]!.searchParams.get('has')).toBe('errors,rage');
    await user.click(screen.getByRole('button', { name: 'Load more sessions' }));
    await waitFor(() => expect(rowsOf()).toHaveLength(20));
    expect(calls.at(-1)!.searchParams.get('has')).toBe('errors,rage');
    expect(calls.at(-1)!.searchParams.get('cursor')).toBe('c10');
  });

  it('offers to look further back when a page has no match but older sessions exist', async () => {
    const user = userEvent.setup();
    const calls: URL[] = [];
    const inner = createMockFetch(0);
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname !== '/v1/sessions') return inner(input, init);
      calls.push(url);
      const body = url.searchParams.get('cursor') ? { sessions: generated(1) } : { sessions: [], nextCursor: 'far' };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
    renderWith(fetchImpl, 'has=rage');
    expect(await screen.findByText(/None of the sessions looked at so far match/)).toBeInTheDocument();
    expect(screen.queryByText(/No sessions match these filters/)).not.toBeInTheDocument(); // not "none", only "none yet"
    await user.click(screen.getByRole('button', { name: 'Look further back' }));
    await waitFor(() => expect(rowsOf()).toHaveLength(1));
    expect(calls.at(-1)!.searchParams.get('cursor')).toBe('far');
  });

  it('says it could not load more, and keeps what is shown, when the next page fails', async () => {
    const user = userEvent.setup();
    const { fetchImpl: ok } = pagedBackend(generated(25));
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === '/v1/sessions' && url.searchParams.get('cursor')) return new Response(JSON.stringify({ error: 'query failed' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
      return ok(input, init);
    }) as typeof fetch;
    renderWith(fetchImpl);
    await waitFor(() => expect(rowsOf()).toHaveLength(10));
    await user.click(screen.getByRole('button', { name: 'Load more sessions' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Request failed (500)');
    expect(rowsOf()).toHaveLength(10);
    expect(screen.getByRole('button', { name: 'Load more sessions' })).toBeEnabled(); // it can be tried again
  });
});
