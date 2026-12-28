import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { contentId, contentProblem, describeContentChange, fromLocalInput, scheduleText, toLocalInput } from '../src/lib/content';
import { describeFlagChange } from '../src/lib/experiments';
import { NAV } from '../src/lib/nav';
import { resetMockCatalog } from '../src/mock/handler';
import { ContentEditPage, ContentPage } from '../src/pages/ContentPage';
import { FlagsPage } from '../src/pages/FlagsPage';
import { NewItemPage } from '../src/pages/NewItemPage';
import { chooseAction, renderAuthed, tokenWith } from './helpers';

beforeEach(() => {
  resetMockCatalog();
  window.location.hash = '';
});

const viewerTok = () => tokenWith({ sub: 'v', journey_apps: ['checkout'] });
const flags = (q = 'app=checkout') => <FlagsPage params={new URLSearchParams(q)} />;
const newContent = (q = 'app=shell') => <NewItemPage kind="content" params={new URLSearchParams(q)} />;
const content = (q = 'app=shell') => <ContentPage params={new URLSearchParams(q)} />;
const contentEdit = (q = 'app=shell&id=site-banner') => <ContentEditPage params={new URLSearchParams(q)} />;

describe('the App Management section of the left menu', () => {
  it('is its own group with Feature flags, Dynamic content, App configuration and Version rollout, and the Experiment group no longer has Flags', () => {
    expect(NAV.map((g) => g.label)).toEqual(['Monitor', 'Analytics', 'Experiment', 'App Management', 'Administration']);
    expect(NAV.find((g) => g.label === 'App Management')!.items.map((i) => [i.label, i.path, i.live])).toEqual([['Feature Flags', '/flags', true], ['Dynamic Content', '/content', true], ['App Configuration', '/app-config', true], ['Version Rollout', '/rollouts', true]]);
    expect(NAV.find((g) => g.label === 'Experiment')!.items.map((i) => i.label)).toEqual(['Experiment', 'Layers']);
  });
});

describe('helpers', () => {
  it('describe a change to a flag from the audit trail', () => {
    expect(describeFlagChange('flag.save', 'flag=k enabled=true rollout=25 default=a variants=a:50,b:50')).toBe('On, rollout 25%, variants a 50, b 50');
    expect(describeFlagChange('flag.save', 'flag=k enabled=false rollout=100')).toBe('Off');
    expect(describeFlagChange('flag.delete', 'flag=k')).toBe('Deleted the flag');
  });
  it('make ids, check items, and turn times to and from the boxes', () => {
    expect(contentId('promo')).toBe('promo');
    expect(contentId('promo', 'fr')).toBe('promo@fr');
    const ok = { app: 'a', key: 'promo', type: 'banner' as const, value: 'Hi', enabled: true };
    expect(contentProblem(ok)).toBe('');
    expect(contentProblem({ ...ok, key: 'Bad Key' })).toMatch(/key/);
    expect(contentProblem({ ...ok, value: ' ' })).toMatch(/Write/);
    expect(contentProblem({ ...ok, locale: 'english' })).toMatch(/language/);
    expect(contentProblem({ ...ok, startsAt: 200, endsAt: 100 })).toMatch(/end after/);
    const t = new Date(2026, 10, 30, 14, 5).getTime();
    expect(toLocalInput(t)).toBe('2026-11-30T14:05');
    expect(fromLocalInput('2026-11-30T14:05')).toBe(t);
    expect([toLocalInput(undefined), fromLocalInput('')]).toEqual(['', undefined]);
    expect([scheduleText({}, String), scheduleText({ startsAt: 1 }, String), scheduleText({ endsAt: 2 }, String), scheduleText({ startsAt: 1, endsAt: 2 }, String)]).toEqual(['always', 'from 1', 'until 2', '1 to 2']);
    expect(describeContentChange('content.save', 'item=k type=banner enabled=on')).toBe('Saved as a banner, switched on');
  });
});

