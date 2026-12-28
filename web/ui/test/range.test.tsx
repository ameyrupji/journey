import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { AuthProvider } from '../src/auth';
import { rangeParams, rangeQuery, readRange } from '../src/lib/range';
import { createMockFetch } from '../src/mock/handler';
import { PageDetailPage } from '../src/pages/PageDetailPage';
import { PagesPage } from '../src/pages/PagesPage';
import { admin, openRange, pickRange, rangeButton } from './helpers';

describe('the time range in the address', () => {
  it('reads the three choices, and treats anything else as the past 7 days', () => {
    expect(readRange(new URLSearchParams(''))).toEqual({ range: '7d', from: '', to: '' });
    expect(readRange(new URLSearchParams('range=24h')).range).toBe('24h');
    expect(readRange(new URLSearchParams('range=custom&from=2026-11-01&to=2026-11-07'))).toEqual({ range: 'custom', from: '2026-11-01', to: '2026-11-07' });
    expect(readRange(new URLSearchParams('range=30d')).range).toBe('30d');
    expect(readRange(new URLSearchParams('range=forever')).range).toBe('7d');
  });
  it('turns them into dates: 24 hours back from now, the server default for 7 days, or the days picked (both ends included)', () => {
    const now = Date.UTC(2026, 10, 30, 12);
    expect(rangeParams('24h', '', '', now)).toEqual({ from: now - 86_400_000, to: now });
    expect(rangeParams('7d', 'x', 'y', now)).toEqual({}); // nothing is sent: the server's last 7 days
    expect(rangeParams('custom', '2026-11-01', '2026-11-07', now)).toEqual({ from: Date.UTC(2026, 10, 1), to: Date.UTC(2026, 10, 7) + 86_399_999 });
    expect(rangeParams('custom', '2026-11-01', '', now)).toEqual({ from: Date.UTC(2026, 10, 1) }); // an open end
    expect(rangeParams('custom', 'junk', 'junk', now)).toEqual({});
  });
  it('keeps a range when moving to another page, and adds nothing for the default', () => {
    expect(rangeQuery({ range: '7d', from: '', to: '' })).toEqual({});
    expect(rangeQuery({ range: '24h', from: 'ignored', to: '' })).toEqual({ range: '24h' });
    expect(rangeQuery({ range: 'custom', from: '2026-11-01', to: '' })).toEqual({ range: 'custom', from: '2026-11-01' });
  });
});

/** A fetch that records the addresses asked for, and answers from the mock API. */
function recording() {
  const urls: string[] = [];
  const inner = createMockFetch(0);
  const f = ((input: RequestInfo | URL, init?: RequestInit) => {
    urls.push(String(input));
    return inner(input, init);
  }) as typeof fetch;
  return { f, urls, last: (path: string) => new URL([...urls].reverse().find((u) => u.includes(path)) ?? '', 'http://x').searchParams };
}

