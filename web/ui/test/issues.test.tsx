import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { ago, issuesPeriod, readIssuesRange } from '../src/lib/issues';
import { menuPath, parseHash } from '../src/lib/route';
import { NAV_ITEMS } from '../src/lib/nav';
import { resetMockCatalog } from '../src/mock/handler';
import { ConfigurationPage } from '../src/pages/ConfigurationPage';
import { IssueDetailPage } from '../src/pages/IssueDetailPage';
import { IssuesPage } from '../src/pages/IssuesPage';
import { admin, renderAuthed, tokenWith, viewer, rangeButton } from './helpers';

beforeEach(() => {
  resetMockCatalog();
  window.location.hash = '';
});

const page = (q = '') => <IssuesPage params={new URLSearchParams(q)} />;
const rows = () => screen.getAllByRole('listitem').filter((li) => li.classList.contains('iss-row'));

describe('the Issues route and menu', () => {
  it('opens Issues, one issue under Issues, and Performance, all live in the menu', () => {
    expect(parseHash('#/issues?state=closed')).toMatchObject({ name: 'issues' });
    expect(parseHash('#/issues/12?range=7d')).toMatchObject({ name: 'issueDetail', number: 12 });
    expect(parseHash('#/performance')).toMatchObject({ name: 'performance' });
    expect(menuPath(parseHash('#/issues/12'))).toBe('/issues');
    expect(menuPath(parseHash('#/performance'))).toBe('/performance');
    expect(NAV_ITEMS.find((i) => i.id === 'issues')?.live).toBe(true);
    expect(NAV_ITEMS.find((i) => i.id === 'performance')?.live).toBe(true);
  });
});

describe('Issues helpers', () => {
  it('open on the past 30 days, and always ask the server for explicit dates', () => {
    const now = Date.UTC(2026, 10, 30, 12);
    const c = readIssuesRange(new URLSearchParams(''));
    expect(c.range).toBe('30d');
    expect(issuesPeriod(c, now)).toEqual({ from: now - 30 * 86_400_000, to: now });
    expect(issuesPeriod(readIssuesRange(new URLSearchParams('range=7d')), now)).toEqual({ from: now - 7 * 86_400_000, to: now });
    expect(issuesPeriod(readIssuesRange(new URLSearchParams('range=24h')), now)).toEqual({ from: now - 86_400_000, to: now });
    expect(issuesPeriod(readIssuesRange(new URLSearchParams('range=custom&from=2026-11-01&to=2026-11-03')), now)).toEqual({ from: Date.UTC(2026, 10, 1), to: Date.UTC(2026, 10, 3) + 86_399_999 });
  });
  it('say how long ago in plain words', () => {
    const now = 1_000_000_000_000;
    expect([ago(now - 5_000, now), ago(now - 60_000, now), ago(now - 3 * 3600_000, now), ago(now - 86_400_000, now), ago(now - 5 * 86_400_000, now)]).toEqual(['just now', '1 minute ago', '3 hours ago', '1 day ago', '5 days ago']);
  });
});

