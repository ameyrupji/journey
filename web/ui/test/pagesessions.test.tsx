import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import type { TimelineEvent } from '../src/api/types';
import { AuthProvider } from '../src/auth';
import type { FixtureSession } from '../src/mock/fixtures';
import { mockPageDetail, mockPageSessions, pageSessionsSlice } from '../src/mock/pagedetail';
import { PageDetailPage } from '../src/pages/PageDetailPage';
import { admin } from './helpers';

const ev = (ts: number, type: TimelineEvent['type'], name: string, extra: Partial<TimelineEvent> = {}): TimelineEvent => ({ ts, type, app: 'shop', name, severity: 'info', ...extra });
const T = 8_000_000;
// 25 sessions on /cart: s00..s11 had a JavaScript error (12 of them), s12..s24 did not. Higher numbers are newer.
const sessions: FixtureSession[] = Array.from({ length: 25 }, (_, i) => {
  const id = `s${String(i).padStart(2, '0')}`;
  const ts = T + i * 1000;
  return {
    summary: { sessionId: id },
    events: [ev(ts, 'nav', 'route_change', { attrs: { route: '/cart' } }), ev(ts + 10, 'metric', 'web.page_load', { durationMs: 500 + i }), ...(i < 12 ? [ev(ts + 20, 'error', 'js.error', { severity: 'error' })] : [])],
  } as unknown as FixtureSession;
});
const END = T + 1_000_000;

describe('page sessions, ten at a time', () => {
  it('lists the sessions with errors first, then the newest, and counts both', () => {
    const d = mockPageDetail(sessions, 'shop', '/cart', 0, END, true)!;
    expect(d.sessions).toHaveLength(10); // not all 25
    expect(d.sessionsTotal).toBe(25);
    expect(d.sessionsWithErrors).toBe(12);
    expect(d.sessions.every((s) => s.jsErrors === 1)).toBe(true); // the first ten are all errored sessions
    expect(d.sessions.map((s) => s.sessionId)[0]).toBe('s11'); // newest of them first
  });
  it('pages on from where the last page ended, and can show only the sessions with errors', () => {
    const page = (offset: number, errorsOnly = false) => mockPageSessions(sessions, 'shop', '/cart', 0, END, true, { limit: 10, offset, errorsOnly })!;
    expect(page(10).sessions.map((s) => s.sessionId).slice(0, 3)).toEqual(['s01', 's00', 's24']); // the last two errored, then the newest clean ones
    expect(page(20).sessions).toHaveLength(5);
    expect(page(30).sessions).toEqual([]);
    const errs = page(0, true);
    expect(errs.sessions).toHaveLength(10);
    expect(page(10, true).sessions).toHaveLength(2);
    expect(errs.total).toBe(25); // totals do not change with the filter, the list does
    expect(errs.withErrors).toBe(12);
  });
  it('treats a failed API call as an error too', () => {
    const rows = [
      { sessionId: 'a', viewedAt: 1, loadMs: 0, loadN: 0, jsErrors: 0, apiFailed: 1 },
      { sessionId: 'b', viewedAt: 2, loadMs: 0, loadN: 0, jsErrors: 0, apiFailed: 0 },
    ];
    expect(pageSessionsSlice(rows, { limit: 10, offset: 0, errorsOnly: false }).sessions.map((s) => s.sessionId)).toEqual(['a', 'b']);
  });
});

function fakeApi(failMore = false): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://api.test');
    const q = url.searchParams;
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    const range = [0, END] as const;
    if (url.pathname === '/v1/pages/detail') return json(mockPageDetail(sessions, 'shop', '/cart', ...range, true));
    if (url.pathname === '/v1/pages/sessions') {
      if (failMore) return json({ error: 'boom' }, 500);
      return json(mockPageSessions(sessions, 'shop', '/cart', ...range, true, { limit: Number(q.get('limit')) || 10, offset: Number(q.get('offset')) || 0, errorsOnly: q.get('errors') === '1' }));
    }
    return json({ error: 'not found' }, 404);
  }) as typeof fetch;
}

describe('Sessions that viewed this page (the page)', () => {
  beforeEach(() => sessionStorage.setItem('journey.ui.token', admin()));
  const renderPage = (f: typeof fetch) =>
    render(
      <AuthProvider fetchImpl={f}>
        <PageDetailPage params={new URLSearchParams({ app: 'shop', route: '/cart' })} />
      </AuthProvider>,
    );
  const rows = () => within(screen.getByRole('table', { name: 'Sessions that viewed this page' })).getAllByRole('row').length - 1;

  it('opens with ten sessions and a button for the rest, which loads ten more each time until none are left', async () => {
    const user = userEvent.setup();
    renderPage(fakeApi());
    await screen.findByRole('table', { name: 'Sessions that viewed this page' });
    expect(rows()).toBe(10);
    expect(screen.getByText(/showing 10 of 25/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Load 10 more' }));
    await waitFor(() => expect(rows()).toBe(20));
    expect(screen.getByText(/showing 20 of 25/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Load 5 more' })); // the button says how many are left
    await waitFor(() => expect(rows()).toBe(25));
    expect(screen.queryByRole('button', { name: /^Load/ })).not.toBeInTheDocument();
    const ids = within(screen.getByRole('table', { name: 'Sessions that viewed this page' })).getAllByRole('link', { name: /^s\d\d$/ }).map((l) => l.textContent);
    expect(new Set(ids).size).toBe(25); // none repeated
  });

  it('says the sessions with errors come first, and can show only those', async () => {
    const user = userEvent.setup();
    renderPage(fakeApi());
    await screen.findByRole('table', { name: 'Sessions that viewed this page' });
    expect(screen.getByText('Sessions with errors are listed first.')).toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: /Only sessions with errors \(12\)/ }));
    await waitFor(() => expect(screen.getByText(/showing 10 of 12/)).toBeInTheDocument());
    expect(rows()).toBe(10);
    await user.click(screen.getByRole('button', { name: 'Load 2 more' }));
    await waitFor(() => expect(rows()).toBe(12));
    expect(screen.queryByRole('button', { name: /^Load/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: /Only sessions with errors/ })); // back to all of them
    await waitFor(() => expect(screen.getByText(/showing 10 of 25/)).toBeInTheDocument());
  });

  it('tells the user when more sessions could not be loaded, and keeps what is already shown', async () => {
    const user = userEvent.setup();
    renderPage(fakeApi(true));
    await screen.findByRole('table', { name: 'Sessions that viewed this page' });
    await user.click(screen.getByRole('button', { name: 'Load 10 more' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not load sessions/);
    expect(rows()).toBe(10);
    expect(screen.getByRole('button', { name: 'Load 10 more' })).toBeEnabled(); // it can be tried again
  });
});
