import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const replayerCalls: string[] = [];
vi.mock('rrweb', () => ({
  Replayer: class {
    wrapper = document.createElement('div');
    constructor(public events: Array<{ timestamp: number }>) {
      replayerCalls.push('new');
    }
    getMetaData() {
      const first = this.events[0]!.timestamp;
      const last = this.events[this.events.length - 1]!.timestamp;
      return { startTime: first, endTime: last, totalTime: last - first };
    }
    getCurrentTime() {
      return 0;
    }
    on() {}
    play(t?: number) {
      replayerCalls.push(`play:${t}`);
    }
    pause(t?: number) {
      replayerCalls.push(`pause:${t}`);
    }
    setConfig() {}
    destroy() {
      replayerCalls.push('destroy');
    }
  },
}));
vi.mock('rrweb/dist/style.css', () => ({}));

import { App } from '../src/App';

import { createMockFetch, resetMockCatalog } from '../src/mock/handler';
import { admin, chooseAction, claimsOnly, renderAuthed, viewer } from './helpers';
import { render } from '@testing-library/react';
import { OverviewPage } from '../src/pages/OverviewPage';
import { SessionsPage } from '../src/pages/SessionsPage';
import { LoginPage } from '../src/pages/LoginPage';
import { AuthProvider } from '../src/auth';

beforeEach(() => {
  replayerCalls.length = 0;
});

describe('login', () => {
  it('signs in with just a username, through the demo auth service', async () => {
    const user = userEvent.setup();
    const t = admin();
    const calls: { url: string; body: string }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, body: String(init.body) });
      return String(init.body).includes('bad') ? new Response(JSON.stringify({ error: 'Enter a username.' }), { status: 400 }) : new Response(JSON.stringify({ username: 'admin', token: t }));
    });
    render(
      <AuthProvider fetchImpl={createMockFetch(0)}>
        <LoginPage />
      </AuthProvider>,
    );
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeDisabled();
    await user.type(screen.getByLabelText('Username'), 'bad name');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Enter a username.');
    await user.clear(screen.getByLabelText('Username'));
    await user.type(screen.getByLabelText('Username'), 'admin');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await vi.waitFor(() => expect(sessionStorage.getItem('journey.ui.token')).toBe(t));
    expect(calls.at(-1)).toEqual({ url: '/auth/api/journey/login', body: JSON.stringify({ username: 'admin' }) });
    vi.unstubAllGlobals();
  });

  it('offers demo sign-ins in mock mode', async () => {
    const user = userEvent.setup();
    render(
      <AuthProvider>
        <LoginPage />
      </AuthProvider>,
    );
    await user.click(screen.getByRole('button', { name: /Admin/ }));
    expect(sessionStorage.getItem('journey.ui.token')).toBeTruthy();
    expect(window.location.hash).toBe('#/');
  });
});

describe('sessions and the daily overview', () => {
  it('shows results for a username from the URL and links to sessions', async () => {
    renderAuthed(<SessionsPage params={new URLSearchParams('by=username&q=alice')} />);
    const table = await screen.findByRole('table');
    const links = within(table).getAllByRole('link', { name: /^s-/ });
    expect(links.map((l) => l.textContent)).toEqual(['s-1001', 's-1002']);
    expect(links[0]).toHaveAttribute('href', '#/sessions/s-1001');
  });

  it('explains when nothing matches', async () => {
    renderAuthed(<SessionsPage params={new URLSearchParams('by=username&q=nobody')} />);
    expect(await screen.findByText(/No sessions match these filters/)).toBeInTheDocument();
  });

  it('submitting the form updates the URL', async () => {
    const user = userEvent.setup();
    renderAuthed(<SessionsPage params={new URLSearchParams()} />);
    await user.type(screen.getByLabelText(/Username \(exact match\)/), 'bob');
    await user.click(screen.getByRole('button', { name: 'Search' }));
    expect(window.location.hash).toContain('/sessions?');
    expect(window.location.hash).toContain('q=bob');
    expect(window.location.hash).toContain('by=username');
  });

  it('Sessions has a header like Pages and Heat maps: a title and a line about what the page is for', async () => {
    renderAuthed(<SessionsPage params={new URLSearchParams()} />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Sessions' })).toBeInTheDocument();
    const head = document.querySelector('.catalog-head')!;
    expect(head.querySelector('h1')!.textContent).toBe('Sessions');
    expect(head.querySelector('p')!.textContent).toMatch(/Every recorded session.*open one to replay it/);
    expect(head.nextElementSibling).toHaveAttribute('aria-label', 'Filters'); // the filters follow it, as on the other pages
  });

  it('Sessions lists the recent sessions with clicks, rage clicks and a playback link, and no outcome, score, replay or path', async () => {
    renderAuthed(<SessionsPage params={new URLSearchParams()} />);
    const table = await screen.findByRole('table');
    const heads = within(table).getAllByRole('columnheader').map((h) => h.textContent);
    expect(heads).toEqual(['Session', 'Started', 'Duration', 'API p95', 'Errors', 'Page clicks', 'Rage clicks', 'Feedback', 'Playback']);
    const first = within(table).getAllByRole('row')[1]!;
    expect(within(first).getAllByRole('cell').map((c) => c.textContent).slice(4, 6)).toEqual([expect.stringMatching(/^\d+$/), expect.stringMatching(/^\d+$/)]);
    expect(within(table).getAllByRole('link', { name: /^Play session/ }).length).toBeGreaterThan(0);
    expect(within(table).queryByText('Converted')).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Key numbers' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Funnel' })).not.toBeInTheDocument();
  });

  it('the Overview shows the period against the one before it, with no funnel and no session table', async () => {
    renderAuthed(<OverviewPage params={new URLSearchParams('range=custom&from=2026-11-17&to=2026-11-23')} />);
    const kpis = await screen.findByRole('region', { name: 'Key numbers' });
    await waitFor(() => expect(within(kpis).getByText('Sessions').nextSibling).toHaveTextContent('4'));
    expect(screen.getByRole('heading', { name: 'Sessions per day' })).toBeInTheDocument();
    expect(screen.queryByText('Funnel')).not.toBeInTheDocument();
    expect(screen.queryByRole('table', { name: 'Sessions, newest first' })).not.toBeInTheDocument();
  });

  it('filters by outcome on the client', async () => {
    renderAuthed(<SessionsPage params={new URLSearchParams('outcome=Converted')} />);
    const table = await screen.findByRole('table');
    expect(within(table).getAllByRole('link', { name: /^s-/ }).map((l) => l.textContent)).toEqual(['s-1001']);
  });
});