describe('the Issues page', () => {
  it('lists the open issues, latest first, with their number, kind, app and counts, and counts for both tabs', async () => {
    renderAuthed(page());
    expect(await screen.findByRole('heading', { level: 1, name: 'Issues' })).toBeInTheDocument();
    await waitFor(() => expect(rows()).toHaveLength(6));
    const first = rows()[0]!;
    expect(within(first).getByRole('link')).toHaveAttribute('href', expect.stringMatching(/^#\/issues\/\d+/));
    expect(first).toHaveTextContent(/#\d+ · last seen/);
    expect(screen.getByRole('button', { name: /Open\s*6/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /Closed\s*0/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Ignored\s*0/ })).toBeInTheDocument();
    const kinds = new Set(rows().map((r) => r.querySelector('.label')?.textContent));
    expect(kinds).toEqual(new Set(['JavaScript', 'API call', 'Backend']));
  });

  it('is limited to the apps the caller has detail access to', async () => {
    renderAuthed(page(), tokenWith({ sub: 'c', journey_apps: ['catalog'] }));
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(screen.queryByText(/promoCode/)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /reading 'price'/ })).toBeInTheDocument();
  });

  it('says so when nothing matches, and offers to clear the filters', async () => {
    renderAuthed(page('q=no+such+thing'));
    expect(await screen.findByText('No issues match these filters.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Clear filters' })).toBeInTheDocument();
  });

  it('says there is nothing for a person with no app access', async () => {
    renderAuthed(page(), viewer());
    expect(await screen.findByText(/No open issues in this period/)).toBeInTheDocument();
  });

  it('puts the filters in the address: kind, sort, search and the Closed tab', async () => {
    const user = userEvent.setup();
    renderAuthed(page());
    await waitFor(() => expect(rows()).toHaveLength(6));
    await user.selectOptions(screen.getByLabelText('Kind of error'), 'api');
    expect(window.location.hash).toContain('source=api');
    await user.selectOptions(screen.getByLabelText('Sort by'), 'frequent');
    expect(window.location.hash).toContain('sort=frequent');
    await user.type(screen.getByRole('searchbox', { name: 'Search issues' }), 'price{Enter}');
    expect(window.location.hash).toContain('q=price');
    await user.click(screen.getByRole('button', { name: /Closed/ }));
    expect(window.location.hash).toContain('state=closed');
  });

  it('applies the filters it is given', async () => {
    renderAuthed(page('source=javascript&app=checkout'));
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(rows().every((r) => /JavaScript/.test(r.textContent ?? '') && !/checkout/.test(r.textContent ?? ''))).toBe(true); // the app is named in the menu, not repeated on each row
  });

  it('uses the same time range control, and opens on the past 30 days', async () => {
    renderAuthed(page());
    expect(await rangeButton()).toHaveAccessibleName('Time range: Past 30 days');
  });
});