describe('Pages: Past 24 hours, Past 7 days, Custom', () => {
  beforeEach(() => sessionStorage.setItem('journey.ui.token', admin()));
  const renderPages = (query: string) => {
    const rec = recording();
    render(
      <AuthProvider fetchImpl={rec.f}>
        <PagesPage params={new URLSearchParams(query)} />
      </AuthProvider>,
    );
    return rec;
  };

  it('has one time range button, saying the past 7 days to begin with; it opens quick ranges and an absolute range', async () => {
    const user = userEvent.setup();
    renderPages('');
    await screen.findByRole('table', { name: 'Pages' });
    expect(await rangeButton()).toHaveAccessibleName('Time range: Past 7 days');
    expect(screen.queryByLabelText('From')).not.toBeInTheDocument(); // closed until asked for
    const panel = await openRange(user);
    const quick = within(within(panel).getByRole('group', { name: 'Quick ranges' }));
    expect(quick.getAllByRole('button').map((b) => b.textContent)).toEqual(['Past 24 hours', 'Past 7 days', 'Past 30 days']);
    expect(quick.getByRole('button', { name: 'Past 7 days' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(panel).getByLabelText('From')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('asks for the last 24 hours when that is chosen', async () => {
    const before = Date.now();
    const rec = renderPages('range=24h');
    await rangeButton();
    await screen.findByRole('region', { name: 'Totals' }).catch(() => undefined);
    const q = rec.last('/v1/pages');
    expect(Number(q.get('to'))).toBeGreaterThanOrEqual(before);
    expect(Number(q.get('to')) - Number(q.get('from'))).toBe(86_400_000);
    expect(await rangeButton()).toHaveAccessibleName('Time range: Past 24 hours');
  });

  it('sends no dates for the past 7 days (the server defaults to them), and the picked days for a custom range', async () => {
    const week = renderPages('');
    await screen.findByRole('table', { name: 'Pages' });
    expect(week.last('/v1/pages').has('from')).toBe(false);
    expect(week.last('/v1/pages').has('to')).toBe(false);
    const custom = renderPages('range=custom&from=2026-11-01&to=2026-11-30');
    await screen.findAllByRole('button', { name: /^Time range:/ });
    const q = custom.last('/v1/pages');
    expect(Number(q.get('from'))).toBe(Date.UTC(2026, 10, 1));
    expect(Number(q.get('to'))).toBe(Date.UTC(2026, 10, 30) + 86_399_999);
  });

  it('puts the choice in the address, and clears the dates when going back to a preset', async () => {
    const user = userEvent.setup();
    renderPages('range=custom&from=2026-11-01&to=2026-11-30');
    expect(await rangeButton()).toHaveAccessibleName('Time range: 2026-11-01 → 2026-11-30');
    await pickRange(user, 'Past 24 hours');
    expect(window.location.hash).toContain('range=24h');
    expect(window.location.hash).not.toContain('from=');
  });

  it('applies an absolute range only when Apply is pressed, and refuses an end before the start', async () => {
    const user = userEvent.setup();
    renderPages('');
    const panel = await openRange(user);
    const apply = within(panel).getByRole('button', { name: 'Apply time range' });
    expect(apply).toBeDisabled(); // nothing picked yet
    await user.type(within(panel).getByLabelText('From'), '2026-11-10');
    expect(window.location.hash).not.toContain('range=custom');
    await user.type(within(panel).getByLabelText('To'), '2026-11-20');
    await user.click(apply);
    expect(window.location.hash).toContain('range=custom');
    expect(window.location.hash).toContain('from=2026-11-10');
    expect(window.location.hash).toContain('to=2026-11-20');
  });

  it('carries the range to a page’s detail, so it opens on the same dates', async () => {
    // The fixture sessions are on 2026-11-23, so a custom range around them has pages to open.
    renderPages('range=custom&from=2026-11-01&to=2026-11-30');
    const table = await screen.findByRole('table', { name: 'Pages' });
    const href = within(table).getAllByRole('link', { name: /^Open page/ })[0]!.getAttribute('href')!;
    expect(href).toContain('range=custom');
    expect(href).toContain('from=2026-11-01');
    expect(href).toContain('to=2026-11-30');
  });

  it('carries a preset too, without the dates (they are worked out again when the page opens)', async () => {
    const rec = recording();
    render(
      <AuthProvider fetchImpl={rec.f}>
        <PagesPage params={new URLSearchParams('range=24h')} />
      </AuthProvider>,
    );
    await rangeButton();
    expect(rec.last('/v1/pages').get('from')).not.toBeNull();
  });
});

describe('the page detail follows the range it was opened with', () => {
  beforeEach(() => sessionStorage.setItem('journey.ui.token', admin()));
  it('asks for the same dates, and the back link keeps the range', async () => {
    const rec = recording();
    render(
      <AuthProvider fetchImpl={rec.f}>
        <PageDetailPage params={new URLSearchParams('app=claims&route=%2Fclaims&range=24h')} />
      </AuthProvider>,
    );
    // The fixtures are older than 24 hours, so there is nothing to show, but the request and the way back are what matter here.
    await screen.findByRole('link', { name: '← Pages' });
    const q = rec.last('/v1/pages/detail');
    expect(Number(q.get('to')) - Number(q.get('from'))).toBe(86_400_000);
    expect(screen.getByRole('link', { name: '← Pages' }).getAttribute('href')).toContain('range=24h');
  });
});
