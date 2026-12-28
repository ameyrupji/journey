import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ReleaseRow, ReleasesResponse } from '../src/api/types';
import { NAV_ITEMS } from '../src/lib/nav';
import { activeNow, adoptionOf, oldestFirst, releaseClass, shortUser, spanText } from '../src/lib/releases';
import { menuPath, parseHash } from '../src/lib/route';
import { resetMockCatalog } from '../src/mock/handler';
import { ReleasesPage } from '../src/pages/ReleasesPage';
import { renderAuthed, tokenWith, pickRange, rangeButton } from './helpers';

beforeEach(() => {
  resetMockCatalog();
  window.location.hash = '';
});

const row = (release: string, firstSeen: number, o: Partial<ReleaseRow> = {}): ReleaseRow => ({ release, firstSeen, lastSeen: firstSeen, sessions: 10, active: 0, status: 'outdated', ...o });

describe('release helpers', () => {
  const rows = [row('2.4.2', 300, { status: 'latest', active: 5 }), row('2.4.0', 100, { active: 1 }), row('2.4.1', 200, { active: 2 })];
  it('order releases by deploy time and colour them by age, newest blue', () => {
    expect(oldestFirst(rows).map((r) => r.release)).toEqual(['2.4.0', '2.4.1', '2.4.2']);
    expect([releaseClass('2.4.2', rows), releaseClass('2.4.1', rows), releaseClass('2.4.0', rows)]).toEqual(['rel-c0', 'rel-c1', 'rel-c2']);
  });
  it('work out the share on the latest release, and who is active now on which', () => {
    expect(adoptionOf({ '2.4.2': 30, '2.4.1': 10 }, '2.4.2')).toEqual({ onLatest: 30, onOlder: 10, share: 75 });
    expect(adoptionOf({}, '2.4.2').share).toBeUndefined();
    expect(activeNow({ latest: '2.4.2', releases: rows } as ReleasesResponse)).toEqual({ latest: 5, older: 3 });
  });
  it('write short spans and users', () => {
    expect([spanText(20_000), spanText(5 * 60_000), spanText(3 * 3600_000 + 20 * 60_000), spanText(30 * 3600_000), spanText(72 * 3600_000)]).toEqual(['under a minute', '5 min', '3 h 20 min', '30 h', '3 days']);
    expect([shortUser('a1b2c3d4e5f6'), shortUser('')]).toEqual(['a1b2c3d4', '—']);
  });
  it('is a live menu item and route', () => {
    expect(parseHash('#/releases')).toMatchObject({ name: 'releases' });
    expect(menuPath(parseHash('#/releases'))).toBe('/releases');
    expect(NAV_ITEMS.find((i) => i.id === 'releases')?.live).toBe(true);
  });
});

describe('the Releases page', () => {
  const page = (q = '') => <ReleasesPage params={new URLSearchParams(q)} />;

  it('says which micro app it shows when one is picked in the menu', async () => {
    renderAuthed(page('app=checkout'));
    expect(await screen.findByText(/Showing/)).toHaveTextContent('Showing checkout only');
  });

  it('names the latest release, stacks sessions by release with a line at each deploy, and lists releases newest first', async () => {
    renderAuthed(page());
    expect(await screen.findByRole('heading', { level: 1, name: 'Releases' })).toBeInTheDocument();
    const tiles = await screen.findByRole('region', { name: 'Key numbers' });
    expect(tiles).toHaveTextContent('Latest release2.4.2');
    expect(tiles).toHaveTextContent('Active now on older3');
    const chart = screen.getByRole('img', { name: /Active sessions per day by release/ });
    expect(chart.querySelectorAll('.rel-bar').length).toBeGreaterThan(10);
    expect([...chart.querySelectorAll('.pf-release text')].map((t) => t.textContent)).toEqual(['2.4.1', '2.4.2']);
    const section = screen.getByRole('heading', { name: 'Releases', level: 2 }).closest('section')!;
    const rows = within(section).getAllByRole('row').slice(1);
    expect(rows.map((r) => within(r).getByRole('rowheader').textContent?.trim())).toEqual(['2.4.2', '2.4.1', '2.4.0']);
    expect(rows[0]).toHaveTextContent('Latest');
    expect(rows[1]).toHaveTextContent('Outdated');
  });

  it('lists who is still on an older release, saying whether they never reloaded or were served the old build', async () => {
    renderAuthed(page());
    const section = (await screen.findByRole('heading', { name: 'Still on an older release' })).closest('section')!;
    await waitFor(() => expect(within(section).getAllByRole('row')).toHaveLength(11)); // the header and ten sessions
    const rows = within(section).getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('2.4.1');
    expect(within(rows[0]!).getByText('Never reloaded')).toBeInTheDocument();
    expect(within(rows[1]!).getByText('Served the old build')).toBeInTheDocument();
    expect(within(rows[0]!).getByRole('link', { name: 'sess-old-1' })).toHaveAttribute('href', '#/sessions/sess-old-1');
    expect(rows[0]).toHaveTextContent('a1b2c3d4'); // a pseudonym, not a name
    expect(rows[0]).toHaveTextContent('Safari');
    const tiles = screen.getByRole('region', { name: 'Key numbers' });
    expect(tiles).toHaveTextContent('Still on older since deploy146 users');
  });

  it('hides browser and device for an app the caller has no detail access to, but still lists the session', async () => {
    renderAuthed(page(), tokenWith({ sub: 'c', journey_apps: ['checkout'] }));
    const section = (await screen.findByRole('heading', { name: 'Still on an older release' })).closest('section')!;
    await waitFor(() => expect(within(section).getAllByRole('row')).toHaveLength(11));
    const rows = within(section).getAllByRole('row').slice(1);
    expect(rows[0]).not.toHaveTextContent('Safari'); // catalog: no detail
    expect(rows[1]).toHaveTextContent('Google Chrome'); // checkout: detail
    expect(within(rows[0]!).getByRole('link', { name: 'sess-old-1' })).toBeInTheDocument();
  });

  it('uses the same time range control as Issues and Performance', async () => {
    const user = userEvent.setup();
    renderAuthed(page());
    expect(await rangeButton()).toHaveAccessibleName('Time range: Past 30 days');
    await pickRange(user, 'Past 24 hours');
    expect(window.location.hash).toContain('range=24h');
  });
});

describe('the sessions still on an older release, ten at a time', () => {
  it('lists ten, says how many there are, and shows ten more on request until all are shown', async () => {
    const user = userEvent.setup();
    renderAuthed(<ReleasesPage params={new URLSearchParams('')} />);
    const section = (await screen.findByRole('heading', { name: 'Still on an older release' })).closest('section')!;
    await waitFor(() => expect(within(section).getAllByRole('row')).toHaveLength(11));
    expect(section).toHaveTextContent('Showing 10 of 14 sessions');
    await user.click(within(section).getByRole('button', { name: 'Show 4 more' })); // only as many as are left
    await waitFor(() => expect(within(section).getAllByRole('row')).toHaveLength(15));
    expect(section).toHaveTextContent('Showing 14 of 14 sessions');
    expect(within(section).queryByRole('button', { name: /Show .* more/ })).not.toBeInTheDocument();
    expect(within(section).getByRole('link', { name: 'sess-old-14' })).toBeInTheDocument();
  });
});