describe('one issue', () => {
  const detail = (n = 4, q = '') => <IssueDetailPage number={n} params={new URLSearchParams(q)} />;

  it('shows the title, number, state, counts, the latest events with session links, and the releases', async () => {
    renderAuthed(detail());
    expect(await screen.findByRole('heading', { level: 1, name: /reading 'price'/ })).toHaveTextContent('#4');
    expect(screen.getByText('Open', { selector: '.iss-state' })).toBeInTheDocument();
    const tiles = screen.getByRole('region', { name: 'This issue in the period' });
    expect(tiles).toHaveTextContent('Events16');
    expect(tiles).toHaveTextContent('First release2.4.1');
    expect(screen.getByRole('link', { name: 'sess-4-1' })).toHaveAttribute('href', '#/sessions/sess-4-1');
    const rel = screen.getByRole('heading', { name: 'By release' }).closest('section')!;
    expect(within(rel).getByText('2.4.1')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '← All issues' })).toHaveAttribute('href', '#/issues');
  });

  it('marks the releases deployed in the period on the events chart, with the version', async () => {
    renderAuthed(detail());
    const chart = await screen.findByRole('img', { name: /Events per day/ });
    expect([...chart.querySelectorAll('.pf-release text')].map((t) => t.textContent)).toEqual(['2.4.1']);
    expect(chart.querySelector('.pf-release')).toHaveAttribute('aria-label', expect.stringMatching(/Release 2\.4\.1/));
    expect(screen.getByText('release first deployed')).toBeInTheDocument();
  });

  it('shows 10 latest events at first, and loads more on request until there are no more', async () => {
    const user = userEvent.setup();
    renderAuthed(detail()); // 16 events
    const section = (await screen.findByRole('heading', { name: 'Latest events' })).closest('section')!;
    await waitFor(() => expect(within(section).getAllByRole('row')).toHaveLength(11)); // header and 10
    expect(section).toHaveTextContent('Showing 10 events');
    await user.click(within(section).getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(within(section).getAllByRole('row')).toHaveLength(17));
    expect(within(section).getByRole('link', { name: 'sess-4-16' })).toBeInTheDocument();
    expect(section).toHaveTextContent('Showing 16 events: that is all of them in this period');
    expect(within(section).queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
  });

  it('has no Load more when the issue has 10 events or fewer', async () => {
    renderAuthed(detail(5)); // 7 events
    const section = (await screen.findByRole('heading', { name: 'Latest events' })).closest('section')!;
    await waitFor(() => expect(within(section).getAllByRole('row')).toHaveLength(8));
    expect(within(section).queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
  });

  it('closes and reopens an issue', async () => {
    const user = userEvent.setup();
    renderAuthed(detail(5));
    await user.click(await screen.findByRole('button', { name: 'Close issue' }));
    expect(await screen.findByText('Closed', { selector: '.iss-state' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reopen issue' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Reopen issue' }));
    expect(await screen.findByText('Open', { selector: '.iss-state' })).toBeInTheDocument();
  });

  it('moves a closed issue to the Closed tab of the list', async () => {
    const user = userEvent.setup();
    const first = renderAuthed(detail(5));
    await user.click(await screen.findByRole('button', { name: 'Close issue' }));
    await screen.findByRole('button', { name: 'Reopen issue' });
    first.unmount();
    renderAuthed(page('state=closed'));
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(rows()[0]).toHaveTextContent('promoCode');
    expect(screen.getByRole('button', { name: /Open\s*5/ })).toBeInTheDocument();
  });

  it('ignores an issue, which moves it to the Ignored tab, and reopens it', async () => {
    const user = userEvent.setup();
    const first = renderAuthed(detail(5));
    await user.click(await screen.findByRole('button', { name: 'Ignore issue' }));
    expect(await screen.findByText('Ignored', { selector: '.iss-state' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Close issue' })).not.toBeInTheDocument();
    first.unmount();
    renderAuthed(page('state=ignored'));
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(rows()[0]).toHaveTextContent('promoCode');
    expect(rows()[0]).toHaveTextContent(/ignored by a/);
    expect(screen.getByRole('button', { name: /Open\s*5/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Ignored\s*1/ })).toHaveAttribute('aria-pressed', 'true');
    expect(within(rows()[0]!).getByRole('img', { name: 'Ignored' })).toBeInTheDocument();
  });

  it('puts an ignored issue back in the open list when it is reopened, and says when there is nothing ignored', async () => {
    const user = userEvent.setup();
    const d = renderAuthed(detail(5));
    await user.click(await screen.findByRole('button', { name: 'Ignore issue' }));
    await user.click(await screen.findByRole('button', { name: 'Reopen issue' }));
    expect(await screen.findByText('Open', { selector: '.iss-state' })).toBeInTheDocument();
    d.unmount();
    renderAuthed(page('state=ignored'));
    expect(await screen.findByText(/No ignored issues in this period/)).toBeInTheDocument();
  });

  it('is not found for an issue in an app the caller cannot see', async () => {
    renderAuthed(detail(1), tokenWith({ sub: 'c', journey_apps: ['catalog'] }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/no such issue, or it belongs to an app you do not have detail access to/);
  });
});

describe('which kinds of error become issues', () => {
  it('lets an admin switch a kind off in Journey configuration, and the Issues page follows', async () => {
    const user = userEvent.setup();
    const first = renderAuthed(<ConfigurationPage />, admin());
    const sw = await screen.findByRole('switch', { name: 'API call errors become issues for all apps' });
    expect(sw).toBeChecked();
    await user.click(sw);
    await waitFor(() => expect(screen.getByRole('switch', { name: 'API call errors become issues for all apps' })).not.toBeChecked());
    expect(await screen.findByText(/API call errors no longer become issues for all apps/)).toBeInTheDocument();
    first.unmount();
    renderAuthed(page());
    await waitFor(() => expect(rows()).toHaveLength(4)); // the two API issues are gone
    expect(rows().some((r) => /API call/.test(r.textContent ?? ''))).toBe(false);
  });

  it('shows the switches, locked, to a person who is not an admin', async () => {
    renderAuthed(<ConfigurationPage />, tokenWith({ sub: 'c', journey_apps: ['catalog'] }));
    const sw = await screen.findByRole('switch', { name: 'JavaScript errors become issues for all apps' });
    expect(sw).toBeDisabled();
    expect(screen.getAllByText('Only admins can change these settings.')).not.toHaveLength(0);
  });
});
