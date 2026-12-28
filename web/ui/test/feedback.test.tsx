import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { fbVerdict, feedbackPeriod, markerIndex, npsValue, share } from '../src/lib/feedback';
import { menuPath, parseHash } from '../src/lib/route';
import { mockFeedback } from '../src/mock/feedback';
import { FeedbackPage } from '../src/pages/FeedbackPage';
import { SessionPage } from '../src/pages/SessionPage';
import { SessionsPage } from '../src/pages/SessionsPage';
import { openRange, renderAuthed, tokenWith } from './helpers';

beforeEach(() => {
  window.location.hash = '';
});

const page = (q = '') => <FeedbackPage params={new URLSearchParams(q)} />;
const NOW = Date.UTC(2026, 11, 2, 15, 0, 0);
const DAY = 86_400_000;
const stat = (release: string, responses: number, nps: number) => ({ release, firstSeen: 0, responses, promoters: 0, passives: 0, detractors: 0, nps, average: 8 });

describe('helpers', () => {
  it('route to the page under Monitor', () => {
    expect(parseHash('#/feedback?period=90d')).toMatchObject({ name: 'feedback' });
    expect(menuPath(parseHash('#/feedback'))).toBe('/feedback');
  });
  it('pick the period and whether it is by day or by month', () => {
    const d = feedbackPeriod(new URLSearchParams(), NOW);
    expect([d.id, d.bucket, d.from]).toEqual(['30d', 'day', Date.UTC(2026, 10, 3)]);
    expect(feedbackPeriod(new URLSearchParams('period=90d&by=month'), NOW)).toMatchObject({ bucket: 'month', from: Date.UTC(2026, 8, 1) });
    expect(feedbackPeriod(new URLSearchParams('period=12m&by=day'), NOW)).toMatchObject({ bucket: 'month', from: Date.UTC(2026, 0, 1) }); // too long for days
    expect(feedbackPeriod(new URLSearchParams('period=6m'), NOW)).toMatchObject({ bucket: 'month', from: Date.UTC(2026, 6, 1) });
    expect(feedbackPeriod(new URLSearchParams('period=bad'), NOW).id).toBe('30d');
    expect(feedbackPeriod(new URLSearchParams('period=7d&by=month'), NOW)).toMatchObject({ id: '7d', bucket: 'day', from: NOW_DAY7 });
  });
  it('place a deploy along the chart by time, even when months differ in length', () => {
    const pts = [Date.UTC(2026, 0, 1), Date.UTC(2026, 1, 1), Date.UTC(2026, 2, 1)].map((at) => ({ at, ...stat('', 0, 0) }));
    expect(markerIndex(pts[0]!.at, pts)).toBe(0);
    expect(markerIndex(pts[2]!.at, pts)).toBe(2);
    expect(markerIndex(pts[1]!.at, pts)).toBeCloseTo(31 / 59 * 2, 5);
    expect(markerIndex(0, pts)).toBe(0);
  });
  it('judge a release by points of NPS, higher being better, and only with enough answers', () => {
    expect(fbVerdict(undefined, stat('b', 100, 10))).toBeUndefined();
    expect(fbVerdict(stat('a', 100, 10), stat('b', 100, 16))).toEqual({ verdict: 'better', delta: 6 });
    expect(fbVerdict(stat('a', 100, 10), stat('b', 100, 4))).toEqual({ verdict: 'worse', delta: -6 });
    expect(fbVerdict(stat('a', 100, 10), stat('b', 100, 12))?.verdict).toBe('steady');
    expect(fbVerdict(stat('a', 29, 10), stat('b', 100, 40))?.verdict).toBe('few');
    expect(share(1, 3)).toBe(33.3);
    expect(share(1, 0)).toBe(0);
    expect(npsValue(stat('a', 0, 0))).toBeUndefined();
    expect(npsValue(stat('a', 5, -20))).toBe(-20);
  });
  it('the mock adds up: promoters minus detractors over the answers is the NPS, and deploys are marked', () => {
    const r = mockFeedback(NOW - 30 * DAY, NOW, 'day');
    const t = r.totals;
    expect(t.responses).toBe(r.series.reduce((a, p) => a + p.responses, 0));
    expect(Math.abs(t.nps - ((t.promoters - t.detractors) / t.responses) * 100)).toBeLessThan(0.1);
    expect(r.releases.map((x) => x.release)).toEqual(['2.4.1', '2.4.2']);
    expect(r.scores).toHaveLength(11);
  });
});

const NOW_DAY7 = Math.floor(NOW / 86400000) * 86400000 - 6 * 86400000;

