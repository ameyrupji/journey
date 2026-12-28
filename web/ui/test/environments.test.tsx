import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EnvironmentsConfig } from '../src/components/EnvironmentsConfig';
import { RangePicker } from '../src/components/RangePicker';
import { EnvProvider } from '../src/lib/environments';
import { QueryApi } from '../src/api/client';
import { ENV_PATHS, envParam, setEnvParam } from '../src/lib/envstate';
import { MicroAppProvider } from '../src/lib/microapp';
import { resetMockEnvironments } from '../src/mock/environments';
import { admin, renderAuthed, viewer } from './helpers';

const choice = { range: '7d' as const, from: '', to: '' };
const bar = () => (
  <MicroAppProvider>
    <EnvProvider>
      <RangePicker value={choice} onChange={() => {}} />
      <EnvironmentsConfig />
    </EnvProvider>
  </MicroAppProvider>
);

beforeEach(() => {
  localStorage.clear();
  resetMockEnvironments();
});
afterEach(cleanup);

describe('the API client and the environments', () => {
  it('adds the picks to the calls computed from events, and to no other', async () => {
    const urls: string[] = [];
    const api = new QueryApi({ baseUrl: 'http://q', getToken: () => 't', fetchImpl: (async (u: string) => { urls.push(u); return new Response('{}', { status: 200 }); }) as unknown as typeof fetch });
    setEnvParam('checkout:staging,shell:production');
    await api.getPerformance({ from: 1, to: 2, bucket: 'day' });
    await api.getCaptureSettings();
    setEnvParam('');
    await api.getPerformance({ from: 1, to: 2, bucket: 'day' });
    expect(urls[0]).toContain('env=checkout%3Astaging%2Cshell%3Aproduction');
    expect(urls[1]).not.toContain('env=');
    expect(urls[2]).not.toContain('env=');
  });
});

describe('environments of the micro apps', () => {
  it('shows the highest environment of each app first, and every app in its own', async () => {
    const user = userEvent.setup();
    renderAuthed(bar());
    const button = await screen.findByRole('button', { name: /^Environment:/ });
    expect(button).toHaveAccessibleName('Environment: production'); // all apps in their highest: the same name
    expect(envParam()).toBe('shell:production,catalog:production,checkout:production');
    await user.click(button);
    const dialog = screen.getByRole('dialog', { name: 'Environment' });
    const selects = within(dialog).getAllByRole('combobox');
    expect(selects).toHaveLength(3); // one line per micro app
    await user.selectOptions(selects[2]!, 'staging');
    expect(envParam()).toBe('shell:production,catalog:production,checkout:staging');
    expect(screen.getByRole('button', { name: /^Environment:/ })).toHaveAccessibleName('Environment: per app');
    expect(localStorage.getItem('journey.env')).toContain('"checkout":"staging"'); // kept for the next visit
  });

  it('puts the environment left of the time range, and nothing narrows a page that has no environment', async () => {
    renderAuthed(bar());
    const env = await screen.findByRole('button', { name: /^Environment:/ });
    const range = await screen.findByRole('button', { name: /^Time range:/ });
    expect(env.compareDocumentPosition(range) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(ENV_PATHS.test('/v1/performance?from=1')).toBe(true);
    expect(ENV_PATHS.test('/v1/settings/capture')).toBe(false);
    expect(ENV_PATHS.test('/v1/sessions/abc/events')).toBe(false);
  });

  it('lets an admin put the lowest environment first, and says which is shown first', async () => {
    const user = userEvent.setup();
    localStorage.setItem('journey.microapp', 'checkout');
    renderAuthed(bar());
    const section = await screen.findByRole('region', { name: 'Environments' });
    expect(within(section).queryByRole('listitem', { name: 'Environments of shell' })).toBeNull(); // only the micro app picked in the menu
    const checkout = await within(section).findByRole('listitem', { name: 'Environments of checkout' });
    expect(within(checkout).getAllByRole('listitem').map((li) => li.querySelector('.envo-name')?.textContent)).toEqual(['production', 'staging', 'dev']);
    expect(within(checkout).getByText('Highest: shown first')).toBeInTheDocument();
    await user.click(within(checkout).getByRole('button', { name: 'Actions for staging of checkout' }));
    await user.click(screen.getByRole('menuitem', { name: 'Move up' }));
    await waitFor(() => expect(within(section).getByRole('status')).toHaveTextContent('Saved the order for checkout: staging › production › dev'));
    const rows = within(screen.getByRole('listitem', { name: 'Environments of checkout' })).getAllByRole('listitem');
    expect(rows.map((li) => li.querySelector('.envo-name')?.textContent)).toEqual(['staging', 'production', 'dev']);
    // the highest is now staging, so it is what a page shows until someone picks another
    await waitFor(() => expect(envParam()).toContain('checkout:staging'));
  });

  it('adds an environment that has not reported yet, below the others', async () => {
    const user = userEvent.setup();
    renderAuthed(bar());
    const form = await screen.findByRole('form', { name: 'Add an environment' });
    const add = within(form).getByRole('button', { name: 'Add environment' });
    expect(add).toBeDisabled();
    await user.type(within(form).getByLabelText('New environment'), 'UAT');
    await user.click(add);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Added uat to shell'));
    const shell = screen.getByRole('listitem', { name: 'Environments of shell' });
    expect(within(shell).getAllByRole('listitem').map((li) => li.querySelector('.envo-name')?.textContent)).toEqual(['production', 'staging', 'dev', 'uat']);
  });

  it('removes a mistyped environment after asking, but not one the data shows', async () => {
    const user = userEvent.setup();
    renderAuthed(bar());
    const form = await screen.findByRole('form', { name: 'Add an environment' });
    await user.type(within(form).getByLabelText('New environment'), 'prodd');
    await user.click(within(form).getByRole('button', { name: 'Add environment' }));
    const shell = await screen.findByRole('listitem', { name: 'Environments of shell' });
    await user.click(await within(shell).findByRole('button', { name: 'Actions for staging of shell' }));
    expect(screen.queryByRole('menuitem', { name: 'Remove' })).toBeNull(); // staging has data
    await user.keyboard('{Escape}');
    await user.click(within(shell).getByRole('button', { name: 'Actions for prodd of shell' }));
    await user.click(screen.getByRole('menuitem', { name: 'Remove' }));
    const ask = screen.getByRole('alertdialog', { name: 'Remove prodd?' });
    await user.click(within(ask).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Removed prodd from shell'));
    expect(within(screen.getByRole('listitem', { name: 'Environments of shell' })).getAllByRole('listitem').map((li) => li.querySelector('.envo-name')?.textContent)).toEqual(['production', 'staging', 'dev']);
  });

  it('shows the order to everyone but lets only admins change it', async () => {
    renderAuthed(bar(), viewer());
    const section = await screen.findByRole('region', { name: 'Environments' });
    await within(section).findByRole('listitem', { name: 'Environments of shell' });
    expect(within(section).queryByRole('button', { name: /Actions for/ })).toBeNull();
    expect(within(section).getByText(/Only admins can change the order/)).toBeInTheDocument();
    expect(admin()).toBeTruthy();
  });
});
