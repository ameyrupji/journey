import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { asNotes, REPO_RE, sampleChanges, saveGithub, loadGithub } from '../src/lib/githubdemo';
import { preview, PREVIEW_CHARS } from '../src/lib/releasenotes';
import { menuPath, parseHash, releasePath } from '../src/lib/route';
import { resetMockCatalog } from '../src/mock/handler';
import { IssueDetailPage } from '../src/pages/IssueDetailPage';
import { PerformancePage } from '../src/pages/PerformancePage';
import { ReleaseDetailPage } from '../src/pages/ReleaseDetailPage';
import { ReleasesPage } from '../src/pages/ReleasesPage';
import { renderAuthed, tokenWith } from './helpers';

beforeEach(() => {
  resetMockCatalog();
  window.location.hash = '';
  localStorage.clear();
});

const perf = () => <PerformancePage params={new URLSearchParams('')} />;
const page = (release: string, q = '') => <ReleaseDetailPage release={release} params={new URLSearchParams(q)} />;
const viewerTok = () => tokenWith({ sub: 'v', journey_apps: ['checkout'] });
/** The marker of a release on the first chart of the Performance page. */
const marker = async (release: string) => {
  const chart = (await screen.findAllByRole('img')).find((x) => x.classList.contains('wk-chart'))!;
  await waitFor(() => expect(chart.querySelectorAll('.pf-release').length).toBeGreaterThan(0));
  return within(chart as unknown as HTMLElement).getByRole('button', { name: new RegExp(`Release ${release.replace(/\./g, '\\.')}\\b`) });
};

describe('routes', () => {
  it('open a release under Releases, with names that have dots, plus signs and dashes', () => {
    expect(parseHash('#/releases/2.4.1')).toMatchObject({ name: 'releaseDetail', release: '2.4.1' });
    expect(parseHash(`#${releasePath('v2.4.1-rc.1+b5', true)}`)).toMatchObject({ name: 'releaseDetail', release: 'v2.4.1-rc.1+b5' });
    expect(parseHash('#/releases/2.4.1?edit=1')).toMatchObject({ name: 'releaseDetail' });
    expect(parseHash('#/releases')).toMatchObject({ name: 'releases' });
    expect(menuPath(parseHash('#/releases/2.4.1'))).toBe('/releases');
    expect(releasePath('2.4.1')).toBe('/releases/2.4.1');
    expect(releasePath('2.4.1', true)).toBe('/releases/2.4.1?edit=1');
  });
});

describe('the preview of release notes', () => {
  it('keeps a short text whole, and cuts a long one at a word after a few lines or characters, saying there is more', () => {
    expect(preview('Fixes the bug')).toEqual({ text: 'Fixes the bug', truncated: false });
    expect(preview('a\nb\nc\nd\ne')).toEqual({ text: 'a\nb\nc\nd\ne', truncated: false });
    expect(preview('1\n2\n3\n4\n5\n6')).toEqual({ text: '1\n2\n3\n4\n5…', truncated: true });
    const long = preview('word '.repeat(200));
    expect(long.truncated).toBe(true);
    expect(long.text.length).toBeLessThanOrEqual(PREVIEW_CHARS + 1);
    expect(long.text.endsWith('word…')).toBe(true);
  });
});