describe('session page (full app)', () => {
  const feedOf = async () => within(await screen.findByRole('list', { name: 'Activity' }));

  it('admin: header, Events as the first tab with no Journey tab, and a replay that seeks from the feed', async () => {
    sessionStorage.setItem('journey.ui.token', admin());
    window.location.hash = '#/sessions/s-1003';
    const user = userEvent.setup();
    render(<App fetchImpl={createMockFetch(0)} />);
    expect(await screen.findByRole('heading', { name: /bob/ })).toBeInTheDocument();
    expect(await screen.findByText(/Chrome, Mac OS X, Desktop/)).toBeInTheDocument(); // from session.start
    expect(screen.getByText('pay_as_you_go')).toBeInTheDocument(); // from session.metadata
    const summary = within(screen.getByLabelText('Session summary'));
    expect(summary.getByText(/2\.4\.1 \(canary\)/)).toBeInTheDocument(); // the release (and build) the SDK reported
    expect(summary.getByText('staging')).toBeInTheDocument(); // and where it ran
    expect(screen.getByText('4g · 9.5 Mbps · 50 ms')).toBeInTheDocument(); // network quality
    const tabs = within(screen.getByRole('tablist', { name: 'Event source' })).getAllByRole('tab');
    expect(tabs.map((t) => t.textContent?.replace(/\d+$/, ''))).toEqual(['Breadcrumbs', 'Console', 'Network', 'Backend']); // Performance sits above the player
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('tab', { name: 'Journey' })).not.toBeInTheDocument();
    expect(screen.queryByRole('complementary', { name: 'Activity' })).not.toBeInTheDocument(); // no separate side panel any more
    await waitFor(() => expect(replayerCalls).toContain('new'));

    const feed = await feedOf();
    expect(document.querySelectorAll('.act.locked')).toHaveLength(0);
    await user.click(feed.getAllByText('Clicked')[0]!);
    await waitFor(() => expect(replayerCalls.some((c) => c.startsWith('pause:'))).toBe(true));
    expect(screen.getByLabelText('Event envelope JSON')).toHaveTextContent(/"event_id"/);
  });

  it('claims analyst: rows for apps without access are locked, and replay is limited to the allowed app', async () => {
    sessionStorage.setItem('journey.ui.token', claimsOnly());
    window.location.hash = '#/sessions/s-1001';
    render(<App fetchImpl={createMockFetch(0)} />);
    await screen.findByRole('heading', { name: /alice/ });
    await feedOf();
    expect(document.querySelectorAll('.act.locked').length).toBeGreaterThan(0);
    expect(screen.getAllByText(/detail restricted \(billing\)/).length).toBeGreaterThan(0);
    expect(screen.queryByLabelText('Replay app')).not.toBeInTheDocument(); // only one app to choose from
    await waitFor(() => expect(replayerCalls).toContain('new'));
  });

  it('viewer: sees the page visits but no element names, rage clicks or browser facts, and replay is unavailable', async () => {
    sessionStorage.setItem('journey.ui.token', viewer());
    window.location.hash = '#/sessions/s-1001';
    render(<App fetchImpl={createMockFetch(0)} />);
    expect(await screen.findByText('User hidden')).toBeInTheDocument();
    const feed = await feedOf();
    expect(feed.getAllByText('Visited').length).toBeGreaterThan(0); // the skeleton route stays visible
    expect(screen.getByText(/Replay needs detail access/)).toBeInTheDocument();
    expect(document.querySelectorAll('.act-click:not(.locked)')).toHaveLength(0);
    expect(document.querySelectorAll('.act-click.locked').length).toBeGreaterThan(0);
    expect(replayerCalls).not.toContain('new');
    expect(screen.queryByText(/Chrome, Mac OS X/)).not.toBeInTheDocument();
    expect(feed.queryByText(/Clicks$/)).not.toBeInTheDocument();
  });

  it('the feed shows page visits with timings and flags the rage click; clicking it seeks the replay', async () => {
    sessionStorage.setItem('journey.ui.token', admin());
    window.location.hash = '#/sessions/s-1003';
    const user = userEvent.setup();
    render(<App fetchImpl={createMockFetch(0)} />);
    const feed = await feedOf();
    expect((await feed.findAllByText('Visited')).length).toBeGreaterThan(0);
    expect(feed.getAllByText('Largest contentful paint').length).toBeGreaterThan(0);
    expect(feed.getAllByText('3,100ms').length).toBeGreaterThan(0);
    const rage = feed.getByText('5 Clicks');
    expect(rage.closest('li')).toHaveClass('tone-bad');
    await waitFor(() => expect(replayerCalls).toContain('new'));
    await user.click(rage);
    await waitFor(() => expect(replayerCalls.some((c) => c.startsWith('pause:'))).toBe(true));
    expect(rage.closest('li')).toHaveClass('is-selected');
    await user.type(screen.getByPlaceholderText(/Search \d+ events/), 'input');
    expect(feed.queryByText('5 Clicks')).not.toBeInTheDocument();
  });

  it('bottom tabs: console with levels and a keyword filter, network and backend; performance sits above the player', async () => {
    sessionStorage.setItem('journey.ui.token', admin());
    window.location.hash = '#/sessions/s-1003';
    const user = userEvent.setup();
    render(<App fetchImpl={createMockFetch(0)} />);
    await user.click(await screen.findByRole('tab', { name: /^Console/ }));
    expect(await screen.findByText('payment token refresh deferred, retrying')).toBeInTheDocument();
    expect(screen.getByText('TransferError: balance check failed')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^ERRORS/ }));
    expect(screen.queryByText('payment token refresh deferred, retrying')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'ALL' }));
    await user.type(screen.getByPlaceholderText('Filter by keyword'), 'balance');
    expect(screen.queryByText('payment token refresh deferred, retrying')).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Network' }));
    expect(screen.getByText('Failed calls')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /API waterfall/ })).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Performance' })).not.toBeInTheDocument();
    const perfSection = document.querySelector<HTMLElement>('.perf-section')!;
    expect(perfSection.compareDocumentPosition(document.querySelector('.player-console, .tickbar')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy(); // above the player
    const timings = within(screen.getByRole('list', { name: 'Page timings' }));
    expect(timings.getByText('main#app > section.hero > img.banner')).toBeInTheDocument(); // the element behind the slow LCP
    expect(timings.getByText('Largest contentful paint')).toBeInTheDocument();
    expect(timings.getByText('Needs work')).toBeInTheDocument(); // LCP 3.1 s is between good and poor
    expect(screen.getByText(/long task,/)).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Backend' }));
    expect(screen.getByText('Server p95')).toBeInTheDocument();
  });

  describe('timeline links to the tabs', () => {
    const open = async () => {
      sessionStorage.setItem('journey.ui.token', admin());
      window.location.hash = '#/sessions/s-1003';
      const user = userEvent.setup();
      render(<App fetchImpl={createMockFetch(0)} />);
      await screen.findByRole('tab', { name: 'Backend' });
      await waitFor(() => expect(document.querySelectorAll('.layer-backend .lt').length).toBeGreaterThan(0));
      return user;
    };
    const selectedTab = () => screen.getByRole('tab', { selected: true }).textContent;

    it('a Backend layer marker opens the Backend tab on that span, with its details', async () => {
      const user = await open();
      await user.click(screen.getByRole('tab', { name: /^Console/ }));
      await user.click(document.querySelector('.layer-backend .lt')!);
      expect(selectedTab()).toBe('Backend');
      expect(await screen.findByRole('complementary', { name: 'Event envelope' })).toBeInTheDocument();
    });

    it('a Frontend layer marker opens the Network tab', async () => {
      const user = await open();
      await user.click(document.querySelector('.layer-frontend .lt')!);
      expect(selectedTab()).toBe('Network');
    });

    it('a Journey layer marker opens the Breadcrumbs tab', async () => {
      const user = await open();
      await user.click(screen.getByRole('tab', { name: 'Network' }));
      await user.click(document.querySelector('.layer-journey .lt')!);
      expect(selectedTab()).toBe('Breadcrumbs');
    });

    it('clicking the same marker again reopens the details after they were closed', async () => {
      const user = await open();
      await user.click(document.querySelector('.layer-backend .lt')!);
      await user.click(await screen.findByRole('button', { name: 'Close event envelope' }));
      expect(screen.queryByRole('complementary', { name: 'Event envelope' })).not.toBeInTheDocument();
      await user.click(document.querySelector('.layer-backend .lt')!);
      expect(await screen.findByRole('complementary', { name: 'Event envelope' })).toBeInTheDocument();
    });
  });

  it('a backend request shows where it ran: release, container, host and runtime', async () => {
    sessionStorage.setItem('journey.ui.token', admin());
    window.location.hash = '#/sessions/s-1003';
    const user = userEvent.setup();
    render(<App fetchImpl={createMockFetch(0)} />);
    await user.click(await screen.findByRole('tab', { name: 'Backend' }));
    await user.click(screen.getByRole('button', { name: 'List' })); // the Backend tab opens on the waterfall
    const rows = await screen.findAllByRole('option');
    await user.click(rows.find((r) => /claims-api|GET \/api\/claims/.test(r.textContent ?? '') && /trace/.test(r.textContent ?? ''))!);
    const service = await screen.findByRole('region', { name: 'Service' });
    expect(within(service).getByText('claims-api-7d9f')).toBeInTheDocument();
    expect(within(service).getByText('3.1.0')).toBeInTheDocument();
    expect(within(service).getByText('registry.example.com/claims-api:3.1.0')).toBeInTheDocument();
    expect(within(service).getByText('OpenJDK Runtime Environment 21.0.5')).toBeInTheDocument();
  });

  describe('backend view and the API catalog', () => {
    const openBackend = async (token = admin(), fetchImpl = createMockFetch(0), grouped = true) => {
      sessionStorage.setItem('journey.ui.token', token);
      window.location.hash = '#/sessions/s-1003';
      const user = userEvent.setup();
      render(<App fetchImpl={fetchImpl} />);
      await user.click(await screen.findByRole('tab', { name: 'Backend' }));
      await user.click(screen.getByRole('button', { name: 'List' })); // the Backend tab opens on the waterfall
      if (grouped) await user.click(screen.getByLabelText('Group by app')); // grouping is off by default
      return user;
    };

    it('groups spans by app and lists unmapped services first; team, category and contact are in the hover card, not the header', async () => {
      const user = await openBackend();
      await screen.findByText(/No app in the catalog for:/);
      const heads = [...document.querySelectorAll('.app-group > summary')].map((h) => h.textContent ?? '');
      expect(heads).toHaveLength(3);
      expect(heads[0]).toMatch(/Unmapped services/);
      expect(heads[1]).toMatch(/Billing.*APP-2002.*3 spans.*1 failed/);
      expect(heads[2]).toMatch(/Claims Portal.*APP-1001/);
      expect(heads.join(' ')).not.toMatch(/Payments|Claims Platform|#payments-oncall|claims-platform@/); // those live in the popup
      expect(document.querySelector('.app-group.is-unmapped')!.textContent).toMatch(/No app in the catalog for:.*inventory-api/);
      await user.hover(screen.getAllByText('Claims Portal', { selector: '.app-group .app-name' })[0]!);
      const card = await screen.findByRole('tooltip');
      expect(within(card).getByRole('link', { name: 'claims-platform@example.com' })).toHaveAttribute('href', 'mailto:claims-platform@example.com');
      expect(card).toHaveTextContent(/Claims Platform/);
      expect(card).toHaveTextContent(/claims/);
      await user.unhover(screen.getAllByText('Claims Portal', { selector: '.app-group .app-name' })[0]!);
      await user.hover(screen.getAllByText('Billing', { selector: '.app-group .app-name' })[0]!);
      expect(within(await screen.findByRole('tooltip')).getByText('#payments-oncall').closest('a')).toBeNull(); // a channel is text, not a link
      const chip = screen.getByText('Unmapped services', { selector: 'small' }).closest('.pill-stat')!;
      expect(chip).toHaveTextContent('1');
    });

    it('filters by app, team and category, and clears the filters', async () => {
      const user = await openBackend();
      await user.selectOptions(screen.getByLabelText('Filter by team'), 'Payments');
      expect([...document.querySelectorAll('.app-group .app-name')].map((n) => n.textContent)).toEqual(['Billing']);
      await user.click(screen.getByRole('button', { name: 'Clear filters' }));
      expect(document.querySelectorAll('.app-group')).toHaveLength(3);
      await user.selectOptions(screen.getByLabelText('Filter by category'), 'claims');
      expect([...document.querySelectorAll('.app-group .app-name')].map((n) => n.textContent)).toEqual(['Claims Portal']);
      await user.selectOptions(screen.getByLabelText('Filter by category'), '');
      await user.selectOptions(screen.getByLabelText('Filter by app'), 'unmapped');
      expect([...document.querySelectorAll('.app-group .app-name')].map((n) => n.textContent)).toEqual(['Unmapped services']);
    });

    it('can list spans flat, with the app on each row', async () => {
      const user = await openBackend(admin(), createMockFetch(0), false);
      expect(document.querySelectorAll('.app-group')).toHaveLength(0);
      const list = within(screen.getByRole('listbox', { name: 'Events' }));
      expect(list.getAllByText('Claims Portal').length).toBeGreaterThan(0);
      expect(list.getAllByText('Billing').length).toBeGreaterThan(0);
      expect(list.queryByText('inventory-api')).not.toBeInTheDocument(); // an unmapped span has no app chip
    });

    it('still shows apps to a viewer without detail access, because the service name is skeleton', async () => {
      await openBackend(viewer());
      expect([...document.querySelectorAll('.app-group > summary')].map((h) => h.textContent).join(' ')).toMatch(/Claims Portal/);
      // the app label is organisation metadata; the span detail stays locked
      expect(document.querySelectorAll('.app-group .ev:not(.locked)')).toHaveLength(0);
    });

    it('keeps working when the catalog cannot be loaded', async () => {
      const mock = createMockFetch(0);
      const failing: typeof fetch = (input, init) => (String(input).includes('/v1/catalog/') ? Promise.resolve(new Response('{}', { status: 500 })) : mock(input, init));
      await openBackend(admin(), failing);
      expect(await screen.findByText(/API catalog could not be loaded/)).toBeInTheDocument();
      expect(screen.getByText('Server p95')).toBeInTheDocument();
    });


    it('shows the app details when the app pill is hovered, and hides them again', async () => {
      const user = await openBackend();
      await screen.findByText(/No app in the catalog for:/);
      const pill = screen.getAllByText('Billing', { selector: '.app-pill' })[0]!;
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
      await user.hover(pill);
      const card = await screen.findByRole('tooltip');
      expect(card.parentElement).toBe(document.body); // not inside the virtualized, transformed list rows
      expect(card).toHaveTextContent(/billing-api/);
      expect(card).toHaveTextContent(/APP-2002/);
      expect(card).toHaveTextContent('/api/billing');
      expect(card).toHaveTextContent('Payments');
      expect(card).toHaveTextContent('#payments-oncall');
      await user.unhover(pill);
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    });


    it('shows the app details when the app name on a group header is hovered', async () => {
      const user = await openBackend();
      await screen.findByText(/No app in the catalog for:/);
      const name = screen.getAllByText('Billing', { selector: '.app-group .app-name' })[0]!;
      await user.hover(name);
      const card = await screen.findByRole('tooltip');
      expect(card).toHaveTextContent(/billing-api/);
      expect(card).toHaveTextContent('/api/billing');
      expect(card).toHaveTextContent('#payments-oncall');
    });

    describe('nested spans', () => {
      const rows = () => [...document.querySelectorAll<HTMLElement>('.ev')].map((r) => `${r.dataset.depth ?? '-'}:${r.querySelector('.ev-n')?.textContent}`);

      it('indents child spans under their parent, with the real span name, and can collapse them', async () => {
        const user = await openBackend(admin(), createMockFetch(0), false);
        await screen.findByText('Server p95');
        const all = rows();
        const i = all.indexOf('0:trace'); // the claims server span is first
        expect(all).toEqual(expect.arrayContaining(['1:db.query items', '1:payments.authorize', '2:POST demo-pay']));
        expect(all.indexOf('1:payments.authorize')).toBe(all.indexOf('0:trace', all.indexOf('1:db.query items') + 1) + 1); // right under its billing request
        expect(i).toBeGreaterThanOrEqual(0);

        await user.click(screen.getByRole('button', { name: /Collapse payments\.authorize \(1 child span\)/ }));
        expect(rows()).not.toContain('2:POST demo-pay');
        expect(screen.getByRole('button', { name: /Expand payments\.authorize/ })).toHaveAttribute('aria-expanded', 'false');
        await user.click(screen.getByRole('button', { name: /Expand payments\.authorize/ }));
        expect(rows()).toContain('2:POST demo-pay');
      });

      it('collapse all / expand all, and the Nest spans switch', async () => {
        const user = await openBackend(admin(), createMockFetch(0), false);
        await screen.findByText('Server p95');
        await user.click(screen.getByRole('button', { name: 'Collapse all' }));
        expect(rows().filter((r) => !r.startsWith('0:'))).toEqual([]);
        await user.click(screen.getByRole('button', { name: 'Expand all' }));
        expect(rows()).toContain('2:POST demo-pay');
        await user.click(screen.getByLabelText('Nest spans'));
        expect(rows().every((r) => r.startsWith('-:'))).toBe(true); // flat again, no indentation
        expect(screen.queryByRole('button', { name: /Collapse payments/ })).not.toBeInTheDocument();
      });

      it('stays flat for a viewer without detail, because span ids and parents are detail', async () => {
        await openBackend(viewer(), createMockFetch(0), false);
        await screen.findByText('Server p95');
        expect(screen.queryByLabelText('Nest spans')).not.toBeInTheDocument();
        expect(rows().every((r) => r.startsWith('-:'))).toBe(true);
      });
    });

    it('gives admins a link to the API catalog for each service, and nobody else', async () => {
      await openBackend();
      expect(await screen.findByRole('link', { name: 'Map inventory-api in the API catalog' })).toHaveAttribute('href', '#/catalog/new?service=inventory-api'); // not in the catalog yet: add it
      expect(screen.getByRole('link', { name: 'Edit claims-api in the API catalog' })).toHaveAttribute('href', '#/catalog/edit?service=claims-api'); // in it: change it
    });

    it('shows no catalog links to someone who is not an admin', async () => {
      await openBackend(viewer());
      await screen.findByText(/No app in the catalog for:/);
      expect(screen.queryByRole('link', { name: /in the API catalog/ })).not.toBeInTheDocument();
    });
  });

  describe('API catalog page', () => {
    beforeEach(() => resetMockCatalog());
    const openPage = async (token = admin(), hash = '#/catalog', fetchImpl = createMockFetch(0)) => {
      sessionStorage.setItem('journey.ui.token', token);
      window.location.hash = hash;
      const user = userEvent.setup();
      render(<App fetchImpl={fetchImpl} />);
      await screen.findByRole('table', { name: 'API catalog' });
      await screen.findByText('claims-api');
      return user;
    };
    const rowOf = (service: string) => screen.getByRole('rowheader', { name: service }).closest('tr') as HTMLElement;

    it('lists every service with its app, team, contact and where the data came from', async () => {
      await openPage();
      const row = rowOf('billing-api');
      expect(row).toHaveTextContent(/\/api\/billing.*APP-2002.*Billing.*Payments.*#payments-oncall.*billing.*Imported, edited: team/);
      expect(within(rowOf('claims-api')).getByRole('link', { name: 'claims-platform@example.com' })).toHaveAttribute('href', 'mailto:claims-platform@example.com');
    });

    it('shows the API URL, and its edit page refuses one that is not a path or an http(s) URL', async () => {
      const user = await openPage();
      expect(rowOf('claims-api')).toHaveTextContent('https://api.example.com/api/claims');
      await user.click(screen.getByRole('link', { name: 'Edit billing-api' }));
      expect(window.location.hash).toBe('#/catalog/edit?service=billing-api');
      expect(screen.queryByRole('table', { name: 'API catalog' })).not.toBeInTheDocument(); // a page of its own, not a row in the grid
      const form = within(await screen.findByRole('form', { name: 'Edit service' }));
      const url = form.getByLabelText('API URL');
      await user.clear(url);
      await user.type(url, 'javascript:alert(1)');
      expect(await form.findByRole('alert')).toHaveTextContent(/path starting with \//);
      expect(form.getByRole('button', { name: 'Save changes' })).toBeDisabled();
      await user.clear(url);
      await user.type(url, '/api/bill');
      await user.click(form.getByRole('button', { name: 'Save changes' }));
      await waitFor(() => expect(window.location.hash).toBe('#/catalog?edited=billing-api'));
      await screen.findByRole('table', { name: 'API catalog' });
      await waitFor(() => expect(rowOf('billing-api')).toHaveTextContent('/api/bill'));
      expect(screen.getByRole('status')).toHaveTextContent('Saved billing-api.');
    });

    it('searches and filters the grid', async () => {
      const user = await openPage();
      await user.type(screen.getByRole('searchbox'), 'claims');
      expect(screen.queryByText('billing-api')).not.toBeInTheDocument();
      await user.clear(screen.getByRole('searchbox'));
      await user.selectOptions(screen.getByLabelText('Filter by team'), 'Payments');
      expect(screen.queryByText('claims-api')).not.toBeInTheDocument();
      expect(screen.getByText('billing-api')).toBeInTheDocument();
    });

    it('lets an admin change a service on its own page (the name fixed, the values filled in), and reset it to the imported value after asking', async () => {
      const user = await openPage();
      await user.click(screen.getByRole('link', { name: 'Edit billing-api' }));
      const form = within(await screen.findByRole('form', { name: 'Edit service' }));
      expect(form.getByLabelText('Service name')).toBeDisabled(); // the service is what the catalog is about
      expect(form.getByLabelText('Service name')).toHaveValue('billing-api');
      expect(form.getByLabelText('Team')).toHaveValue('Payments'); // the current values are there to change
      await user.clear(form.getByLabelText('Team'));
      await user.type(form.getByLabelText('Team'), 'Finance');
      await user.click(form.getByRole('button', { name: 'Save changes' }));
      await waitFor(() => expect(rowOf('billing-api')).toHaveTextContent(/Finance/));
      await chooseAction(user, 'billing-api', 'Reset to imported'); // in the row's "⋯" menu, which only a changed service has
      const ask = await screen.findByRole('alertdialog', { name: 'Reset billing-api?' });
      await user.click(within(ask).getByRole('button', { name: 'Keep' }));
      expect(rowOf('billing-api')).toHaveTextContent(/Finance/);
      await chooseAction(user, 'billing-api', 'Reset to imported');
      await user.click(within(await screen.findByRole('alertdialog', { name: 'Reset billing-api?' })).getByRole('button', { name: 'Reset it' }));
      await waitFor(() => expect(rowOf('billing-api')).toHaveTextContent(/Payments/));
      expect(rowOf('billing-api')).not.toHaveTextContent(/Finance/);
      expect(screen.getByRole('status')).toHaveTextContent('Reset billing-api.');
    });

    it('offers no reset for a service nobody has changed, and has at most an Edit link and a menu in a row', async () => {
      await openPage();
      expect(within(rowOf('claims-api')).queryByRole('button', { name: /^Actions for / })).not.toBeInTheDocument();
      expect(within(rowOf('billing-api')).getAllByRole('button')).toHaveLength(1); // the "⋯" menu: the Edit is a link
    });

    it('cancelling the edit goes back to the grid, a service that is not there is said so, and an old link finds the edit page', async () => {
      const user = await openPage();
      await user.click(screen.getByRole('link', { name: 'Edit billing-api' }));
      await user.click(await screen.findByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(window.location.hash).toBe('#/catalog'));
      cleanup();
      sessionStorage.setItem('journey.ui.token', admin());
      window.location.hash = '#/catalog/edit?service=nope-api';
      render(<App fetchImpl={createMockFetch(0)} />);
      expect(await screen.findByText(/There is no service “nope-api” in the catalog/)).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Add it' })).toHaveAttribute('href', '#/catalog/new?service=nope-api');
      cleanup();
      window.location.hash = '#/catalog?service=billing-api'; // a link made before edit had a page
      render(<App fetchImpl={createMockFetch(0)} />);
      await screen.findByRole('form', { name: 'Edit service' });
      expect(window.location.hash).toBe('#/catalog/edit?service=billing-api');
    });

    it('adds a service by hand, and refuses one with no app id or name', async () => {
      const user = await openPage();
      await user.click(screen.getByRole('link', { name: 'Add service' })); // a page of its own, not a row in the grid
      expect(window.location.hash).toBe('#/catalog/new');
      expect(screen.queryByRole('table', { name: 'API catalog' })).not.toBeInTheDocument();
      const form = within(await screen.findByRole('form', { name: 'New service' }));
      await user.type(form.getByLabelText('Service name'), 'inventory-api');
      await user.type(form.getByLabelText('Team'), 'Supply');
      expect(await form.findByRole('alert')).toHaveTextContent(/app an id or a name/);
      expect(form.getByRole('button', { name: 'Add service' })).toBeDisabled();
      await user.type(form.getByLabelText('App id'), 'APP-3001');
      await user.click(form.getByRole('button', { name: 'Add service' }));
      await waitFor(() => expect(window.location.hash).toBe('#/catalog'));
      await waitFor(() => expect(rowOf('inventory-api')).toHaveTextContent(/APP-3001.*Supply.*Added by hand/));
    });

    it('opens the service from a Backend link ready to map, on the page for a new service', async () => {
      sessionStorage.setItem('journey.ui.token', admin());
      window.location.hash = '#/catalog?service=inventory-api';
      render(<App fetchImpl={createMockFetch(0)} />);
      expect(await screen.findByLabelText('Service name')).toHaveValue('inventory-api');
      expect(window.location.hash).toContain('#/catalog/new');
    });

    it('is read only for someone who is not an admin', async () => {
      await openPage(viewer());
      expect(screen.queryByRole('link', { name: /^Edit / })).not.toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Add service' })).not.toBeInTheDocument();
      cleanup();
      sessionStorage.setItem('journey.ui.token', viewer());
      window.location.hash = '#/catalog/edit?service=billing-api';
      render(<App fetchImpl={createMockFetch(0)} />);
      expect(await screen.findByText(/Only admins can change the API catalog/)).toBeInTheDocument();
      expect(screen.queryByRole('form', { name: 'Edit service' })).not.toBeInTheDocument();
    });

    it('shows the server message when a save is refused, and stays on the edit page', async () => {
      const mock = createMockFetch(0);
      const refuse: typeof fetch = (input, init) =>
        init?.method === 'PUT' ? Promise.resolve(new Response(JSON.stringify({ error: 'team is too long or has control characters' }), { status: 400 })) : mock(input, init);
      const user = await openPage(admin(), '#/catalog', refuse);
      await user.click(screen.getByRole('link', { name: 'Edit billing-api' }));
      const form = within(await screen.findByRole('form', { name: 'Edit service' }));
      await user.type(form.getByLabelText('Team'), 'x');
      await user.click(form.getByRole('button', { name: 'Save changes' }));
      expect(await screen.findByText(/team is too long/)).toBeInTheDocument();
      expect(window.location.hash).toBe('#/catalog/edit?service=billing-api'); // still editing
    });
  });

  describe('left menu', () => {
    const open = async (hash: string) => {
      sessionStorage.setItem('journey.ui.token', admin());
      window.location.hash = hash;
      render(<App fetchImpl={createMockFetch(0)} />);
      return within(await screen.findByRole('navigation', { name: 'Main' }));
    };

    it('lists the menu groups and items, and marks the current page', async () => {
      const nav = await open('#/catalog');
      for (const g of ['Monitor', 'Analytics', 'Experiment', 'App Management', 'Administration']) expect(nav.getByRole('heading', { name: g })).toBeInTheDocument();
      expect(nav.queryByRole('heading', { name: 'Configure' })).not.toBeInTheDocument(); // the group was renamed
      const labels = nav.getAllByRole('link').map((l) => l.textContent?.replace(/soon$/, ''));
      expect(labels).toEqual([
        'Issues', 'Performance', 'Feedback', 'Releases', 'Search', 'Alerts',
        'Overview', 'Pages', 'Heat Maps', 'Sessions', 'Flows',
        'Experiment', 'Layers', 'Feature Flags', 'Dynamic Content', 'App Configuration', 'Version Rollout', 'API Catalog', 'Journey Configuration',
      ]);
      expect(nav.getByRole('link', { name: 'API Catalog' })).toHaveAttribute('aria-current', 'page');
      expect(nav.getByRole('link', { name: 'Sessions' })).not.toHaveAttribute('aria-current');
      expect(nav.getByRole('link', { name: 'Sessions' })).toHaveAttribute('href', '#/sessions');
    });

    it('keeps Sessions highlighted on a session page; there is no top header and the back link is on the page', async () => {
      const nav = await open('#/sessions/s-1003');
      expect(nav.getByRole('link', { name: 'Sessions' })).toHaveAttribute('aria-current', 'page');
      expect(await screen.findByRole('link', { name: '← All sessions' })).toHaveAttribute('href', '#/sessions');
      expect(document.querySelector('header.top')).toBeNull();
    });

    it('opens the overview at / and the session list at /sessions', async () => {
      await open('#/');
      expect(await screen.findByRole('heading', { name: 'Overview' })).toBeInTheDocument();
      window.location.hash = '#/sessions';
      expect(await screen.findByRole('table', { name: 'Sessions, newest first' })).toBeInTheDocument();
    });

    it('a menu item that is not built yet opens a coming-soon page', async () => {
      const nav = await open('#/');
      expect(nav.queryByRole('link', { name: /Rage clicks|Page clicks|Playback/ })).not.toBeInTheDocument(); // those are columns of the session grid now
      await userEvent.setup().click(nav.getByRole('link', { name: /Flows/ }));
      expect(await screen.findByRole('heading', { name: 'Flows' })).toBeInTheDocument();
      expect(screen.getByRole('status')).toHaveTextContent('Coming soon');
    });

    it('an app tree under the brand: Maple Market is open with its micro apps nested, the other apps are locked', async () => {
      await open('#/');
      const user = userEvent.setup();
      const btn = screen.getByRole('button', { name: 'App' });
      expect(btn).toHaveTextContent('Maple Market');
      expect(btn).toHaveTextContent('All micro apps');
      expect(btn).toHaveAttribute('aria-expanded', 'false');
      await user.click(btn);
      const tree = within(screen.getByRole('group', { name: 'Apps and micro apps' }));
      const micro = within(tree.getByRole('list', { name: 'Micro apps of Maple Market' }));
      expect(micro.getAllByRole('button').map((b) => b.textContent)).toEqual(['shell', 'catalog', 'checkout']); // no "All micro apps" row
      expect(tree.queryByRole('button', { name: 'All micro apps' })).not.toBeInTheDocument();
      const product = tree.getByRole('button', { name: 'Maple Market' }); // the app itself shows all of its micro apps
      expect(product).toHaveAttribute('aria-pressed', 'true'); // none is picked, so all are shown
      expect(tree.getByText(/Northwind Bank/)).toHaveAttribute('aria-disabled', 'true');
      expect(tree.queryByRole('list', { name: 'Micro apps of Northwind Bank' })).not.toBeInTheDocument(); // a locked app has nothing to pick
      await user.click(micro.getByRole('button', { name: 'catalog' }));
      expect(screen.queryByRole('group', { name: 'Apps and micro apps' })).not.toBeInTheDocument(); // it closes after a pick
      expect(btn).toHaveTextContent('catalog');
      await user.click(btn);
      const again = within(screen.getByRole('group', { name: 'Apps and micro apps' }));
      expect(again.getByRole('button', { name: 'Maple Market' })).toHaveAttribute('aria-pressed', 'false');
      await user.click(again.getByRole('button', { name: 'Maple Market' })); // clicking the app goes back to all of its micro apps
      expect(screen.queryByRole('group', { name: 'Apps and micro apps' })).not.toBeInTheDocument();
      expect(btn).toHaveTextContent('All micro apps');
    });

    it('the micro app picked in the menu is used by the pages, with no picker on the page', async () => {
      await open('#/flags');
      const user = userEvent.setup();
      expect(screen.queryByLabelText('Micro app')).not.toBeInTheDocument();
      expect(await screen.findByText(/Nothing in production yet/)).toBeInTheDocument(); // none picked: the first micro app
      await user.click(screen.getByRole('button', { name: 'App' }));
      expect(screen.getByRole('button', { name: 'Maple Market' })).toBeDisabled(); // a flag page shows one micro app at a time, so the app (all of them) cannot be chosen
      await user.click(screen.getByRole('button', { name: 'checkout' }));
      expect(await screen.findByText('Place order button')).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'App' }));
      await user.click(screen.getByRole('button', { name: 'catalog' }));
      expect(await screen.findByText('Recommendations layout')).toBeInTheDocument();
      expect(screen.queryByText('Place order button')).not.toBeInTheDocument();
    });

    it('a link that names a micro app moves the menu with it, and picking again clears it from the address', async () => {
      await open('#/flags?app=checkout&flag=free-shipping-banner');
      const user = userEvent.setup();
      await waitFor(() => expect(screen.getByRole('button', { name: 'App' })).toHaveTextContent('checkout'));
      await user.click(screen.getByRole('button', { name: 'App' }));
      await user.click(screen.getByRole('button', { name: 'catalog' }));
      expect(window.location.hash).toBe('#/flags');
    });

    it('the micro app picked in the menu reaches Performance: a row of the comparison picks one, which hides the comparison, and Maple Market brings it back', async () => {
      await open('#/performance');
      const user = userEvent.setup();
      const table = await screen.findByRole('table', { name: 'Performance by micro app' });
      expect(screen.queryByText(/Showing .* only/)).not.toBeInTheDocument();
      await user.click(within(table).getByRole('button', { name: 'checkout' }));
      expect(await screen.findByText(/Showing/)).toHaveTextContent('Showing checkout only');
      expect(screen.getByRole('button', { name: 'App' })).toHaveTextContent('checkout'); // the menu follows
      expect(screen.queryByRole('table', { name: 'Performance by micro app' })).not.toBeInTheDocument(); // one micro app: no comparison
      await user.click(screen.getByRole('button', { name: 'App' }));
      await user.click(screen.getByRole('button', { name: 'Maple Market' })); // the app itself: all of its micro apps
      expect(await screen.findByRole('table', { name: 'Performance by micro app' })).toBeInTheDocument();
      expect(screen.queryByText(/Showing .* only/)).not.toBeInTheDocument();
    });

    it('switching micro app on a heat map or a page of the old one drops the page picked, so a stale page is not shown for the new micro app', async () => {
      localStorage.setItem('journey.microapp', 'shell');
      await open('#/heatmaps?app=shell&route=%2Fcatalog&device=Mobile');
      const user = userEvent.setup();
      await waitFor(() => expect(screen.getByRole('button', { name: 'App' })).toHaveTextContent('shell'));
      await user.click(screen.getByRole('button', { name: 'App' }));
      await user.click(screen.getByRole('button', { name: 'catalog' }));
      expect(window.location.hash).toBe('#/heatmaps'); // the app, page and device of the old one are gone
      cleanup();
      await open('#/pages/detail?app=shell&route=%2Fcatalog');
      await user.click(screen.getByRole('button', { name: 'App' }));
      await user.click(screen.getByRole('button', { name: 'catalog' }));
      expect(window.location.hash).toBe('#/pages'); // the page of one micro app has no meaning in another: back to the list
    });

    it('opening a page on the heat map, from any micro app, leaves the micro app picked in the menu alone', async () => {
      localStorage.setItem('journey.microapp', 'checkout');
      await open('#/heatmaps?app=shell&route=%2Fcatalog');
      expect(await screen.findByRole('heading', { name: 'Heat Maps' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'App' })).toHaveTextContent('checkout');
    });

    it('switching micro app drops the backend picked on the configuration page, since a backend belongs to one micro app', async () => {
      await open('#/app-config?app=checkout&service=payments-api');
      const user = userEvent.setup();
      await waitFor(() => expect(screen.getByRole('button', { name: 'App' })).toHaveTextContent('checkout'));
      await user.click(screen.getByRole('button', { name: 'App' }));
      await user.click(screen.getByRole('button', { name: 'catalog' }));
      expect(window.location.hash).toBe('#/app-config'); // no app, no service: the new micro app's own document
    });

    it('the micro app stays picked on the next visit', async () => {
      localStorage.setItem('journey.microapp', 'checkout');
      await open('#/');
      expect(screen.getByRole('button', { name: 'App' })).toHaveTextContent('checkout');
    });

    it('the name and role are at the bottom of the menu, with the account menu and theme toggle', async () => {
      await open('#/');
      const foot = within(document.querySelector<HTMLElement>('.side-foot')!);
      expect(foot.getByRole('button', { name: /Account menu for/ })).toHaveTextContent('Admin');
      expect(foot.getByRole('button', { name: /Switch to (dark|light) theme/ })).toBeInTheDocument();
      expect(document.querySelector('header.top')).toBeNull();
    });

    it('the menu cannot be hidden: it has no hide or show button', async () => {
      await open('#/');
      expect(screen.getByRole('navigation', { name: 'Main' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Hide menu|Show menu/ })).toBeNull();
    });
  });

  it('replay: tries each app in turn until one has a recording, and does not skip over it', async () => {
    // s-1001 has the apps shell, claims, billing. Only claims has a recording: the middle one.
    const mock = createMockFetch(0);
    const onlyClaims: typeof fetch = (input, init) => {
      const m = /\/replay\?app=([^&]+)/.exec(String(input));
      if (m && m[1] !== 'claims') return Promise.resolve(new Response(JSON.stringify({ chunks: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      return mock(input, init);
    };
    sessionStorage.setItem('journey.ui.token', admin());
    window.location.hash = '#/sessions/s-1001';
    render(<App fetchImpl={onlyClaims} />);
    await waitFor(() => expect(replayerCalls).toContain('new'));
    expect(screen.queryByText(/No replay data was received/)).not.toBeInTheDocument();
    expect(screen.getByLabelText('Replay app')).toHaveValue('claims');
  });

  it('layers open under the main timeline and show each layer on its own track', async () => {
    sessionStorage.setItem('journey.ui.token', admin());
    window.location.hash = '#/sessions/s-1003';
    const user = userEvent.setup();
    render(<App fetchImpl={createMockFetch(0)} />);
    const toggle = await screen.findByRole('button', { name: /Layers/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    const panel = document.getElementById('layer-tracks')!;
    expect(panel).not.toHaveClass('open');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(panel).toHaveClass('open');
    for (const name of ['Journey events', 'Frontend events', 'Backend events']) expect(within(panel).getByRole('group', { name })).toBeInTheDocument();
    expect(panel.querySelectorAll('.layer-frontend .lt').length).toBeGreaterThan(5);
    // it sits straight after the main timeline, before the playback bar
    const order = [...document.querySelectorAll('.tickbar, .timeline-layers, .playbar')].map((e) => e.className.split(' ')[0]);
    expect(order).toEqual(['tickbar', 'timeline-layers', 'playbar']);
    // clicking a marker jumps the replay to it
    replayerCalls.length = 0;
    await user.click(panel.querySelector('.layer-journey .lt')!);
    await waitFor(() => expect(replayerCalls.some((c) => c.startsWith('pause:'))).toBe(true));
    await user.click(toggle);
    expect(panel).not.toHaveClass('open');
  });

  it('redirects to login when signed out', async () => {
    window.location.hash = '#/sessions/s-1001';
    render(<App fetchImpl={createMockFetch(0)} />);
    expect(await screen.findByRole('heading', { name: /Sign in/ })).toBeInTheDocument();
  });
});
