import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { configNameProblem, nameParam } from '../src/lib/appconfig';
import { createMockFetch, resetMockCatalog } from '../src/mock/handler';
import { MOCK_BASE } from '../src/mock/fixtures';
import { AppConfigPage, AppConfigViewPage } from '../src/pages/AppConfigPage';
import { NewItemPage } from '../src/pages/NewItemPage';
import { admin as adminToken, renderAuthed, tokenWith } from './helpers';

beforeEach(() => {
  resetMockCatalog();
  window.location.hash = '';
});

const page = (q: string) => <AppConfigPage params={new URLSearchParams(q)} />;
const view = (q: string) => <AppConfigViewPage params={new URLSearchParams(q)} />;
const newConfig = (q = 'app=catalog&env=production') => <NewItemPage kind="configuration" params={new URLSearchParams(q)} />;

/** Saves version 1 of a named configuration straight into the mock API, as an admin. */
async function seed(app: string, name: string, doc: unknown, extra = '') {
  const r = await createMockFetch(0)(`${MOCK_BASE}/v1/app-config/${app}/versions?name=${name}${extra}`, { method: 'POST', headers: { Authorization: `Bearer ${adminToken()}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ doc, note: 'Seeded', base: 0, activate: true }) });
  expect(r.ok).toBe(true);
}

describe('names of configurations', () => {
  it('accepts a lower case name and explains what is wrong with another', () => {
    expect(configNameProblem('', ['default'])).toBe('');
    expect(configNameProblem('checkout-limits', ['default'])).toBe('');
    expect(configNameProblem('default', ['default'])).toMatch(/default/);
    expect(configNameProblem('Bad Name', ['default'])).toMatch(/lower case/);
    expect(configNameProblem('shipping', ['default', 'shipping'])).toMatch(/already/);
    expect(configNameProblem('n21', ['default', ...Array.from({ length: 20 }, (_, i) => `n${i}`)])).toMatch(/20/);
    expect(nameParam(new URLSearchParams('name=shipping'))).toBe('shipping');
    expect(nameParam(new URLSearchParams('name=default'))).toBe('');
    expect(nameParam(new URLSearchParams('name=Bad'))).toBe('');
  });
});

describe('named configurations: the list', () => {
  it('lists the default first, then the named ones, then the backends, and carries the name in every link', async () => {
    await seed('checkout', 'shipping', { rate: 5 });
    await seed('checkout', 'a-theme', { dark: true });
    renderAuthed(page('app=checkout'));
    const table = await screen.findByRole('table', { name: 'Configurations' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.map((r) => within(r).getAllByRole('link')[0]!.textContent)).toEqual(['Browser', 'a-theme', 'shipping', 'checkout-api', 'payments-api']);
    const row = rows[2]!;
    expect(row).toHaveTextContent('browser configuration');
    expect(row).toHaveTextContent('v1');
    expect(within(row).getByRole('link', { name: 'Open the configuration of shipping' })).toHaveAttribute('href', '#/app-config/view?app=checkout&name=shipping&env=production');
    expect(within(rows[0]!).getAllByRole('link')[0]).toHaveAttribute('href', '#/app-config/view?app=checkout&env=production'); // the default carries no name
  });

  it('has a New configuration button for admins, on the list and on a single document, and not for anyone else', async () => {
    const list = renderAuthed(page('app=checkout'));
    expect(await screen.findByRole('link', { name: 'New configuration' })).toHaveAttribute('href', '#/app-config/new-config?app=checkout&env=production');
    list.unmount();
    const one = renderAuthed(page('app=catalog'));
    expect(await screen.findByRole('link', { name: 'New configuration' })).toHaveAttribute('href', '#/app-config/new-config?app=catalog&env=production');
    one.unmount();
    renderAuthed(page('app=catalog'), tokenWith({ sub: 'v', journey_apps: ['catalog'] }));
    expect(await screen.findByText(/Active version/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'New configuration' })).toBeNull();
  });

  it('opens straight onto the document for an app with only its default and no backends', async () => {
    renderAuthed(page('app=catalog'));
    expect(await screen.findByLabelText('Version')).toBeInTheDocument();
    expect(screen.queryByRole('table', { name: 'Configurations' })).toBeNull();
  });

  it('shows a grid once the app has a named configuration, though it has no backends', async () => {
    await seed('catalog', 'search', { size: 20 });
    renderAuthed(page('app=catalog'));
    const table = await screen.findByRole('table', { name: 'Configurations' });
    expect(within(table).getAllByRole('row').slice(1).map((r) => within(r).getAllByRole('link')[0]!.textContent)).toEqual(['Browser', 'search']);
  });
});

describe('named configurations: the new configuration page', () => {
  it('has the back link, heading, what it is for, and Create disabled with the reason until the name is valid', async () => {
    const user = userEvent.setup();
    renderAuthed(newConfig());
    expect(await screen.findByRole('heading', { name: 'New Configuration' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '← App Configuration' })).toHaveAttribute('href', '#/app-config?app=catalog&env=production');
    expect(screen.getByText(/In the micro app/)).toHaveTextContent('catalog');
    const create = screen.getByRole('button', { name: 'Create configuration' });
    expect(create).toBeDisabled();
    expect(screen.getByText('Give the configuration a name.')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Configuration name'), 'default');
    expect(await screen.findByRole('alert')).toHaveTextContent(/default/);
    expect(create).toBeDisabled();
    await user.clear(screen.getByLabelText('Configuration name'));
    await user.type(screen.getByLabelText('Configuration name'), 'bad name');
    expect(await screen.findByRole('alert')).toHaveTextContent(/lower case/);
  });

  it('refuses a name that is taken', async () => {
    await seed('catalog', 'search', { size: 20 });
    const user = userEvent.setup();
    renderAuthed(newConfig());
    await user.type(await screen.findByLabelText('Configuration name'), 'search');
    expect(await screen.findByRole('alert')).toHaveTextContent(/already/);
    expect(screen.getByRole('button', { name: 'Create configuration' })).toBeDisabled();
  });

  it('is locked for someone who is not an admin', async () => {
    renderAuthed(newConfig(), tokenWith({ sub: 'v', journey_apps: ['catalog'] }));
    expect(await screen.findByText(/Only admins can create or change configurations/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create configuration' })).toBeNull();
  });

  it('creates it as version 1, active, and opens it with a note', async () => {
    const user = userEvent.setup();
    renderAuthed(newConfig());
    await user.type(await screen.findByLabelText('Configuration name'), 'checkout-limits');
    await user.click(screen.getByRole('button', { name: 'JSON editor' }));
    const box = screen.getByLabelText('Configuration JSON');
    await user.clear(box);
    await user.click(box);
    await user.paste('{"cart":{"max":10}}');
    const create = screen.getByRole('button', { name: 'Create configuration' });
    await waitFor(() => expect(create).toBeEnabled());
    await user.click(create);
    await waitFor(() => expect(window.location.hash).toBe('#/app-config/view?app=catalog&env=production&name=checkout-limits&made=checkout-limits'.replace('&env=production', '&env=production')));
    cleanup();
    renderAuthed(view('app=catalog&name=checkout-limits&made=checkout-limits'));
    expect(await screen.findByRole('heading', { name: 'checkout-limits' })).toBeInTheDocument();
    expect(screen.getByText('Created checkout-limits.')).toBeInTheDocument();
    expect(screen.getByText(/A configuration of catalog, read by browsers/)).toBeInTheDocument();
    expect(await screen.findByText(/Active version|v1 · Active/)).toBeInTheDocument();
  });
});

describe('named configurations: its own page', () => {
  it('uses its own versions, not the default ones, and carries the name in its links', async () => {
    await seed('catalog', 'search', { size: 20 });
    renderAuthed(view('app=catalog&name=search'));
    expect(await screen.findByRole('heading', { name: 'search' })).toBeInTheDocument();
    expect(screen.getByLabelText('Version')).toHaveTextContent('v1');
    expect(screen.getByLabelText('Version').querySelectorAll('option')).toHaveLength(1); // the default document has more versions
    expect(await screen.findByRole('link', { name: 'New version' })).toHaveAttribute('href', '#/app-config/new?app=catalog&env=production&name=search&base=1');
    expect(screen.getByRole('link', { name: 'New configuration' })).toBeInTheDocument();
    expect(screen.getByText('size')).toBeInTheDocument();
  });

  it('keeps the default as "Browser configuration of …" and writes a new version of a named configuration into that configuration', async () => {
    await seed('catalog', 'search', { size: 20 });
    const user = userEvent.setup();
    renderAuthed(<NewItemPage kind="appconfig" params={new URLSearchParams('app=catalog&env=production&name=search&base=1')} />);
    expect(await screen.findByText(/New version of search, from version 1/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '← App Configuration' })).toHaveAttribute('href', '#/app-config/view?app=catalog&env=production&name=search');
    const t = await screen.findByLabelText('Value of size');
    await user.clear(t);
    await user.type(t, '30');
    await user.click(screen.getByRole('button', { name: 'Save as new version' }));
    await waitFor(() => expect(window.location.hash).toBe('#/app-config/view?app=catalog&env=production&name=search&v=2&saved=2&active=0'));
    cleanup();
    renderAuthed(view('app=catalog'));
    expect(await screen.findByRole('heading', { name: 'Browser configuration of catalog' })).toBeInTheDocument();
  });
});