describe('release notes on a chart', () => {
  it('shows the notes in a popover when the version is hovered, with Read more when they are long', async () => {
    const user = userEvent.setup();
    renderAuthed(perf());
    await user.hover(await marker('2.4.1'));
    const pop = await screen.findByRole('tooltip');
    expect(pop).toHaveTextContent('Release 2.4.1');
    expect(pop).toHaveTextContent('Fixes the price lookup on the catalog page');
    expect(pop).not.toHaveTextContent('Rollout: 25% of sessions'); // the end of the long text is not in the preview
    expect(within(pop).getByRole('button', { name: 'Read more' })).toBeInTheDocument();
  });

  it('shows a short text whole, with no Read more', async () => {
    const user = userEvent.setup();
    renderAuthed(perf());
    await user.hover(await marker('2.4.2'));
    const pop = await screen.findByRole('tooltip');
    expect(pop).toHaveTextContent('Rolls back the catalog cache and fixes the TypeError properly.');
    expect(within(pop).queryByRole('button', { name: 'Read more' })).not.toBeInTheDocument();
    expect(within(pop).getByRole('button', { name: 'Open release' })).toBeInTheDocument();
  });

  it('goes to the page of the release on Read more, on a click, and on Enter (there is no flyout)', async () => {
    const user = userEvent.setup();
    renderAuthed(perf());
    await user.hover(await marker('2.4.1'));
    await user.click(within(await screen.findByRole('tooltip')).getByRole('button', { name: 'Read more' }));
    expect(window.location.hash).toBe('#/releases/2.4.1');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    window.location.hash = '';
    await user.click(await marker('2.4.2'));
    expect(window.location.hash).toBe('#/releases/2.4.2');
    window.location.hash = '';
    const m = await marker('2.4.1');
    act(() => m.focus());
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Release 2.4.1');
    await user.keyboard('{Enter}');
    expect(window.location.hash).toBe('#/releases/2.4.1');
  });

  it('keeps the popover open while the pointer is on it, so Read more can be clicked, and closes it when the pointer leaves', async () => {
    const user = userEvent.setup();
    renderAuthed(perf());
    const m = await marker('2.4.1');
    await user.hover(m);
    const pop = await screen.findByRole('tooltip');
    await user.unhover(m);
    await user.hover(pop); // moved onto the popover in time
    await new Promise((r) => setTimeout(r, 300));
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
    await user.unhover(pop);
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument(), { timeout: 1500 });
  });

  it('offers an admin Add notes for a release with none, which opens its page straight in the editor', async () => {
    const user = userEvent.setup();
    const first = renderAuthed(page('2.4.2'));
    await user.click(await screen.findByRole('button', { name: 'Edit notes' }));
    await user.clear(screen.getByRole('textbox', { name: 'Release notes' }));
    await user.click(screen.getByRole('button', { name: 'Save notes' }));
    await screen.findByText('Release notes removed.');
    first.unmount();
    renderAuthed(perf());
    await user.hover(await marker('2.4.2'));
    const pop = await screen.findByRole('tooltip');
    expect(pop).toHaveTextContent('No release notes yet.');
    await user.click(within(pop).getByRole('button', { name: 'Add notes' }));
    expect(window.location.hash).toBe('#/releases/2.4.2?edit=1');
  });

  it('gives someone who cannot edit only a way to open the release', async () => {
    const user = userEvent.setup();
    renderAuthed(perf(), viewerTok());
    await user.hover(await marker('2.4.1'));
    await screen.findByRole('tooltip');
    expect(screen.queryByRole('button', { name: 'Add notes' })).not.toBeInTheDocument();
  });

  it('closes the popover when the page changes', async () => {
    const user = userEvent.setup();
    renderAuthed(perf());
    await user.hover(await marker('2.4.1'));
    await screen.findByRole('tooltip');
    act(() => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });
});

