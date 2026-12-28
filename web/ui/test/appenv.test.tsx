import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetMockCatalog } from '../src/mock/handler';
import { AppConfigPage } from '../src/pages/AppConfigPage';
import { ContentPage } from '../src/pages/ContentPage';
import { FlagsPage } from '../src/pages/FlagsPage';
import { NewItemPage } from '../src/pages/NewItemPage';
import { EnvProvider } from '../src/lib/environments';
import { MicroAppProvider } from '../src/lib/microapp';
import { chooseAction, renderAuthed as render, tokenWith } from './helpers';

const renderAuthed = (ui: React.ReactElement, token?: string) => render(<MicroAppProvider><EnvProvider>{ui}</EnvProvider></MicroAppProvider>, token);
const envLine = (env: string) => screen.findByText((_, el) => el?.classList.contains('env-line') === true && el.textContent?.includes(`${env} environment`) === true);

beforeEach(() => {
  resetMockCatalog();
  localStorage.clear();
  window.location.hash = '';
});
afterEach(cleanup);

const flags = (q: string) => <FlagsPage params={new URLSearchParams(q)} />;
const content = (q: string) => <ContentPage params={new URLSearchParams(q)} />;
const config = (q: string) => <AppConfigPage params={new URLSearchParams(q)} />;
const viewerTok = () => tokenWith({ sub: 'v', journey_apps: ['checkout', 'shell', 'catalog'] });

describe('Feature Flags per environment', () => {
  it('shows the flags of the environment in force, and a flag that exists only there', async () => {
    renderAuthed(flags('app=checkout&env=staging'));
    expect(await screen.findByText('Staging only banner')).toBeInTheDocument();
    expect(await envLine('staging')).toBeInTheDocument();
    cleanup();
    renderAuthed(flags('app=checkout&env=production'));
    await screen.findByText('Place order button');
    expect(screen.queryByText('Staging only banner')).not.toBeInTheDocument();
  });

  it('changes the flags and the address when another environment is picked', async () => {
    const user = userEvent.setup();
    renderAuthed(flags('app=checkout'));
    await screen.findByText('Place order button');
    expect(screen.queryByText('Staging only banner')).not.toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: /^Environment:/ }));
    await user.selectOptions(await screen.findByRole('combobox', { name: 'checkout' }), 'staging'); // no micro app is picked in the menu here, so the picker lists each app
    expect(await screen.findByText('Staging only banner')).toBeInTheDocument();
    await waitFor(() => expect(window.location.hash).toContain('env=staging'));
  });

  it('has no time range and no per-variant session counts', async () => {
    renderAuthed(flags('app=checkout&env=production'));
    await screen.findByText('Place order button');
    expect(screen.queryByRole('button', { name: /^Time range:/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: /Sessions shown/ })).not.toBeInTheDocument();
  });

  it('says an environment with nothing defined serves nothing, and offers to create or copy', async () => {
    renderAuthed(flags('app=checkout&env=dev'));
    expect(await screen.findByText(/Nothing in dev yet/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'New flag' })).toHaveAttribute('href', '#/flags/new?app=checkout&env=dev');
  });

  it('copies a flag to another environment after saying what is there, without changing the source', async () => {
    const user = userEvent.setup();
    renderAuthed(flags('app=checkout&env=production'));
    await screen.findByText('Place order button');
    await chooseAction(user, 'Place order button', 'Copy to…');
    const dialog = await screen.findByRole('alertdialog');
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Copy to' }), 'dev');
    expect(await within(dialog).findByText(/It is not in dev yet/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Copy' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(await screen.findByText(/Copied/)).toBeInTheDocument();
    cleanup();
    renderAuthed(flags('app=checkout&env=dev'));
    expect(await screen.findByText('Place order button')).toBeInTheDocument();
  });

  it('gives a viewer no copy action', async () => {
    renderAuthed(flags('app=checkout&env=staging'), viewerTok());
    await screen.findByText('Staging only banner');
    expect(screen.queryByRole('button', { name: /Actions|⋯/ })).not.toBeInTheDocument();
  });
});

describe('Dynamic Content per environment', () => {
  it('keeps separate content per environment', async () => {
    renderAuthed(content('app=shell&env=staging'));
    expect(await screen.findByText(/spring sale banner, for testing/)).toBeInTheDocument();
    cleanup();
    renderAuthed(content('app=shell&env=production'));
    await envLine('production');
    expect(screen.queryByText(/spring sale banner, for testing/)).not.toBeInTheDocument();
  });

  it('shows an environment with nothing as empty', async () => {
    renderAuthed(content('app=shell&env=dev'));
    expect(await screen.findByText(/Nothing in dev yet/)).toBeInTheDocument();
  });
});

describe('App Configuration per environment', () => {
  it('has its own configuration per environment', async () => {
    renderAuthed(config('app=catalog&env=staging'));
    expect(await screen.findByText(/maxItems/)).toBeInTheDocument();
    expect(await envLine('staging')).toBeInTheDocument();
  });

  it('copies the version shown to another environment as a new version there', async () => {
    const user = userEvent.setup();
    renderAuthed(config('app=catalog&env=staging'));
    await screen.findByText(/maxItems/);
    await user.click(await screen.findByRole('button', { name: /this configuration/i }));
    await user.click(await screen.findByRole('menuitem', { name: /Copy to another environment/ }));
    const dialog = await screen.findByRole('alertdialog');
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Copy to' }), 'qa');
    await user.click(await within(dialog).findByRole('button', { name: 'Copy' }));
    expect(await screen.findByText(/Copied version/)).toBeInTheDocument();
  });
});

describe('the New pages carry the environment', () => {
  it('names the environment, and goes back to that environment’s list', async () => {
    renderAuthed(<NewItemPage kind="flag" params={new URLSearchParams('app=checkout&env=staging')} />);
    expect(await screen.findByText(/in the/)).toHaveTextContent('staging');
    expect(screen.getByRole('link', { name: '← Feature Flags' })).toHaveAttribute('href', '#/flags?app=checkout&env=staging');
  });
});