describe('Feature Flag Management', () => {
  it('has the title and what the page is for', async () => {
    renderAuthed(flags());
    expect(await screen.findByRole('heading', { level: 1, name: 'Feature Flag Management' })).toBeInTheDocument();
    expect(screen.getByText(/with no deployment/)).toBeInTheDocument();
  });

  it('rolls a flag out in steps with one click, and says it reaches apps without a deployment', async () => {
    const user = userEvent.setup();
    renderAuthed(flags());
    const group = await screen.findByRole('group', { name: 'Roll out Free shipping banner' });
    expect(within(group).getByRole('button', { name: 'Roll out Free shipping banner to 100%' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(within(group).getByRole('button', { name: 'Roll out Free shipping banner to 25%' }));
    expect(await screen.findByRole('status')).toHaveTextContent(/Free shipping banner is rolled out to 25% of sessions.*no deployment/);
    await waitFor(() => expect(within(screen.getByRole('group', { name: 'Roll out Free shipping banner' })).getByRole('button', { name: /to 25%/ })).toHaveAttribute('aria-pressed', 'true'));
    expect(screen.getByRole('img', { name: 'Rolled out to 25% of sessions' })).toBeInTheDocument();
  });

  it('asks before the kill switch turns a feature off for everyone, and Keep on leaves it', async () => {
    const user = userEvent.setup();
    renderAuthed(flags());
    await user.click(await screen.findByRole('switch', { name: 'Free shipping banner is on' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Turn off Free shipping banner?' });
    expect(dialog).toHaveTextContent(/for everyone.*about a minute/);
    await user.click(within(dialog).getByRole('button', { name: 'Keep on' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Free shipping banner is on' })).toBeChecked();
    await user.click(screen.getByRole('switch', { name: 'Free shipping banner is on' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Turn off' }));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Free shipping banner is on' })).not.toBeChecked());
    // turning it back on needs no question
    await user.click(screen.getByRole('switch', { name: 'Free shipping banner is on' }));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Free shipping banner is on' })).toBeChecked());
  });

  it('shows an admin the change history of a flag: who, when and what', async () => {
    const user = userEvent.setup();
    renderAuthed(flags());
    await chooseAction(user, 'Place order button', 'History');
    const region = await screen.findByRole('region', { name: 'History of Place order button' });
    await waitFor(() => expect(region).toHaveTextContent('On, rollout 25%'));
    expect(region).toHaveTextContent('by ada');
    expect(region).toHaveTextContent('rollout 5%');
    await chooseAction(user, 'Place order button', 'Hide history'); // the same action, now shown as what it would do
    expect(screen.queryByRole('region', { name: 'History of Place order button' })).not.toBeInTheDocument();
  });

  it('gives someone who is not an admin no rollout buttons, kill switch or history', async () => {
    renderAuthed(flags(), viewerTok());
    await screen.findByText('Place order button');
    expect(screen.queryByRole('group', { name: /Roll out/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Actions for/ })).not.toBeInTheDocument();
    expect(screen.getAllByText('On').length).toBeGreaterThan(0);
  });
});

describe('Dynamic Content Management', () => {
  it('lists the content of an app by type, with where each item is in its life, language and schedule', async () => {
    renderAuthed(content());
    expect(await screen.findByRole('heading', { level: 1, name: 'Dynamic Content Management' })).toBeInTheDocument();
    const banner = (await screen.findByText('site-banner')).closest('li')!;
    expect(banner).toHaveTextContent('Spring sale: free shipping');
    expect(within(banner).getByText('Live', { selector: '.badge' })).toBeInTheDocument();
    expect(within(banner).getByRole('note')).toHaveClass('sev-info');
    expect(screen.getByText('maintenance').closest('li')).toHaveTextContent('Scheduled');
    expect(screen.getByText('old-promo').closest('li')).toHaveTextContent('Expired');
    expect(screen.getByRole('button', { name: /All\s*3/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /Banners\s*3/ })).toBeInTheDocument();
  });

  it('shows another language of the same key as its own item', async () => {
    renderAuthed(content('app=catalog'));
    expect(await screen.findByText('catalog.heading')).toBeInTheDocument();
    const fr = screen.getByText('catalog.heading@fr').closest('li')!;
    expect(fr).toHaveTextContent('Frais du marché');
    expect(within(fr).getByText('fr', { selector: '.chip' })).toBeInTheDocument();
    expect(screen.getByText('empty-cart').closest('li')).toHaveTextContent('Off');
  });

  it('filters by type and by a search of the key or the text, in the address', async () => {
    const user = userEvent.setup();
    renderAuthed(content('app=catalog&type=label'));
    await screen.findByText('catalog.heading');
    expect(screen.queryByText('empty-cart')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Messages/ }));
    expect(window.location.hash).toContain('type=message');
    await user.type(screen.getByRole('searchbox', { name: 'Search content' }), 'cart{Enter}');
    expect(window.location.hash).toContain('q=cart');
  });

  it('shows a search with no match', async () => {
    renderAuthed(content('app=shell&q=zzz'));
    expect(await screen.findByText('No content matches.')).toBeInTheDocument();
  });

  it('creates an item with a live preview, and it appears with the schedule and look chosen', async () => {
    const user = userEvent.setup();
    const list = renderAuthed(content());
    expect(await screen.findByRole('link', { name: 'New content' })).toHaveAttribute('href', '#/content/new?app=shell&env=production'); // a page of its own
    expect(screen.queryByRole('form', { name: 'New content' })).not.toBeInTheDocument();
    list.unmount();
    renderAuthed(newContent());
    const form = await screen.findByRole('form', { name: 'New content' });
    expect(within(form).getByRole('button', { name: 'Save content' })).toBeDisabled();
    await user.type(within(form).getByRole('textbox', { name: 'Key' }), 'holiday-hours');
    await user.type(within(form).getByRole('textbox', { name: 'Content' }), 'We close at 5 pm on Friday.');
    await user.selectOptions(within(form).getByLabelText('Look'), 'warning');
    expect(within(form).getByRole('note')).toHaveClass('sev-warning'); // the preview
    expect(within(form).getByRole('note')).toHaveTextContent('We close at 5 pm on Friday.');
    await user.click(within(form).getByRole('button', { name: 'Save content' }));
    await waitFor(() => expect(window.location.hash).toBe('#/content?app=shell&env=production&saved=holiday-hours'));
    cleanup();
    renderAuthed(content('app=shell&saved=holiday-hours'));
    const row = (await screen.findByText('holiday-hours')).closest('li')!;
    expect(row).toHaveTextContent('Live');
    expect(row).toHaveTextContent('We close at 5 pm on Friday.');
    expect(screen.getByRole('status')).toHaveTextContent(/Saved holiday-hours.*within about a minute/);
  });

  it('has no look for plain text, adds a language to the id, and refuses an empty text', async () => {
    const user = userEvent.setup();
    renderAuthed(newContent('app=catalog'));
    const form = await screen.findByRole('form', { name: 'New content' });
    await user.selectOptions(within(form).getByLabelText('Type'), 'label');
    expect(within(form).queryByLabelText('Look')).not.toBeInTheDocument();
    await user.type(within(form).getByRole('textbox', { name: 'Key' }), 'cart.title');
    await user.type(within(form).getByRole('textbox', { name: 'Language' }), 'de');
    expect(await within(form).findByRole('alert')).toHaveTextContent('Write the content.');
    await user.type(within(form).getByRole('textbox', { name: 'Content' }), 'Warenkorb');
    await user.click(within(form).getByRole('button', { name: 'Save content' }));
    await waitFor(() => expect(window.location.hash).toBe('#/content?app=catalog&env=production&saved=cart.title%40de'));
    cleanup();
    renderAuthed(content('app=catalog'));
    expect(await screen.findByText('cart.title@de')).toBeInTheDocument();
  });

  it('switches an item on and off, and deletes it after asking', async () => {
    const user = userEvent.setup();
    renderAuthed(content());
    await user.click(await screen.findByRole('switch', { name: 'site-banner is on' }));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'site-banner is on' })).not.toBeChecked());
    expect(screen.getByText('site-banner').closest('li')).toHaveTextContent('Off');
    await chooseAction(user, 'site-banner', 'Delete');
    await user.click(within(await screen.findByRole('alertdialog', { name: 'Delete site-banner?' })).getByRole('button', { name: 'Delete it' }));
    await waitFor(() => expect(screen.queryByText('site-banner')).not.toBeInTheDocument());
  });

  it('opens the edit page from the ⋯ menu (the id is the key, or key@language), and the list holds no form', async () => {
    const user = userEvent.setup();
    renderAuthed(content());
    await chooseAction(user, 'site-banner', 'Edit');
    await waitFor(() => expect(window.location.hash).toBe('#/content/edit?app=shell&env=production&id=site-banner'));
    expect(screen.queryByRole('form', { name: /^Edit / })).not.toBeInTheDocument();
    cleanup();
    renderAuthed(content('app=catalog'));
    await chooseAction(user, 'catalog.heading@fr', 'Edit');
    await waitFor(() => expect(window.location.hash).toBe('#/content/edit?app=catalog&env=production&id=catalog.heading%40fr'));
  });

  it('edits an item on a page of its own: the key is fixed, and saving goes back to the list with a note', async () => {
    const user = userEvent.setup();
    renderAuthed(contentEdit());
    expect(await screen.findByRole('heading', { level: 1, name: 'Edit Content' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '← Dynamic Content' })).toHaveAttribute('href', '#/content?app=shell&env=production');
    const form = await screen.findByRole('form', { name: 'Edit site-banner' });
    expect(within(form).getByRole('textbox', { name: 'Key' })).toBeDisabled(); // the key is what apps ask for
    expect(within(form).getByRole('textbox', { name: 'Language' })).toBeDisabled();
    const box = within(form).getByRole('textbox', { name: 'Content' });
    await user.clear(box);
    await user.type(box, 'New wording.');
    await user.click(within(form).getByRole('button', { name: 'Save content' }));
    await waitFor(() => expect(window.location.hash).toBe('#/content?app=shell&env=production&edited=site-banner'));
    cleanup();
    renderAuthed(content('app=shell&edited=site-banner'));
    expect((await screen.findByText('site-banner')).closest('li')).toHaveTextContent('New wording.');
    expect(screen.getByRole('status')).toHaveTextContent(/Saved site-banner\. Apps show it within about a minute/);
  });

  it('keeps the language of an item with one: the id is key@language, both fixed, and the note names it', async () => {
    const user = userEvent.setup();
    renderAuthed(contentEdit('app=catalog&id=catalog.heading@fr'));
    const form = await screen.findByRole('form', { name: 'Edit catalog.heading@fr' });
    expect(within(form).getByRole('textbox', { name: 'Language' })).toHaveValue('fr');
    expect(within(form).getByRole('textbox', { name: 'Language' })).toBeDisabled();
    const box = within(form).getByRole('textbox', { name: 'Content' });
    await user.clear(box);
    await user.type(box, 'Frais du jour');
    await user.click(within(form).getByRole('button', { name: 'Save content' }));
    await waitFor(() => expect(window.location.hash).toBe('#/content?app=catalog&env=production&edited=catalog.heading%40fr'));
  });

  it('refuses an empty text on the edit page, and cancelling goes back to the list', async () => {
    const user = userEvent.setup();
    renderAuthed(contentEdit());
    const form = await screen.findByRole('form', { name: 'Edit site-banner' });
    await user.clear(within(form).getByRole('textbox', { name: 'Content' }));
    expect(await within(form).findByRole('alert')).toHaveTextContent('Write the content.');
    expect(within(form).getByRole('button', { name: 'Save content' })).toBeDisabled();
    await user.click(within(form).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(window.location.hash).toBe('#/content?app=shell&env=production'));
  });

  it('says when there is no such item, and is locked for someone who is not an admin', async () => {
    renderAuthed(contentEdit('app=shell&id=nope'));
    expect(await screen.findByText(/There is no content “nope” in shell/)).toBeInTheDocument();
    cleanup();
    renderAuthed(contentEdit(), viewerTok());
    expect(await screen.findByText(/Only admins can change content/)).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: /^Edit / })).not.toBeInTheDocument();
  });

  it('shows an admin the change history of an item', async () => {
    const user = userEvent.setup();
    renderAuthed(content());
    await chooseAction(user, 'site-banner', 'History');
    const region = await screen.findByRole('region', { name: 'History of site-banner' });
    await waitFor(() => expect(region).toHaveTextContent('Saved as a banner, switched on'));
    expect(region).toHaveTextContent('switched off');
    expect(region).toHaveTextContent('by bo');
  });

  it('is read-only for someone who is not an admin', async () => {
    renderAuthed(content(), viewerTok());
    await screen.findByText('site-banner');
    expect(screen.queryByRole('link', { name: 'New content' })).not.toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Actions for / })).not.toBeInTheDocument();
    expect(screen.getByText('Only admins can change content.')).toBeInTheDocument();
  });

  it('shows the text as text: markup in an item is not turned into elements', async () => {
    const user = userEvent.setup();
    renderAuthed(newContent());
    const form = await screen.findByRole('form', { name: 'New content' });
    await user.type(within(form).getByRole('textbox', { name: 'Key' }), 'markup');
    await user.type(within(form).getByRole('textbox', { name: 'Content' }), '<img src=x onerror=alert(1)><b>hi</b>');
    await user.click(within(form).getByRole('button', { name: 'Save content' }));
    await waitFor(() => expect(window.location.hash).toBe('#/content?app=shell&env=production&saved=markup'));
    cleanup();
    renderAuthed(content());
    const row = (await screen.findByText('markup')).closest('li')!;
    expect(row.querySelector('img')).toBeNull();
    expect(row.querySelector('b')).toBeNull();
    expect(row).toHaveTextContent('<b>hi</b>');
  });
});