describe('the page of a release', () => {
  it('shows how the release ran, and all of its notes with who wrote them', async () => {
    renderAuthed(page('2.4.1'));
    expect(await screen.findByRole('heading', { level: 1, name: /Release 2\.4\.1/ })).toHaveTextContent('Outdated');
    const tiles = await screen.findByRole('region', { name: 'This release' });
    expect(tiles).toHaveTextContent('Sessions started410');
    const notes = screen.getByRole('heading', { name: 'Release notes' }).closest('section')!;
    expect(notes).toHaveTextContent('Rollout: 25% of sessions for the first 12 hours.');
    expect(notes).toHaveTextContent('Known issue: recommendations can take longer than a second');
    expect(notes).toHaveTextContent(/Updated 3 hours ago by ada/);
    expect(screen.getByRole('link', { name: '← All releases' })).toHaveAttribute('href', '#/releases');
  });

  it('marks the latest release, and says so when no session ran the release lately', async () => {
    renderAuthed(page('2.4.2'));
    expect(await screen.findByRole('heading', { level: 1, name: /Release 2\.4\.2/ })).toHaveTextContent('Latest');
    renderAuthed(page('1.0.0'));
    expect(await screen.findByText(/No session ran this release in the past 30 days/)).toBeInTheDocument();
  });

  it('lets an admin edit the notes on the page and save them', async () => {
    const user = userEvent.setup();
    renderAuthed(page('2.4.2'));
    await user.click(await screen.findByRole('button', { name: 'Edit notes' }));
    const box = screen.getByRole('textbox', { name: 'Release notes' });
    expect(box).toHaveValue('Rolls back the catalog cache and fixes the TypeError properly.');
    fireEvent.change(box, { target: { value: 'Rewrote the cache.\nFaster catalog.' } });
    expect(screen.getByText(/Plain text about the software/)).toBeInTheDocument();
    expect(screen.getByText(/34 of 4,000 characters/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save notes' }));
    expect(await screen.findByText('Release notes saved.')).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Release notes' })).not.toBeInTheDocument();
    const notes = screen.getByRole('heading', { name: 'Release notes', level: 2 }).closest('section')!;
    expect(notes).toHaveTextContent('Rewrote the cache.');
  });

  it('opens straight in the editor with ?edit=1, and Cancel leaves the notes alone', async () => {
    const user = userEvent.setup();
    renderAuthed(page('2.4.0', 'edit=1'));
    const box = await screen.findByRole('textbox', { name: 'Release notes' });
    expect(box).toHaveValue('');
    await user.type(box, 'draft');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('textbox', { name: 'Release notes' })).not.toBeInTheDocument();
    expect(screen.getByText(/No release notes have been written/)).toBeInTheDocument();
  });

  it('removes the notes when they are saved empty', async () => {
    const user = userEvent.setup();
    renderAuthed(page('2.4.1'));
    await user.click(await screen.findByRole('button', { name: 'Edit notes' }));
    await user.clear(screen.getByRole('textbox', { name: 'Release notes' }));
    await user.click(screen.getByRole('button', { name: 'Save notes' }));
    expect(await screen.findByText('Release notes removed.')).toBeInTheDocument();
    expect(screen.getByText(/No release notes have been written/)).toBeInTheDocument();
  });

  it('shows the notes but no way to change them to someone who is not an admin', async () => {
    renderAuthed(page('2.4.1'), viewerTok());
    await screen.findByText(/Known issue/);
    expect(screen.queryByRole('button', { name: /Edit notes|Add notes/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Use as release notes' })).not.toBeInTheDocument();
  });

  it('refuses a name that is not a release', async () => {
    renderAuthed(page('bad name!'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/is not a release name/);
  });
});

describe('Pull from GitHub on the page of a release', () => {
  it('is only a button in the release notes section, with no repository fields on the page', async () => {
    renderAuthed(page('2.4.1'));
    const notes = (await screen.findByRole('heading', { name: 'Release notes', level: 2 })).closest('section')!;
    const button = within(notes).getByRole('button', { name: /Pull from GitHub/ });
    expect(button).toHaveTextContent('Preview');
    expect(screen.queryByRole('heading', { name: /Pull the notes from GitHub/ })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('GitHub repository')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Release tag')).not.toBeInTheDocument();
  });

  it('is for admins: someone who cannot edit does not see it', async () => {
    renderAuthed(page('2.4.1'), viewerTok());
    await screen.findByText(/Known issue/);
    expect(screen.queryByRole('button', { name: /Pull from GitHub/ })).not.toBeInTheDocument();
  });

  it('sends the admin to Journey configuration when no repository is set', async () => {
    const user = userEvent.setup();
    renderAuthed(page('2.4.1'));
    await user.click(await screen.findByRole('button', { name: /Pull from GitHub/ }));
    const msg = await screen.findByRole('status');
    expect(msg).toHaveTextContent('No GitHub repository is set');
    expect(within(msg).getByRole('link', { name: /Journey configuration/ })).toHaveAttribute('href', '#/configuration');
  });

  it('lists sample merged pull requests of the repository set in Journey configuration, saying nothing is fetched', async () => {
    saveGithub({ repo: 'maple-market/storefront' });
    const user = userEvent.setup();
    renderAuthed(page('2.4.1'));
    await user.click(await screen.findByRole('button', { name: /Pull from GitHub/ }));
    const list = await screen.findByLabelText('Changes from GitHub');
    expect(list).toHaveTextContent('Merged pull requests in release 2.4.1');
    expect(list).toHaveTextContent('of maple-market/storefront (sample data)');
    expect(within(list).getByRole('note')).toHaveTextContent(/Nothing is connected or fetched/);
    expect(within(list).getAllByRole('listitem').length).toBeGreaterThanOrEqual(4);
    await user.click(within(list).getByRole('button', { name: 'Close' }));
    expect(screen.queryByLabelText('Changes from GitHub')).not.toBeInTheDocument();
  });

  it('puts the changes in the editor as release notes, which an admin can change and save', async () => {
    saveGithub({ repo: 'maple-market/storefront' });
    const user = userEvent.setup();
    renderAuthed(page('2.4.0'));
    await user.click(await screen.findByRole('button', { name: /Pull from GitHub/ }));
    await user.click(await screen.findByRole('button', { name: 'Use as release notes' }));
    const box = (await screen.findByRole('textbox', { name: 'Release notes' })) as HTMLTextAreaElement;
    expect(box.value).toMatch(/^2\.4\.0\n\n/);
    expect(box.value).toMatch(/- .+ \(#\d+, @.+\)/);
    expect(box.value).toMatch(/All changes: github\.com\/maple-market\/storefront\/pulls/);
    await user.click(screen.getByRole('button', { name: 'Save notes' }));
    expect(await screen.findByText('Release notes saved.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Release notes', level: 2 }).closest('section')).toHaveTextContent('All changes');
  });
});

describe('the GitHub setting of the preview', () => {
  it('is only a repository, kept in this browser, and only when it looks like owner/repo', () => {
    expect(loadGithub()).toBeUndefined();
    saveGithub({ repo: 'a/b' });
    expect(loadGithub()).toEqual({ repo: 'a/b' });
    localStorage.setItem('journey.preview.github', JSON.stringify({ repo: 'a/b', tagPattern: 'v{release}' })); // an earlier version kept a tag pattern too
    expect(loadGithub()).toEqual({ repo: 'a/b' });
    saveGithub({ repo: 'nonsense' });
    expect(loadGithub()).toBeUndefined();
    saveGithub(undefined);
  });
});

describe('the GitHub sample data', () => {
  it('is the same for the same release, and different releases differ; repositories are owner/repo', () => {
    expect(sampleChanges('2.4.1')).toEqual(sampleChanges('2.4.1'));
    expect(sampleChanges('2.4.1').length).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(sampleChanges('2.4.1'))).not.toBe(JSON.stringify(sampleChanges('2.4.2')));
    expect([REPO_RE.test('maple-market/storefront'), REPO_RE.test('nope'), REPO_RE.test('a/b/c')]).toEqual([true, false, false]);
  });
  it('writes the changes as notes, grouped by kind', () => {
    const text = asNotes('2.4.1', 'o/r', [{ number: 1, title: 'A fix', author: 'x', label: 'fix' }, { number: 2, title: 'A feature', author: 'y', label: 'feature' }]);
    expect(text).toBe('2.4.1\n\nFeatures\n- A feature (#2, @y)\n\nFixes\n- A fix (#1, @x)\n\nAll changes: github.com/o/r/pulls?q=is%3Apr+is%3Amerged');
  });
});

describe('the Releases table', () => {
  it('links each release to its page, and has no release notes column', async () => {
    renderAuthed(<ReleasesPage params={new URLSearchParams('')} />);
    const section = (await screen.findByRole('heading', { name: 'Releases', level: 2 })).closest('section')!;
    await waitFor(() => expect(within(section).getAllByRole('row')).toHaveLength(4));
    const rows = within(section).getAllByRole('row').slice(1);
    expect(within(rows[1]!).getByRole('link', { name: '2.4.1' })).toHaveAttribute('href', '#/releases/2.4.1');
    expect(within(section).queryByRole('columnheader', { name: 'Release notes' })).not.toBeInTheDocument();
    expect(section).not.toHaveTextContent('Fixes the price lookup');
  });
});

describe('every grid of releases links the release name to its page', () => {
  it('on an issue: the By release grid and the Release column of the latest events', async () => {
    renderAuthed(<IssueDetailPage number={4} params={new URLSearchParams('')} />);
    const byRelease = (await screen.findByRole('heading', { name: 'By release' })).closest('section')!;
    expect(within(byRelease).getByRole('link', { name: '2.4.1' })).toHaveAttribute('href', '#/releases/2.4.1');
    const latest = screen.getByRole('heading', { name: 'Latest events' }).closest('section')!;
    await waitFor(() => expect(within(latest).getAllByRole('link', { name: '2.4.1' }).length).toBeGreaterThan(0));
    expect(within(latest).getAllByRole('link', { name: '2.4.1' })[0]).toHaveAttribute('href', '#/releases/2.4.1');
  });

  it('on Performance: the Releases grid', async () => {
    renderAuthed(perf());
    const section = (await screen.findByRole('heading', { name: 'Releases', level: 2 })).closest('section')!;
    await waitFor(() => expect(within(section).getAllByRole('row')).toHaveLength(4));
    for (const r of ['2.4.0', '2.4.1', '2.4.2']) expect(within(section).getByRole('link', { name: r })).toHaveAttribute('href', `#/releases/${r}`);
  });

  it('on Releases: the Releases grid and the sessions still on an older release', async () => {
    renderAuthed(<ReleasesPage params={new URLSearchParams('')} />);
    const table = (await screen.findByRole('heading', { name: 'Releases', level: 2 })).closest('section')!;
    await waitFor(() => expect(within(table).getAllByRole('row')).toHaveLength(4));
    expect(within(table).getByRole('link', { name: '2.4.2' })).toHaveAttribute('href', '#/releases/2.4.2');
    const old = (await screen.findByRole('heading', { name: 'Still on an older release' })).closest('section')!;
    await waitFor(() => expect(within(old).getAllByRole('row')).toHaveLength(11));
    const links = within(old).getAllByRole('link').filter((a) => /^#\/releases\//.test(a.getAttribute('href') ?? ''));
    expect(links.length).toBe(10);
    expect(links[0]).toHaveAttribute('href', expect.stringMatching(/^#\/releases\/2\.4\.[01]$/));
  });
});
