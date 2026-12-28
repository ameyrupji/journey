import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { approvalsOf, describeChange, narrows, parseNames, releaseText, rulesSummary, sameRules, versionsIn, versionsOf, viaText } from '../src/lib/rollout';
import { menuPath, parseHash } from '../src/lib/route';
import { MOCK_BASE } from '../src/mock/fixtures';
import { createMockFetch, resetMockCatalog } from '../src/mock/handler';
import { NewItemPage } from '../src/pages/NewItemPage';
import { RecorderNewPage, RolloutEditPage, RolloutPage } from '../src/pages/RolloutPage';
import { admin, chooseAction, renderAuthed, tokenWith, viewer } from './helpers';
import type { Release, RolloutRules } from '../src/api/types';

beforeEach(() => {
  resetMockCatalog();
  window.location.hash = '';
});

const page = (q = 'app=catalog&env=production') => <RolloutPage params={new URLSearchParams(q)} />;
const newPage = (q = 'app=catalog&env=production') => <NewItemPage kind="rollout" params={new URLSearchParams(q)} />;
const editPage = (q = 'app=catalog&env=production&user=jane.doe') => <RolloutEditPage params={new URLSearchParams(q)} />;
const green = (version: string): Release => ({ version, channel: 'green' });

describe('the rules, as the page reads them', () => {
  it('has a page under App Management that works on one micro app at a time', () => {
    expect(parseHash('#/rollouts?app=catalog')).toMatchObject({ name: 'rollouts' });
    expect(menuPath(parseHash('#/rollouts'))).toBe('/rollouts');
  });
  it('writes a release with its channel, "newest" when the app decides', () => {
    expect(releaseText(green('1.2.0'))).toBe('1.2.0 · green');
    expect(releaseText({ channel: '' })).toBe('newest · stable');
    expect(releaseText(undefined)).toBe('newest · stable');
  });
  it('reads usernames: lower case, once each, separated by lines, commas or spaces', () => {
    expect(parseNames('Jane.Doe, raj.new\n  jane.doe ; bo')).toEqual(['jane.doe', 'raj.new', 'bo']);
    expect(parseNames('  ')).toEqual([]);
  });
  it('knows a change that only narrows (the same rule as the server), which takes effect at once', () => {
    const base: RolloutRules = { default: { version: '1.1.0', channel: 'stable' }, users: { a: green('1.2.0'), b: green('1.2.0') }, percent: { value: 10, ...green('1.2.0') } };
    expect(narrows(base, { ...base, users: { a: green('1.2.0') } })).toBe(true);
    expect(narrows(base, { ...base, percent: { value: 5, ...green('1.2.0') } })).toBe(true);
    expect(narrows(base, { default: base.default })).toBe(true);
    expect(narrows(base, { ...base, users: { ...base.users, c: green('1.2.0') } })).toBe(false);
    expect(narrows(base, { ...base, users: { a: green('1.3.0'), b: green('1.2.0') } })).toBe(false);
    expect(narrows(base, { ...base, percent: { value: 11, ...green('1.2.0') } })).toBe(false);
    expect(narrows(base, { ...base, default: { version: '1.2.0', channel: 'stable' } })).toBe(false);
    expect(narrows({ default: { channel: 'stable' } }, { default: { channel: 'stable' }, users: { a: green('1') } })).toBe(false);
  });
  it('compares rules and says what a change does, line by line', () => {
    const a: RolloutRules = { default: { version: '1.1.0', channel: 'stable' }, users: { jane: green('1.2.0') } };
    const b: RolloutRules = { default: { version: '1.1.0', channel: 'stable' }, users: { jane: green('1.3.0'), raj: green('1.2.0'), bo: green('1.2.0') }, percent: { value: 10, ...green('1.2.0') } };
    expect(sameRules(a, a)).toBe(true);
    expect(sameRules(a, b)).toBe(false);
    expect(describeChange(a, b)).toEqual(['2 users (raj, bo) get 1.2.0 · green', 'jane now gets 1.3.0 · green (was 1.2.0 · green)', '10% of everyone else get 1.2.0 · green']);
    expect(describeChange(b, a)).toContain('2 users (raj, bo) no longer named: follow the default');
    expect(versionsIn(a, b)).toEqual(['1.1.0', '1.2.0', '1.3.0']);
  });
  it('counts approvals the way the server does', () => {
    const p = { rules: { default: { channel: 'stable' } }, by: 'ann', at: 1, approvals: [{ by: 'ann', at: 2 }] };
    expect(approvalsOf({ required: 1 }, p)).toMatchObject({ have: 1, need: 1 });
    expect(approvalsOf({ required: 2 }, p)).toMatchObject({ have: 0, need: 1 });
    expect(approvalsOf({ required: 3 }, { ...p, approvals: [{ by: 'bob', at: 3 }] })).toMatchObject({ have: 1, need: 2 });
  });
});

