import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { App } from '../src/App';
import { AuthProvider } from '../src/auth';
import { parseHash, menuPath } from '../src/lib/route';
import { createMockFetch, resetMockCatalog } from '../src/mock/handler';
import { ConfigurationPage } from '../src/pages/ConfigurationPage';
import { admin, renderAuthed, viewer } from './helpers';

beforeEach(() => {
  resetMockCatalog();
  localStorage.clear();
});

describe('the route', () => {
  it('opens Journey configuration under Administration', () => {
    expect(parseHash('#/configuration')).toEqual({ name: 'configuration' });
    expect(menuPath(parseHash('#/configuration'))).toBe('/configuration');
  });
});

describe('Journey configuration', () => {
  const sw = () => screen.getByRole('switch', { name: 'Session capture for all apps' }) as HTMLInputElement;

  it('has a header, and one Session capture switch for every app on the platform, capturing by default', async () => {
    renderAuthed(<ConfigurationPage />, admin());
    expect(await screen.findByRole('heading', { level: 1, name: 'Journey Configuration' })).toBeInTheDocument();
    expect(await screen.findByRole('switch', { name: 'Session capture for all apps' })).toBeChecked();
    expect(screen.getByText('Session')).toBeInTheDocument();
    expect(screen.getByText('Capturing')).toBeInTheDocument();
    expect(screen.getByText('Never changed: capturing by default.')).toBeInTheDocument();
    expect(screen.getAllByRole('switch', { name: /Session capture/ })).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 1 }).parentElement).toHaveTextContent('every app on the platform');
    // it is not tied to one app, and does not name one
    // the capture switch is for the platform, so no app is named; only the Recorder section names the app (its rules are per app)
    expect(screen.queryAllByText(/Maple Market|Northwind Bank|Contoso Health|Fabrikam Retail/).filter((e) => !e.closest('section[aria-labelledby="cfg-recorder"]'))).toEqual([]);
  });

  it('does not depend on the app picked under the Journey logo', async () => {
    sessionStorage.setItem('journey.ui.token', admin());
    window.location.hash = '#/configuration';
    render(<App fetchImpl={createMockFetch(0)} />);
    expect(await screen.findByRole('switch', { name: 'Session capture for all apps' })).toBeInTheDocument();
    expect(within(screen.getByRole('main')).queryAllByText(/Maple Market/).filter((e) => !e.closest('section[aria-labelledby="cfg-recorder"]'))).toEqual([]);
  });

  it('asks before turning capture off, and does nothing if the admin cancels', async () => {
    const user = userEvent.setup();
    renderAuthed(<ConfigurationPage />, admin());
    await screen.findByRole('switch', { name: 'Session capture for all apps' });
    await user.click(sw());
    const dialog = await screen.findByRole('alertdialog', { name: /Turn off session capture for all apps/ });
    expect(dialog).toHaveTextContent(/already captured stays/);
    expect(sw()).toBeChecked(); // nothing has changed yet
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(sw()).toBeChecked();
    expect(screen.getByText('Capturing')).toBeInTheDocument();
  });

  it('turns capture off once confirmed, says what that means, and remembers who did it', async () => {
    const user = userEvent.setup();
    renderAuthed(<ConfigurationPage />, admin());
    await screen.findByRole('switch', { name: 'Session capture for all apps' });
    await user.click(sw());
    await user.click(await screen.findByRole('button', { name: 'Stop capturing' }));
    await waitFor(() => expect(sw()).not.toBeChecked());
    expect(screen.getByText('Capture off')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/Session capture is off for all apps.*about 15 seconds.*already captured are kept/);
    expect(screen.getByText(/Last changed by a on/)).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('turns capture back on straight away, with no question asked', async () => {
    const user = userEvent.setup();
    renderAuthed(<ConfigurationPage />, admin());
    await screen.findByRole('switch', { name: 'Session capture for all apps' });
    await user.click(sw());
    await user.click(await screen.findByRole('button', { name: 'Stop capturing' }));
    await waitFor(() => expect(sw()).not.toBeChecked());
    await user.click(sw());
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    await waitFor(() => expect(sw()).toBeChecked());
    expect(screen.getByRole('status')).toHaveTextContent(/Session capture is on for all apps/);
    expect(screen.getByText('Capturing')).toBeInTheDocument();
  });

  it('keeps the change after a reload (it is saved, not just shown)', async () => {
    const user = userEvent.setup();
    const { unmount } = renderAuthed(<ConfigurationPage />, admin());
    await screen.findByRole('switch', { name: 'Session capture for all apps' });
    await user.click(sw());
    await user.click(await screen.findByRole('button', { name: 'Stop capturing' }));
    await waitFor(() => expect(sw()).not.toBeChecked());
    unmount();
    renderAuthed(<ConfigurationPage />, admin());
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Session capture for all apps' })).not.toBeChecked());
  });

  it('lets someone who is not an admin see the state but not change it', async () => {
    renderAuthed(<ConfigurationPage />, viewer());
    const s = await screen.findByRole('switch', { name: 'Session capture for all apps' });
    expect(s).toBeChecked();
    expect(s).toBeDisabled();
    expect(screen.getAllByRole('status')[0]).toHaveTextContent('Only admins can change these settings.'); // the Issues section says the same
  });

  it('says so, and shows what is really saved, when the change could not be saved or sent to ingest', async () => {
    const user = userEvent.setup();
    sessionStorage.setItem('journey.ui.token', admin());
    const inner = createMockFetch(0);
    const failing = ((input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === 'PUT' ? Promise.resolve(new Response(JSON.stringify({ error: 'saved, but not yet sent to ingest; try again' }), { status: 502, headers: { 'Content-Type': 'application/json' } })) : inner(input, init)) as typeof fetch;
    render(
      <AuthProvider fetchImpl={failing}>
        <ConfigurationPage />
      </AuthProvider>,
    );
    await screen.findByRole('switch', { name: 'Session capture for all apps' });
    await user.click(sw());
    await user.click(await screen.findByRole('button', { name: 'Stop capturing' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('saved, but not yet sent to ingest; try again');
    expect(sw()).toBeEnabled(); // it can be tried again
  });
});

describe('the error switches in the Capture section of Journey configuration', () => {
  const sw = (kind: string) => screen.getByRole('switch', { name: `Capture ${kind} errors for all apps` }) as HTMLInputElement;
  const kinds = ['JavaScript', 'API call', 'Backend'];

  it('are in the one Capture section, under Errors, with the session switch: JavaScript, API call and Backend errors, all captured by default, apart from the Issues section', async () => {
    renderAuthed(<ConfigurationPage />, admin());
    await screen.findByRole('switch', { name: 'Capture JavaScript errors for all apps' });
    expect(screen.queryByRole('region', { name: 'Error capture' })).not.toBeInTheDocument(); // one section, not two
    const section = within(screen.getByRole('region', { name: 'Capture' }));
    expect(section.getByRole('switch', { name: 'Session capture for all apps' })).toBeChecked();
    expect(section.getByRole('heading', { level: 3, name: 'Errors' })).toBeInTheDocument();
    for (const k of kinds) expect(sw(k)).toBeChecked();
    expect(section.getAllByRole('switch')).toHaveLength(4); // the session switch and the three kinds of error
    expect(section.getAllByText('Captured')).toHaveLength(3);
    expect(screen.getByRole('region', { name: 'Issues' })).toBeInTheDocument(); // hiding issues is a different setting
    expect(section.getByText(/not collected at all/)).toBeInTheDocument();
    expect(section.getByText(/Choose what Journey collects/)).toBeInTheDocument(); // one introduction for both
  });

  it('says that no error is captured either while session capture is off', async () => {
    const user = userEvent.setup();
    renderAuthed(<ConfigurationPage />, admin());
    await screen.findByRole('switch', { name: 'Capture JavaScript errors for all apps' });
    const section = within(screen.getByRole('region', { name: 'Capture' }));
    expect(section.queryByText(/While session capture is off, no error is captured either/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('switch', { name: 'Session capture for all apps' }));
    await user.click(within(await screen.findByRole('alertdialog', { name: /Turn off session capture/ })).getByRole('button', { name: 'Stop capturing' }));
    expect(await section.findByText(/While session capture is off, no error is captured either/)).toBeInTheDocument();
  });

  it('asks before it stops a kind, does nothing on Cancel, and leaves the other kinds alone', async () => {
    const user = userEvent.setup();
    renderAuthed(<ConfigurationPage />, admin());
    await screen.findByRole('switch', { name: 'Capture JavaScript errors for all apps' });
    await user.click(sw('API call'));
    const dialog = await screen.findByRole('alertdialog', { name: 'Stop capturing API call errors for all apps?' });
    expect(dialog).toHaveTextContent(/will not be collected.*already captured are kept/);
    expect(sw('API call')).toBeChecked(); // nothing has changed yet
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(sw('API call')).toBeChecked();
  });

  it('stops one kind once confirmed, says what that means, and keeps it after a reload', async () => {
    const user = userEvent.setup();
    const { unmount } = renderAuthed(<ConfigurationPage />, admin());
    await screen.findByRole('switch', { name: 'Capture JavaScript errors for all apps' });
    await user.click(sw('Backend'));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Stop capturing' }));
    await waitFor(() => expect(sw('Backend')).not.toBeChecked());
    expect(sw('JavaScript')).toBeChecked();
    expect(sw('API call')).toBeChecked();
    const section = within(screen.getByRole('region', { name: 'Capture' }));
    expect(section.getByText('Not captured')).toBeInTheDocument();
    expect(section.getByRole('status')).toHaveTextContent(/Backend errors are no longer captured for any app.*about 15 seconds.*already captured are kept/);
    unmount();
    renderAuthed(<ConfigurationPage />, admin());
    await waitFor(() => expect(sw('Backend')).not.toBeChecked());
  });

  it('starts capturing a kind again straight away, with no question', async () => {
    const user = userEvent.setup();
    renderAuthed(<ConfigurationPage />, admin());
    await screen.findByRole('switch', { name: 'Capture JavaScript errors for all apps' });
    await user.click(sw('JavaScript'));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Stop capturing' }));
    await waitFor(() => expect(sw('JavaScript')).not.toBeChecked());
    await user.click(sw('JavaScript'));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    await waitFor(() => expect(sw('JavaScript')).toBeChecked());
    expect(within(screen.getByRole('region', { name: 'Capture' })).getByRole('status')).toHaveTextContent(/JavaScript errors are captured again/);
  });

  it('shows someone who is not an admin the state, without letting them change it', async () => {
    renderAuthed(<ConfigurationPage />, viewer());
    await screen.findByRole('switch', { name: 'Capture JavaScript errors for all apps' });
    for (const k of kinds) {
      expect(sw(k)).toBeChecked();
      expect(sw(k)).toBeDisabled();
    }
  });

  it('says so, and shows what is really saved, when the change could not be sent to ingest', async () => {
    const user = userEvent.setup();
    sessionStorage.setItem('journey.ui.token', admin());
    const inner = createMockFetch(0);
    const failing = ((input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === 'PUT' ? Promise.resolve(new Response(JSON.stringify({ error: 'saved, but not yet sent to ingest; try again' }), { status: 502, headers: { 'Content-Type': 'application/json' } })) : inner(input, init)) as typeof fetch;
    render(
      <AuthProvider fetchImpl={failing}>
        <ConfigurationPage />
      </AuthProvider>,
    );
    await screen.findByRole('switch', { name: 'Capture JavaScript errors for all apps' });
    await user.click(sw('API call'));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Stop capturing' }));
    expect(await within(screen.getByRole('region', { name: 'Capture' })).findByRole('alert')).toHaveTextContent('saved, but not yet sent to ingest; try again');
    expect(sw('API call')).toBeEnabled(); // it can be tried again
  });
});

describe('the GitHub section of Journey configuration (a preview)', () => {
  it('says it is a preview that connects nothing, has only a repository box, and saves it in this browser', async () => {
    const user = userEvent.setup();
    renderAuthed(<ConfigurationPage />, admin());
    const section = (await screen.findByRole('heading', { name: /^GitHub/ })).closest('section')!;
    expect(within(section).getByText('Preview')).toBeInTheDocument();
    expect(within(section).getByRole('note')).toHaveTextContent(/nothing is connected/);
    expect(within(section).getAllByRole('textbox')).toHaveLength(1); // no tag, only the repository
    expect(within(section).queryByLabelText('Tag pattern')).not.toBeInTheDocument();
    const repo = within(section).getByLabelText('GitHub repository');
    await user.type(repo, 'not a repo');
    expect(within(section).getByRole('alert')).toHaveTextContent(/owner\/repo/);
    expect(within(section).getByRole('button', { name: 'Save' })).toBeDisabled();
    await user.clear(repo);
    await user.type(repo, 'maple-market/storefront');
    await user.click(within(section).getByRole('button', { name: 'Save' }));
    expect(within(section).getByRole('status')).toHaveTextContent('Saved in this browser.');
    expect(JSON.parse(localStorage.getItem('journey.preview.github')!)).toEqual({ repo: 'maple-market/storefront' });
    await user.click(within(section).getByRole('button', { name: 'Remove' }));
    expect(localStorage.getItem('journey.preview.github')).toBeNull();
  });

  it('is read-only for someone who is not an admin', async () => {
    renderAuthed(<ConfigurationPage />, viewer());
    const ro = (await screen.findByRole('heading', { name: /^GitHub/ })).closest('section')!;
    expect(within(ro).getByLabelText('GitHub repository')).toBeDisabled();
    expect(within(ro).getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('has a Recorder section: rrweb versions per app and environment, with a ⋯ menu that opens the page that manages them', async () => {
    const user = userEvent.setup();
    renderAuthed(<ConfigurationPage />, admin());
    const section = within(await screen.findByRole('region', { name: 'Recorder' }));
    const table = await section.findByRole('table', { name: 'Recorder versions of Maple Market' });
    expect(within(table).getByRole('row', { name: /production/ })).toBeInTheDocument();
    expect(within(table).getAllByText(/No rules: everyone is recorded with the SDK’s own rrweb/).length).toBeGreaterThan(0);
    await user.click(within(table).getByRole('button', { name: 'Actions for Maple Market production' }));
    await user.click(screen.getByRole('menuitem', { name: 'Manage rollout' }));
    await waitFor(() => expect(window.location.hash).toBe('#/configuration/recorder?app=maple-market&env=production'));
  });

  it('keeps the Recorder section for admins', async () => {
    renderAuthed(<ConfigurationPage />, viewer());
    expect(await screen.findByText(/Only admins can see or change which version records sessions/)).toBeInTheDocument();
  });
});