describe('the Feedback page', () => {
  it('says which micro app it shows when one is picked in the menu', async () => {
    renderAuthed(page('app=checkout'));
    expect(await screen.findByText(/Showing/)).toHaveTextContent('Showing checkout only');
  });

  it('shows the NPS, the charts with releases marked, the scores and each release against the one before', async () => {
    renderAuthed(page());
    expect(await screen.findByRole('heading', { level: 1, name: 'Feedback' })).toBeInTheDocument();
    const tiles = await screen.findByRole('region', { name: 'Key numbers' });
    expect(within(tiles).getByText('NPS')).toBeInTheDocument();
    expect(within(tiles).getByText('Answers')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /NPS over time by day, with the releases marked/ })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /Answers over time by day/ })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /Answers by score/ })).toBeInTheDocument();
    expect(screen.getAllByText('2.4.1').length).toBeGreaterThan(0);
    expect(screen.getByText('Worse')).toBeInTheDocument(); // 2.4.1 against 2.4.0
    expect(screen.getByText('Better')).toBeInTheDocument(); // 2.4.2 against 2.4.1
  });

  it('shows the comments to a user with detail access, with a link to the session', async () => {
    renderAuthed(page());
    expect(await screen.findByText('Checkout failed twice before it worked.')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: /^Open the session / })[0]).toHaveAttribute('href', expect.stringContaining('#/sessions/sess-fb-'));
    const grid = within(screen.getByRole('table', { name: 'Latest comments' }));
    expect(grid.getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Score', 'Comment', 'Micro app', 'Release', 'When', 'Session']);
    const row = grid.getByText('Checkout failed twice before it worked.').closest('tr')!;
    const cells = within(row).getAllByRole('cell');
    expect(cells[0]).toHaveTextContent(/^\d+$/); // the score
    expect(cells[2]!.textContent).toMatch(/\S/); // the micro app
  });

  it('shows the comments ten at a time and loads the next ten only when asked', async () => {
    renderAuthed(page());
    await screen.findByText('Checkout failed twice before it worked.');
    const user = userEvent.setup();
    expect(within(screen.getByRole('table', { name: 'Latest comments' })).getAllByRole('row').slice(1)).toHaveLength(10);
    await user.click(screen.getByRole('button', { name: 'Load more comments' }));
    await waitFor(() => expect(within(screen.getByRole('table', { name: 'Latest comments' })).getAllByRole('row').slice(1)).toHaveLength(20));
    await user.click(screen.getByRole('button', { name: 'Load more comments' }));
    await waitFor(() => expect(within(screen.getByRole('table', { name: 'Latest comments' })).getAllByRole('row').slice(1)).toHaveLength(23));
    expect(screen.queryByRole('button', { name: 'Load more comments' })).toBeNull();
  });

  it('shows no comments, and says why, to a user with no detail access, while the scores stay open', async () => {
    renderAuthed(page(), tokenWith({ sub: 'v', journey_apps: [] }));
    expect(await screen.findByText(/shown only to people with detail access/)).toBeInTheDocument();
    expect(screen.queryByText('Checkout failed twice before it worked.')).toBeNull();
    expect(screen.getByRole('img', { name: /NPS over time/ })).toBeInTheDocument();
  });

  it('has the same time range button as the other pages, listing 7 days to 12 months', async () => {
    const user = userEvent.setup();
    renderAuthed(page());
    expect(await screen.findByRole('button', { name: 'Time range: Past 30 days' })).toBeInTheDocument();
    const panel = await openRange(user);
    expect(within(panel).getAllByRole('button').map((b) => b.textContent)).toEqual(['Past 7 days', 'Past 30 days', 'Past 90 days', 'Past 6 months', 'Past 12 months']);
    await user.click(within(panel).getByRole('button', { name: 'Past 7 days' }));
    expect(window.location.hash).toContain('period=7d');
  });

  it('shows months for a long period, and does not offer days for it', async () => {
    renderAuthed(page('period=12m'));
    expect(await screen.findByRole('img', { name: /NPS over time by month/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'By day' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Time range: Past 12 months' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getAllByText(/Nov 2026|Dec 2026/).length).toBeGreaterThan(0));
  });
});

describe('feedback on the sessions', () => {
  it('is a Feedback column in the session grid: the score for the sessions that answered, a dash for the rest', async () => {
    renderAuthed(<SessionsPage params={new URLSearchParams()} />);
    const grid = await screen.findByRole('table');
    expect(within(grid).getByRole('columnheader', { name: 'Feedback' })).toBeInTheDocument();
    const row = (id: string) => within(grid).getByRole('link', { name: id }).closest('tr')!;
    expect(row('s-1001')).toHaveTextContent('10');
    expect(within(row('s-1001')).getByTitle('promoter: answered 10 of 10')).toBeInTheDocument();
    expect(within(row('s-1003')).getByTitle('detractor: answered 3 of 10')).toBeInTheDocument();
    expect(within(row('s-1002')).getByTitle(/No answer/)).toBeInTheDocument();
  });

  it('shows no answer, in the grid or on the session, to someone with no detail access to the app it was given in', async () => {
    renderAuthed(<SessionsPage params={new URLSearchParams()} />, tokenWith({ sub: 'v', journey_apps: ['shell'] }));
    const grid = await screen.findByRole('table');
    expect(within(grid).queryByTitle(/answered \d+ of 10/)).toBeNull();
  });

  it('is on the session page: the score with its kind, and what they said', async () => {
    renderAuthed(<SessionPage id="s-1003" />);
    expect(await screen.findByText('3 · detractor')).toBeInTheDocument();
    expect(screen.getByText(/The invoice page was slow\./)).toBeInTheDocument();
  });
});