describe('the versions of the rules, as the page reads them', () => {
  const rules: RolloutRules = { default: { version: '1.1.0', channel: 'stable' }, users: { a: green('1.2.0'), b: green('1.2.0') } };
  it('says in a line what a set of rules does', () => {
    expect(rulesSummary(rules)).toBe('default 1.1.0 · stable, 2 named users');
    expect(rulesSummary({ default: { channel: 'stable' }, users: { a: green('1') } })).toBe('default newest · stable, 1 named user');
    expect(rulesSummary({ default: { channel: 'stable' } })).toBe('default newest · stable');
    expect(rulesSummary({ ...rules, percent: { value: 10, ...green('1.2.0') } })).toContain('10% share');
  });
  it('says how a set of rules came to be in force', () => {
    const v = { version: 3, rules, at: 1, by: 'ada', via: 'approved' as const };
    expect(viaText({ ...v, approvedBy: ['bo'] })).toBe('Proposed by ada, approved by bo');
    expect(viaText({ ...v, proposedBy: 'cy', approvedBy: ['bo', 'di'] })).toBe('Proposed by cy, approved by bo, di');
    expect(viaText({ ...v, via: 'narrowed' })).toBe('narrowed by ada, in force at once');
    expect(viaText({ ...v, via: 'rolled back', again: 2 })).toBe('Rolled back by ada to v2');
    expect(viaText({ ...v, again: 2, approvedBy: ['bo'] })).toBe('Put back v2: proposed by ada, approved by bo');
  });
  it('lists the versions kept, and stands in for them when a record has none', () => {
    const kept = [{ version: 2, rules, at: 2, by: 'a', via: 'approved' as const }, { version: 1, rules, at: 1, by: 'a', via: 'approved' as const }];
    expect(versionsOf({ active: rules, activeAt: 2, activeBy: 'a', rev: 3, version: 2, versions: kept }).map((x) => x.version)).toEqual([2, 1]);
    // a record from before versions were kept: what is in force, and what came before it
    const old = versionsOf({ active: rules, activeAt: 5, activeBy: 'ada', rev: 3, previous: { default: { channel: 'stable' } } });
    expect(old.map((x) => x.version)).toEqual([2, 1]);
    expect(old[0]).toMatchObject({ rules, at: 5, by: 'ada' });
    expect(versionsOf({ active: rules, activeAt: 5, activeBy: 'ada', rev: 1 }).map((x) => x.version)).toEqual([1]);
    expect(versionsOf({ active: { default: { channel: 'stable' } }, activeAt: 0, activeBy: '', rev: 0 })).toEqual([]); // nothing has been in force
  });
});


const actionsOf = async (user: ReturnType<typeof userEvent.setup>, label: string) => {
  await user.click(await screen.findByRole('button', { name: `Actions for ${label}` }));
  return screen.getAllByRole('menuitem').map((m) => m.textContent?.trim());
};

describe('the Version rollout page', () => {
  it('shows what is in force: the default, and each named user with version and channel', async () => {
    renderAuthed(page());
    expect(await screen.findByRole('heading', { name: 'Version Rollout Management' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'In force in production' })).toBeInTheDocument();
    expect(screen.getByText('1.1.0 · stable')).toBeInTheDocument();
    expect(screen.getByText(/in force since/)).toHaveTextContent('Version v5');
    const table = await screen.findByRole('table', { name: 'Named users' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining('jane.doe'), expect.stringContaining('raj.new')]);
    expect(within(rows[0]!).getByText('1.2.0 · green')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Remove/ })).not.toBeInTheDocument(); // the actions are in a menu
    expect(screen.queryByRole('form', { name: 'Propose a change' })).not.toBeInTheDocument(); // proposing has a page of its own
  });

  it('has a Propose a change button in the header, the primary action only while nothing waits for approval', async () => {
    renderAuthed(page());
    const waitingLink = await screen.findByRole('link', { name: 'Propose a change' });
    expect(waitingLink).toHaveAttribute('href', '#/rollouts/new?app=catalog&env=production');
    expect(waitingLink).not.toHaveClass('primary'); // Approve is the primary action while a change waits
    expect(screen.getByRole('button', { name: 'Approve' })).toHaveClass('primary');
    cleanup();
    renderAuthed(page('app=checkout&env=production'));
    expect(await screen.findByRole('link', { name: 'Propose a change' })).toHaveClass('primary');
  });

  it('shows a change waiting for approval, who proposed it, what it does and how many approvals it has, and approving puts it in force', async () => {
    const user = userEvent.setup();
    renderAuthed(page());
    const waiting = await screen.findByRole('region', { name: 'Waiting for approval' });
    expect(waiting).toHaveTextContent('bo');
    expect(waiting).toHaveTextContent('priya.shah gets 1.2.0 · green');
    expect(waiting).toHaveTextContent('0 of 1 approval');
    expect(waiting).toHaveTextContent('2 people, the proposer included');
    await user.click(within(waiting).getByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('Approved: the change is in force now.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Waiting for approval' })).not.toBeInTheDocument());
    expect(within(await screen.findByRole('table', { name: 'Named users' })).getByText('priya.shah')).toBeInTheDocument();
  });

  it('does not let a proposer approve their own change when two people are needed', async () => {
    renderAuthed(page(), tokenWith({ sub: 'bo', preferred_username: 'bo', journey_admin: true }));
    const waiting = await screen.findByRole('region', { name: 'Waiting for approval' });
    expect(within(waiting).getByRole('button', { name: 'Approve' })).toBeDisabled();
    expect(waiting).toHaveTextContent('Someone else has to approve a change you proposed.');
  });

  it('rejecting drops the waiting change and leaves the rules as they are', async () => {
    const user = userEvent.setup();
    renderAuthed(page());
    const waiting = await screen.findByRole('region', { name: 'Waiting for approval' });
    await user.click(within(waiting).getByRole('button', { name: 'Reject' }));
    expect(await screen.findByText('Rejected. The rules in force are unchanged.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Waiting for approval' })).not.toBeInTheDocument());
    expect(screen.getByRole('table', { name: 'Named users' })).toBeInTheDocument();
  });

  it('starts empty and says what to do next', async () => {
    renderAuthed(page('app=checkout&env=production'));
    expect(await screen.findByText(/No rules yet: everyone gets the app's newest version on stable/)).toBeInTheDocument();
    expect(screen.getByText(/Use Propose a change/)).toBeInTheDocument();
  });

  it('explains Everyone else and Named users where the rules in force are shown', async () => {
    renderAuthed(page());
    expect(await screen.findByText(/Everyone else is everyone signed in who is not named below\. Named users always get the release shown for them/)).toBeInTheDocument();
    expect(screen.getByText('Everyone else', { selector: 'dt' })).toHaveAttribute('title', 'Everyone who is signed in and not named below');
  });

  it('shows the note of the page that proposed a change when it is opened from there', async () => {
    renderAuthed(page('app=catalog&env=production&saved=waits'));
    expect(await screen.findByText(/Proposed\. It waits for approval: 2 people are needed, you included/)).toBeInTheDocument();
    cleanup();
    renderAuthed(page('app=catalog&env=production&saved=now'));
    expect(await screen.findByText('These rules are in force now.')).toBeInTheDocument();
  });

  it('still shows a share that is already in force, and says the page does not change it', async () => {
    const token = tokenWith({ sub: 'ada', preferred_username: 'ada', journey_admin: true });
    const mock = createMockFetch(0);
    await mock(`${MOCK_BASE}/v1/rollouts/shell/production`, { method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ rules: { default: { version: '1.0.0', channel: 'stable' }, percent: { value: 20, ...green('1.1.0') } } }) });
    await mock(`${MOCK_BASE}/v1/rollouts/shell/production/approve`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    renderAuthed(page('app=shell&env=production'), token);
    expect(await screen.findByText(/20% get/)).toHaveTextContent('80% get 1.0.0 · stable, 20% get 1.1.0 · green');
    expect(screen.getByText(/A share of everyone else is in force \(set through the API\)/)).toBeInTheDocument();
  });

  it('removes a named user from a ⋯ menu, asks first, and the removal takes effect at once', async () => {
    const user = userEvent.setup();
    renderAuthed(page());
    await screen.findByRole('table', { name: 'Named users' });
    await chooseAction(user, 'jane.doe', 'Remove from the list');
    const ask = await screen.findByRole('alertdialog', { name: 'Remove jane.doe?' });
    await user.click(within(ask).getByRole('button', { name: 'Keep' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(screen.getByText('jane.doe')).toBeInTheDocument();
    await chooseAction(user, 'jane.doe', 'Remove from the list');
    await user.click(within(await screen.findByRole('alertdialog', { name: 'Remove jane.doe?' })).getByRole('button', { name: 'Remove' }));
    expect(await screen.findByText('These rules are in force now.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('jane.doe')).not.toBeInTheDocument());
    expect(screen.getByText('raj.new')).toBeInTheDocument();
  });

  it('edits an existing rule on a page of its own: the ⋯ menu of a named user, and of everyone else, open it', async () => {
    const user = userEvent.setup();
    renderAuthed(page());
    await screen.findByRole('table', { name: 'Named users' });
    await chooseAction(user, 'jane.doe', 'Edit');
    await waitFor(() => expect(window.location.hash).toBe('#/rollouts/edit?app=catalog&env=production&user=jane.doe'));
    cleanup();
    renderAuthed(page());
    await screen.findByRole('table', { name: 'Named users' });
    await chooseAction(user, 'these rules', 'Edit everyone else');
    await waitFor(() => expect(window.location.hash).toBe('#/rollouts/edit?app=catalog&env=production'));
    expect(menuPath(parseHash('#/rollouts/edit?app=catalog'))).toBe('/rollouts');
  });

  it('changes what one named user gets: it starts from the rule, shows the change, and goes back to the list with a note', async () => {
    const user = userEvent.setup();
    renderAuthed(editPage());
    expect(await screen.findByRole('heading', { name: 'Edit Rule' })).toBeInTheDocument();
    const form = await screen.findByRole('form', { name: 'Edit rule' });
    expect(within(form).getByRole('button', { name: 'Propose change' })).toBeDisabled(); // nothing changed yet
    expect(within(form).getByText('Nothing to change yet.')).toBeInTheDocument();
    const version = within(form).getByLabelText('jane.doe gets version');
    expect(version).toHaveValue('1.2.0');
    await user.clear(version);
    await user.type(version, '1.3.0');
    expect(await within(form).findByText(/jane\.doe now gets 1\.3\.0 · green \(was 1\.2\.0 · green\)/)).toBeInTheDocument();
    await user.click(within(form).getByRole('button', { name: 'Propose change' }));
    await waitFor(() => expect(window.location.hash).toMatch(/^#\/rollouts\?app=catalog&saved=(now|waits)$/));
  });

  it('changes what everyone else gets, and says kindly when the named user is not in the rules', async () => {
    const user = userEvent.setup();
    renderAuthed(editPage('app=catalog&env=production'));
    const form = await screen.findByRole('form', { name: 'Edit rule' });
    expect(within(form).getByLabelText('Default version')).toHaveValue('1.1.0');
    await user.clear(within(form).getByLabelText('Default version'));
    await user.type(within(form).getByLabelText('Default version'), '1.2.0');
    expect(await within(form).findByText(/Everyone else gets 1\.2\.0 · stable \(was 1\.1\.0 · stable\)/)).toBeInTheDocument();
    cleanup();
    renderAuthed(editPage('app=catalog&env=production&user=nobody.here'));
    expect(await screen.findByText(/nobody\.here is not named in the rules of production/)).toBeInTheDocument();
  });

  it('keeps the edit page for admins', async () => {
    renderAuthed(editPage(), viewer());
    expect(await screen.findByText(/Only admins can see or change/)).toBeInTheDocument();
  });

  it('manages the recorder (rrweb) rules of an app under Journey Configuration: the same page, with the share of everyone else on and no channels', async () => {
    const user = userEvent.setup();
    renderAuthed(<RolloutPage params={new URLSearchParams('app=maple-market&env=production')} recorder />);
    expect(await screen.findByRole('heading', { name: 'Recorder Rollout' })).toBeInTheDocument();
    expect(await screen.findByText(/No rules yet: everyone is recorded with the rrweb that comes with the SDK/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Propose a change' })).toHaveAttribute('href', '#/configuration/recorder/new?app=maple-market&env=production');
    cleanup();
    renderAuthed(<RecorderNewPage params={new URLSearchParams('app=maple-market&env=production')} />);
    const form = await screen.findByRole('form', { name: 'Propose a change' });
    expect(within(form).getByText('A share of everyone else')).toBeInTheDocument(); // offered for the recorder
    expect(within(form).queryByLabelText(/channel/)).not.toBeInTheDocument(); // the recorder has no channels
    await user.type(within(form).getByLabelText('Default version'), '2.2.2');
    await user.clear(within(form).getByLabelText('Share of everyone else, in percent'));
    await user.type(within(form).getByLabelText('Share of everyone else, in percent'), '20');
    await user.type(within(form).getByLabelText('Share version'), '2.4.0');
    await user.click(within(form).getByRole('button', { name: /Propose change|Narrow now/ }));
    await waitFor(() => expect(window.location.hash).toMatch(/^#\/configuration\/recorder\?app=maple-market&env=production&saved=(now|waits)$/));
  });

  it('shows the recorder rules in force and edits the share on a page of its own', async () => {
    const user = userEvent.setup();
    const token = tokenWith({ sub: 'ada', preferred_username: 'ada', journey_admin: true });
    const mock = createMockFetch(0);
    await mock(`${MOCK_BASE}/v1/rollouts/rrweb-maple-market/production`, { method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ rules: { default: { version: '2.2.2', channel: 'stable' }, percent: { value: 20, version: '2.4.0', channel: 'stable' } } }) });
    await mock(`${MOCK_BASE}/v1/rollouts/rrweb-maple-market/production/approve`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    renderAuthed(<RolloutPage params={new URLSearchParams('app=maple-market&env=production&saved=now')} recorder />, token);
    await screen.findByRole('heading', { name: 'In force in production' });
    expect(screen.getByText(/20% get/)).toHaveTextContent('80% get 2.2.2, 20% get 2.4.0');
    await chooseAction(user, 'these rules', 'Edit the share');
    await waitFor(() => expect(window.location.hash).toBe('#/configuration/recorder/edit?app=maple-market&env=production&rule=share'));
    cleanup();
    renderAuthed(<RolloutEditPage params={new URLSearchParams('app=maple-market&env=production&rule=share')} recorder />, token);
    expect(await screen.findByRole('heading', { name: 'Edit Share' })).toBeInTheDocument();
    const pct = await screen.findByLabelText('Share of everyone else, in percent');
    expect(pct).toHaveValue(20);
    await user.clear(pct);
    await user.type(pct, '50');
    expect(await screen.findByText(/50% of everyone else get 2\.4\.0/)).toBeInTheDocument();
  });

  it('rolls back to the earlier rules from a ⋯ menu, only after asking', async () => {
    const user = userEvent.setup();
    renderAuthed(page());
    await screen.findByRole('table', { name: 'Named users' });
    await chooseAction(user, 'these rules', 'Roll back to the earlier rules');
    const ask = await screen.findByRole('alertdialog', { name: 'Roll back?' });
    expect(ask).toHaveTextContent('drops the change waiting for approval');
    await user.click(within(ask).getByRole('button', { name: 'Keep' }));
    expect(screen.getByText('raj.new')).toBeInTheDocument(); // nothing happened
    await chooseAction(user, 'these rules', 'Roll back to the earlier rules');
    await user.click(within(await screen.findByRole('alertdialog', { name: 'Roll back?' })).getByRole('button', { name: 'Roll back' }));
    expect(await screen.findByText('Rolled back to the earlier rules.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('raj.new')).not.toBeInTheDocument());
    expect(screen.getByText('jane.doe')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Waiting for approval' })).not.toBeInTheDocument();
  });

  it('has no rollback when there is nothing earlier to go back to', async () => {
    renderAuthed(page('app=checkout&env=production'));
    await screen.findByText(/No rules yet/);
    expect(screen.queryByRole('button', { name: 'Actions for these rules' })).not.toBeInTheDocument();
  });

  it('sets how many people a change needs, and says what that means', async () => {
    const user = userEvent.setup();
    renderAuthed(page());
    const select = await screen.findByRole('combobox', { name: 'People needed to approve a change' });
    expect(select).toHaveValue('2');
    await user.selectOptions(select, '1');
    expect(await screen.findByText('A change now needs 1 person.')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('region', { name: 'Waiting for approval' })).toHaveTextContent('1 person (you may approve your own change while one is enough)'));
    expect(screen.getByText(/With 1, whoever proposes a change may approve it themselves: for testing/)).toBeInTheDocument();
  });

  it('is for admins only: anyone else gets a lock note, no tabs and nothing to change', async () => {
    renderAuthed(page(), viewer());
    expect(await screen.findByText('Only admins can see or change who gets which version.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Propose a change' })).not.toBeInTheDocument();
  });
});

describe('the tabs: Rules, Versions and Audit log', () => {
  it('has three tabs, Rules first, with the number of versions, and keeps the tab in the address', async () => {
    const user = userEvent.setup();
    renderAuthed(page());
    const tabs = await screen.findAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual(['Rules', 'Versions (5)', 'Audit log']);
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true');
    await user.click(tabs[1]!);
    expect(window.location.hash).toContain('/rollouts?');
    expect(window.location.hash).toContain('tab=versions');
    await user.click(tabs[2]!);
    expect(window.location.hash).toContain('tab=audit');
    await user.click(tabs[0]!);
    expect(window.location.hash).not.toContain('tab='); // Rules is the default and is left out
  });

  it('lists every version newest first, the one in force as Active and the others as Earlier, with who, when, why and how', async () => {
    renderAuthed(page('app=catalog&env=production&tab=versions'));
    const table = await screen.findByRole('table', { name: 'Versions of the rules' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.map((r) => within(r).getByRole('rowheader').textContent)).toEqual(['v5', 'v4', 'v3', 'v2', 'v1']);
    expect(within(rows[0]!).getByText('Active')).toBeInTheDocument();
    for (const r of rows.slice(1)) expect(within(r).getByText('Earlier')).toBeInTheDocument();
    expect(rows[0]).toHaveTextContent('ada');
    expect(rows[0]).toHaveTextContent('Green is fixed: raj joins the testers');
    expect(rows[0]).toHaveTextContent('default 1.1.0 · stable, 2 named users');
    expect(rows[0]).toHaveTextContent('Proposed by ada, approved by bo');
    expect(rows[1]).toHaveTextContent('Rolled back by bo');
    expect(rows[2]).toHaveTextContent('default 1.1.0 · stable, 4 named users');
    expect(rows[4]).toHaveTextContent('default 1.0.0 · stable');
  });

  it('offers View for every version, and Compare and Use again only for the earlier ones', async () => {
    const user = userEvent.setup();
    renderAuthed(page('app=catalog&env=production&tab=versions'));
    await screen.findByRole('table', { name: 'Versions of the rules' });
    expect(await actionsOf(user, 'version 5')).toEqual(['View']);
    await user.keyboard('{Escape}');
    expect(await actionsOf(user, 'version 3')).toEqual(['View', 'Compare with active', 'Use these rules again']);
  });

  it('shows the default and the named users of a version when asked, and hides them again', async () => {
    const user = userEvent.setup();
    renderAuthed(page('app=catalog&env=production&tab=versions'));
    await screen.findByRole('table', { name: 'Versions of the rules' });
    expect(screen.queryByRole('region', { name: 'Version 3' })).not.toBeInTheDocument(); // progressive disclosure
    await chooseAction(user, 'version 3', 'View');
    const box = await screen.findByRole('region', { name: 'Version 3' });
    expect(box).toHaveTextContent('Everyone else gets 1.1.0 · stable');
    const users = within(box).getByRole('table', { name: 'Named users in v3' });
    expect(within(users).getAllByRole('rowheader').map((r) => r.textContent)).toEqual(['beta.one', 'beta.three', 'beta.two', 'jane.doe']);
    await chooseAction(user, 'version 3', 'Hide');
    expect(screen.queryByRole('region', { name: 'Version 3' })).not.toBeInTheDocument();
  });

  it('compares a version with the rules in force: what would change', async () => {
    const user = userEvent.setup();
    renderAuthed(page('app=catalog&env=production&tab=versions'));
    await screen.findByRole('table', { name: 'Versions of the rules' });
    await chooseAction(user, 'version 3', 'Compare with active');
    const box = await screen.findByRole('region', { name: 'Compare v3 with the rules in force' });
    expect(box).toHaveTextContent('If v3 were used again instead of v5');
    expect(box).toHaveTextContent('3 users (beta.one, beta.two, beta.three) get 1.2.0 · green');
    expect(box).toHaveTextContent('raj.new no longer named');
    await chooseAction(user, 'version 2', 'Compare with active');
    expect(await screen.findByRole('region', { name: 'Compare v2 with the rules in force' })).toHaveTextContent('raj.new no longer named');
    expect(screen.queryByRole('region', { name: 'Compare v3 with the rules in force' })).not.toBeInTheDocument(); // one at a time
  });

  it('asks before using earlier rules again, and a narrowing takes effect at once as a new version', async () => {
    const user = userEvent.setup();
    renderAuthed(page('app=catalog&env=production&tab=versions'));
    await screen.findByRole('table', { name: 'Versions of the rules' });
    await chooseAction(user, 'version 2', 'Use these rules again');
    const ask = await screen.findByRole('alertdialog', { name: 'Use the rules of v2 again?' });
    expect(ask).toHaveTextContent('default 1.1.0 · stable, 1 named user');
    expect(ask).toHaveTextContent('It only narrows what people get, so it takes effect at once.');
    expect(ask).toHaveTextContent('It replaces the change waiting for approval.');
    await user.click(within(ask).getByRole('button', { name: 'Keep the rules in force' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(within(await screen.findByRole('table', { name: 'Versions of the rules' })).getAllByRole('row')).toHaveLength(6); // nothing was done
    await chooseAction(user, 'version 2', 'Use these rules again');
    await user.click(within(await screen.findByRole('alertdialog', { name: 'Use the rules of v2 again?' })).getByRole('button', { name: 'Use these rules' }));
    expect(await screen.findByText('The rules of v2 are in force again.')).toBeInTheDocument();
    const table = await screen.findByRole('table', { name: 'Versions of the rules' });
    await waitFor(() => expect(within(table).getAllByRole('row')).toHaveLength(7));
    const rows = within(table).getAllByRole('row').slice(1);
    expect(within(rows[0]!).getByRole('rowheader')).toHaveTextContent('v6');
    expect(within(rows[0]!).getByText('Active')).toBeInTheDocument();
    expect(rows[0]).toHaveTextContent('Put back v2');
    expect(within(rows[1]!).getByText('Earlier')).toBeInTheDocument(); // v5 is no longer the one in force
    expect(screen.getByRole('tab', { name: 'Versions (6)' })).toBeInTheDocument();
  });

  it('says a widening waits for approval, and proposes it instead of putting it in force', async () => {
    const user = userEvent.setup();
    renderAuthed(page('app=catalog&env=production&tab=versions'));
    await screen.findByRole('table', { name: 'Versions of the rules' });
    await chooseAction(user, 'version 3', 'Use these rules again');
    const ask = await screen.findByRole('alertdialog', { name: 'Use the rules of v3 again?' });
    expect(ask).toHaveTextContent('It gives more people a new release, so it waits for 2 people to approve it, you included.');
    await user.click(within(ask).getByRole('button', { name: 'Use these rules' }));
    expect(await screen.findByText(/Proposed putting back v3\. Proposed\. It waits for approval/)).toBeInTheDocument();
    const waiting = await screen.findByRole('region', { name: 'Waiting for approval' });
    expect(waiting).toHaveTextContent('puts back v3');
    expect(waiting).toHaveTextContent('3 users (beta.one, beta.two, beta.three) get 1.2.0 · green');
    expect(within(screen.getByRole('table', { name: 'Versions of the rules' })).getAllByRole('row')).toHaveLength(6); // still five versions: it is not in force
  });

  it('says there are no versions yet when no rules have been in force', async () => {
    renderAuthed(page('app=checkout&env=production&tab=versions'));
    expect(await screen.findByText(/No rules have been in force yet/)).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Versions' })).toBeInTheDocument(); // no count when there is none
    expect(screen.queryByRole('table', { name: 'Versions of the rules' })).not.toBeInTheDocument();
  });

  it('lists the audit log, newest first, with who and what', async () => {
    renderAuthed(page('app=catalog&env=production&tab=audit'));
    const hist = await screen.findByRole('heading', { name: 'Audit log' });
    const items = await within(hist.closest('section')!).findAllByRole('listitem');
    expect(items[0]).toHaveTextContent('bo');
    expect(items[0]).toHaveTextContent('proposed: default=1.1.0@stable');
    expect(items.some((i) => i.textContent?.includes('changed the approvals needed'))).toBe(true);
    expect(items.some((i) => i.textContent?.includes('put in force'))).toBe(true);
  });

  it('does not load the audit log until its tab is open', async () => {
    renderAuthed(page());
    await screen.findByRole('table', { name: 'Named users' });
    expect(screen.queryByRole('heading', { name: 'Audit log' })).not.toBeInTheDocument();
  });
});

describe('the page that proposes a change (#/rollouts/new)', () => {
  it('has a page of its own: a way back, a title that says where, and the editor starting from the rules in force', async () => {
    renderAuthed(newPage());
    expect(await screen.findByRole('heading', { level: 1, name: 'Propose a Change' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '← Version Rollout' })).toHaveAttribute('href', '#/rollouts?app=catalog');
    expect(screen.getByText(/in the/)).toHaveTextContent('In the micro app catalog, in the production environment');
    expect(await screen.findByRole('form', { name: 'Propose a change' })).toBeInTheDocument();
    expect(screen.getByLabelText('Default version')).toHaveValue('1.1.0');
    expect(screen.getByRole('button', { name: 'Propose change' })).toHaveClass('primary'); // the one primary action of the page
    expect(screen.getByRole('button', { name: 'Propose change' })).toBeDisabled(); // nothing is different yet
    expect(screen.getByText('Nothing to change yet.')).toBeInTheDocument();
  });

  it('explains Everyone else and Named users, and does not offer a share of everyone else', async () => {
    renderAuthed(newPage());
    await screen.findByRole('form', { name: 'Propose a change' });
    expect(screen.getByText(/The release everyone who is signed in gets, unless they are named below/)).toBeInTheDocument();
    expect(screen.getByText(/People who always get the release you choose here, whatever the default is/)).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Everyone else' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Named users' })).toBeInTheDocument();
    expect(screen.queryByText('A share of everyone else')).not.toBeInTheDocument();
    expect(screen.queryByRole('spinbutton')).not.toBeInTheDocument();
  });

  it('uses the channels of the app for the channel choices, stable first', async () => {
    renderAuthed(newPage());
    const select = await screen.findByLabelText('Default channel');
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['stable', 'green']);
  });

  it('proposes from there, goes back to the list with a note, and the change waits for approval', async () => {
    const user = userEvent.setup();
    renderAuthed(newPage('app=checkout&env=production'));
    await user.type(await screen.findByRole('textbox', { name: 'Usernames to add' }), 'Jane.Doe, raj');
    await user.type(screen.getByLabelText('They get version'), '2.0.0');
    expect(await screen.findByText(/This gives more people a new release, so it waits for 1 person to approve it/)).toBeInTheDocument();
    expect(screen.getByText('2 users (jane.doe, raj) get 2.0.0 · stable')).toBeInTheDocument();
    await user.type(screen.getByRole('textbox', { name: 'Note' }), 'Try it with support');
    await user.click(screen.getByRole('button', { name: 'Propose change' }));
    await waitFor(() => expect(window.location.hash).toBe('#/rollouts?app=checkout&saved=waits'));
    cleanup();
    // the list it goes back to: the note, the waiting change, Approve as the primary action
    const user2 = userEvent.setup();
    renderAuthed(page('app=checkout&env=production&saved=waits'));
    expect(await screen.findByText(/Proposed\. It waits for approval: 1 person is needed \(you may approve your own change while one is enough\)/)).toBeInTheDocument();
    const waiting = await screen.findByRole('region', { name: 'Waiting for approval' });
    expect(waiting).toHaveTextContent('Try it with support');
    expect(screen.getByRole('button', { name: 'Approve' })).toHaveClass('primary');
    expect(screen.getByRole('link', { name: 'Propose a change' })).not.toHaveClass('primary');
    await user2.click(screen.getByRole('button', { name: 'Approve' }));
    await screen.findByText('Approved: the change is in force now.');
    const table = await screen.findByRole('table', { name: 'Named users' });
    expect(within(table).getByText('jane.doe')).toBeInTheDocument();
    expect(within(table).getByText('raj')).toBeInTheDocument();
  });

  it('says what a change will do: nothing while it is the same as in force, and that it waits for approval once a user is added', async () => {
    const user = userEvent.setup();
    renderAuthed(newPage());
    const def = await screen.findByLabelText('Default version');
    await user.clear(def);
    await user.type(def, '1.1.0');
    expect(screen.getByRole('button', { name: 'Propose change' })).toBeDisabled(); // the same default is nothing to change
    await user.type(screen.getByRole('textbox', { name: 'Usernames to add' }), 'priya.shah');
    expect(await screen.findByText(/waits for 2 people to approve it, you included/)).toBeInTheDocument();
  });

  it('refuses a bad username or version before it is sent, and says why', async () => {
    const user = userEvent.setup();
    renderAuthed(newPage('app=checkout&env=production'));
    await user.type(await screen.findByRole('textbox', { name: 'Usernames to add' }), 'bad!name');
    expect(await screen.findByText(/“bad!name” is not a username/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Propose change' })).toBeDisabled();
  });

  it('keeps a share that is already in force when a user is added, instead of dropping it', async () => {
    const user = userEvent.setup();
    const token = tokenWith({ sub: 'ada', preferred_username: 'ada', journey_admin: true });
    const mock = createMockFetch(0);
    await mock(`${MOCK_BASE}/v1/rollouts/shell/production`, { method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ rules: { default: { version: '1.0.0', channel: 'stable' }, percent: { value: 20, ...green('1.1.0') } } }) });
    await mock(`${MOCK_BASE}/v1/rollouts/shell/production/approve`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    renderAuthed(newPage('app=shell&env=production'), token);
    await user.type(await screen.findByRole('textbox', { name: 'Usernames to add' }), 'jane.doe');
    expect(await screen.findByText('jane.doe gets newest · stable')).toBeInTheDocument();
    expect(screen.queryByText(/No percentage any more/)).not.toBeInTheDocument();
  });

  it('is for admins only: anyone else gets a lock note and no form', async () => {
    renderAuthed(newPage(), viewer());
    expect(await screen.findByText(/Only admins can create or change who gets which version of an app/)).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'Propose a change' })).not.toBeInTheDocument();
    cleanup();
    renderAuthed(newPage(), admin());
    expect(await screen.findByRole('form', { name: 'Propose a change' })).toBeInTheDocument();
  });

  it('is a "New" page of the Version rollout list, so the left menu keeps that item marked', () => {
    expect(parseHash('#/rollouts/new?app=catalog&env=staging')).toMatchObject({ name: 'create', kind: 'rollout' });
    expect(menuPath(parseHash('#/rollouts/new'))).toBe('/rollouts');
  });
});
