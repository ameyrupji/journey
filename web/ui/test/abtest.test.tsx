import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Analysis } from '../src/api/types';
import { armTone, cumulative, flagProblem, probability, shares, signed, slugify, verdict } from '../src/lib/experiments';
import { NAV_ITEMS } from '../src/lib/nav';
import { DETAIL_PARENT, menuPath, parseHash } from '../src/lib/route';
import { resetMockCatalog } from '../src/mock/handler';
import { ExperimentDetailPage, ExperimentEditPage } from '../src/pages/ExperimentDetailPage';
import { ExperimentsPage } from '../src/pages/ExperimentsPage';
import { FlagEditPage, FlagsPage } from '../src/pages/FlagsPage';
import { LayerEditPage, LayersPage } from '../src/pages/LayersPage';
import { NewItemPage } from '../src/pages/NewItemPage';
import { chooseAction, renderAuthed, tokenWith } from './helpers';

beforeEach(() => {
  resetMockCatalog();
  window.location.hash = '';
});

const viewerTok = () => tokenWith({ sub: 'v', journey_apps: ['checkout'] });
const flags = (q = 'app=checkout') => <FlagsPage params={new URLSearchParams(q)} />;
const exps = (q = '') => <ExperimentsPage params={new URLSearchParams(q)} />;
const layers = (q = 'app=checkout') => <LayersPage params={new URLSearchParams(q)} />;
const layerEdit = (q = 'app=checkout&id=checkout-page') => <LayerEditPage params={new URLSearchParams(q)} />;
const newItem = (kind: Parameters<typeof NewItemPage>[0]['kind'], q = 'app=checkout') => <NewItemPage kind={kind} params={new URLSearchParams(q)} />;
const detail = (id: string, q = '') => <ExperimentDetailPage id={id} params={new URLSearchParams(q)} />;
const flagEdit = (q = 'app=checkout&key=place-order-button') => <FlagEditPage params={new URLSearchParams(q)} />;
const expEdit = (id = 'search-box-test') => <ExperimentEditPage params={new URLSearchParams(`id=${id}`)} />;

describe('routes and menu', () => {
  it('opens Flags, Experiment (and one experiment under it) and Layers, all live', () => {
    expect(parseHash('#/flags?app=catalog')).toMatchObject({ name: 'flags' });
    expect(parseHash('#/content?app=shell')).toMatchObject({ name: 'content' });
    expect(menuPath(parseHash('#/content'))).toBe('/content');
    expect(parseHash('#/experiments')).toMatchObject({ name: 'experiments' });
    expect(parseHash('#/experiments/order-button-test')).toMatchObject({ name: 'experimentDetail', id: 'order-button-test' });
    expect(parseHash('#/layers')).toMatchObject({ name: 'layers' });
    expect(menuPath(parseHash('#/experiments/order-button-test'))).toBe('/experiments');
    for (const id of ['flags', 'content', 'experiments', 'layers']) expect(NAV_ITEMS.find((i) => i.id === id)?.live, id).toBe(true);
  });

  it('gives changing an existing flag, content item, experiment or service a page of its own, kept under its list (and "edit" is not an experiment id)', () => {
    const pages: Array<[string, string, string]> = [
      ['flagEdit', '/flags/edit?app=checkout&key=place-order-button', '/flags'],
      ['contentEdit', '/content/edit?app=catalog&id=site-banner', '/content'],
      ['experimentEdit', '/experiments/edit?id=order-button-test', '/experiments'],
      ['catalogEdit', '/catalog/edit?service=claims-api', '/catalog'],
      ['layerEdit', '/layers/edit?app=checkout&id=checkout-page', '/layers'],
    ];
    for (const [name, path, list] of pages) {
      expect(parseHash(`#${path}`), path).toMatchObject({ name });
      expect(menuPath(parseHash(`#${path}`)), path).toBe(list);
    }
    expect(parseHash('#/experiments/edit?id=x').name).not.toBe('experimentDetail');
    expect(DETAIL_PARENT.flagEdit).toBe('/flags'); // another micro app has no such flag: back to the list
    expect(DETAIL_PARENT.contentEdit).toBe('/content');
    expect(DETAIL_PARENT.experimentEdit).toBe('/experiments');
  });

  it('gives every kind of new item a page of its own, kept under the list it joins (and "new" is not an experiment id)', () => {
    const pages: Array<[string, string, string]> = [['flag', '/flags/new', '/flags'], ['content', '/content/new', '/content'], ['layer', '/layers/new', '/layers'], ['experiment', '/experiments/new', '/experiments'], ['appconfig', '/app-config/new', '/app-config'], ['service', '/catalog/new', '/catalog']];
    for (const [kind, path, list] of pages) {
      expect(parseHash(`#${path}?app=checkout`), path).toMatchObject({ name: 'create', kind });
      expect(menuPath(parseHash(`#${path}`)), path).toBe(list);
    }
    expect(parseHash('#/experiments/new').name).not.toBe('experimentDetail');
  });

  it('shows someone who is not an admin a note, not the form', async () => {
    renderAuthed(newItem('flag'), viewerTok());
    expect(await screen.findByText(/Only admins can create or change flags/)).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'New flag' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Feature Flags/ })).toHaveAttribute('href', '#/flags?app=checkout&env=production');
  });
});

describe('experiment helpers', () => {
  it('make ids, signed percentages and probabilities that are never exactly 0 or 100', () => {
    expect(slugify('Order button: wording!')).toBe('order-button-wording');
    expect([signed(0.395), signed(-0.06), signed(0), signed(0.1234, 2)]).toEqual(['+39.5%', '−6%', '0%', '+12.34%']);
    expect([probability(0.9999), probability(0.0001), probability(0.989)]).toEqual(['>99.9%', '<0.1%', '98.9%']);
  });
  const arms = (a: number, b: number) => [
    { key: 'control', sessions: 500, goals: 50, rate: 0.1, improvement: 0, low: 0, high: 0, beatsBaseline: 0, bestProb: 1 - a },
    { key: 'green', sessions: 500, goals: 70, rate: 0.14, improvement: 0.4, low: 0.1, high: 0.7, beatsBaseline: a, bestProb: b },
  ];
  const base: Analysis = { baseline: 'control', arms: arms(0.99, 0.99), enoughData: true, srmP: 0.8, srm: false, winner: 'green' };
  const exp = { app: 'a', id: 'e', name: 'E', flag: 'f', goal: { event: 'conversion', direction: 'up' as const }, traffic: 50, status: 'running' as const, layerStart: 0 };
  it('tell the reader: a winner, no winner yet, too early, a broken split, or not started', () => {
    expect(verdict(base, exp)).toMatchObject({ tone: 'good', headline: 'green is the winner' });
    expect(verdict({ ...base, winner: undefined, arms: arms(0.8, 0.8) }, exp)).toMatchObject({ tone: 'flat', headline: 'No clear winner yet' });
    expect(verdict({ ...base, enoughData: false, winner: undefined }, exp)).toMatchObject({ tone: 'wait', headline: 'Too early to call' });
    expect(verdict({ ...base, srm: true }, exp).headline).toBe('The split looks wrong');
    expect(verdict(undefined, exp).headline).toBe('Not started');
  });
  it('colour a change by its direction, and call it flat when its interval covers zero', () => {
    const a = arms(0.9, 0.9)[1]!;
    expect([armTone(a, 'up'), armTone(a, 'down'), armTone({ ...a, low: -0.1 }, 'up')]).toEqual(['good', 'bad', 'flat']);
  });
  it('count goal rates up to each day', () => {
    const days = cumulative([{ day: 1, arms: [{ key: 'a', sessions: 10, goals: 1 }, { key: 'b', sessions: 10, goals: 2 }] }, { day: 2, arms: [{ key: 'a', sessions: 10, goals: 3 }] }], ['a', 'b']);
    expect(days[1]!.rates).toEqual({ a: 0.2, b: 0.2 });
  });
  it('check a flag as typed', () => {
    const f = { app: 'a', key: 'k', name: 'N', enabled: true, rollout: 100, default: 'a', variants: [{ key: 'a', weight: 1 }, { key: 'b', weight: 1 }] };
    expect(flagProblem(f, true)).toBe('');
    expect(flagProblem({ ...f, key: 'Bad Key' }, true)).toMatch(/key/);
    expect(flagProblem({ ...f, key: 'Bad Key' }, false)).toBe(''); // an existing key is not edited
    expect(flagProblem({ ...f, default: 'z' }, true)).toMatch(/default/);
    expect(flagProblem({ ...f, variants: [{ key: 'a', weight: 0 }, { key: 'b', weight: 0 }] }, true)).toMatch(/weight/);
    expect(flagProblem({ ...f, variants: [{ key: 'a', weight: 1 }, { key: 'a', weight: 1 }] }, true)).toMatch(/same key/);
    expect(shares({ variants: [{ key: 'a', weight: 1 }, { key: 'b', weight: 3 }] })).toEqual([{ key: 'a', share: 0.25 }, { key: 'b', share: 0.75 }]);
  });
});

describe('the Flags page', () => {
  it('highlights the flag named in the address, the one an experiment links to', async () => {
    renderAuthed(flags('app=checkout&flag=place-order-button'));
    await screen.findByText('place-order-button');
    expect(document.querySelector('tr[data-flag="place-order-button"]')).toHaveClass('is-active');
  });
  it('lists the flags of an app with their state, variants (the default marked), with no time range or session counts', async () => {
    renderAuthed(flags());
    expect(await screen.findByRole('heading', { level: 1, name: 'Feature Flag Management' })).toBeInTheDocument();
    const row = (await screen.findByText('Place order button')).closest('tr')!;
    expect(row).toHaveTextContent('place-order-button');
    expect(within(row).getByText('control 50%')).toHaveClass('chip-default');
    expect(within(row).getByText('green 50%')).not.toHaveClass('chip-default');
    expect(row).not.toHaveTextContent('173');
    expect(screen.queryByRole('columnheader', { name: 'Sessions shown each' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Last 7 days|period|range/i })).not.toBeInTheDocument();
    expect(within(row).getByRole('link', { name: /Order button wording/ })).toHaveAttribute('href', '#/experiments/order-button-test');
    expect(screen.queryByText('Recommendations layout')).not.toBeInTheDocument(); // another app
  });

  it('is read-only for someone who is not an admin', async () => {
    renderAuthed(flags(), viewerTok());
    await screen.findByText('Place order button');
    expect(screen.queryByRole('link', { name: 'New flag' })).not.toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.getByText('Only admins can create or change flags.')).toBeInTheDocument();
  });

  it('creates a flag on its own page: the key follows the name, a bad form cannot be saved, and the flag appears on the list', async () => {
    const user = userEvent.setup();
    const list = renderAuthed(flags());
    expect(await screen.findByRole('link', { name: 'New flag' })).toHaveAttribute('href', '#/flags/new?app=checkout&env=production'); // a link to a page, not a form in the list
    expect(screen.queryByRole('form', { name: 'New flag' })).not.toBeInTheDocument();
    list.unmount();
    renderAuthed(newItem('flag'));
    const form = await screen.findByRole('form', { name: 'New flag' });
    await user.type(within(form).getByLabelText('Name'), 'Gift wrap');
    expect(within(form).getByLabelText(/^Key/)).toHaveValue('gift-wrap');
    await user.clear(within(form).getByLabelText('Variant 2 key'));
    expect(await within(form).findByRole('alert')).toHaveTextContent(/Every variant key/);
    expect(within(form).getByRole('button', { name: 'Save flag' })).toBeDisabled();
    await user.type(within(form).getByLabelText('Variant 2 key'), 'wrapped');
    await user.click(within(form).getByRole('button', { name: 'Save flag' }));
    await waitFor(() => expect(window.location.hash).toBe('#/flags?app=checkout&env=production&saved=Gift%20wrap'));
    cleanup();
    renderAuthed(flags('app=checkout&saved=Gift wrap'));
    expect(await screen.findByText('Gift wrap')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/Saved Gift wrap/);
  });

  it('turns a flag on and off, and refuses to delete one that an experiment uses', async () => {
    const user = userEvent.setup();
    renderAuthed(flags());
    const sw = await screen.findByRole('switch', { name: 'Free shipping banner is on' });
    expect(sw).toBeChecked();
    await user.click(sw);
    await user.click(within(await screen.findByRole('alertdialog', { name: 'Turn off Free shipping banner?' })).getByRole('button', { name: 'Turn off' }));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Free shipping banner is on' })).not.toBeChecked());
    await chooseAction(user, 'Place order button', 'Delete');
    await user.click(await screen.findByRole('button', { name: 'Delete it' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/order-button-test uses this flag/);
  });

  it('opens the edit page from the ⋯ menu, and the list holds no form', async () => {
    const user = userEvent.setup();
    renderAuthed(flags());
    await chooseAction(user, 'Place order button', 'Edit');
    await waitFor(() => expect(window.location.hash).toBe('#/flags/edit?app=checkout&env=production&key=place-order-button'));
    expect(screen.queryByRole('form', { name: /^Edit / })).not.toBeInTheDocument();
  });

  it('edits a flag on a page of its own: the key is fixed, and saving goes back to the list with a note', async () => {
    const user = userEvent.setup();
    renderAuthed(flagEdit('app=checkout&key=free-shipping-banner'));
    expect(await screen.findByRole('heading', { level: 1, name: 'Edit Flag' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '← Feature Flags' })).toHaveAttribute('href', '#/flags?app=checkout&env=production');
    const form = await screen.findByRole('form', { name: /Edit free-shipping-banner/ });
    expect(within(form).getByLabelText(/^Key/)).toBeDisabled(); // the key is what apps ask for
    const name = within(form).getByLabelText('Name');
    await user.clear(name);
    await user.type(name, 'Free shipping strip');
    await user.click(within(form).getByRole('button', { name: 'Save flag' }));
    await waitFor(() => expect(window.location.hash).toBe('#/flags?app=checkout&env=production&edited=Free%20shipping%20strip'));
    cleanup();
    renderAuthed(flags('app=checkout&edited=Free shipping strip'));
    expect(await screen.findByText('Free shipping strip')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Saved Free shipping strip. The SDK picks it up within about a minute.');
  });

  it('will not change the variants of a flag that a running experiment is testing', async () => {
    const user = userEvent.setup();
    renderAuthed(flagEdit());
    const form = await screen.findByRole('form', { name: /Edit place-order-button/ });
    const w = within(form).getByLabelText('Variant 2 weight');
    await user.clear(w);
    await user.type(w, '10');
    await user.click(within(form).getByRole('button', { name: 'Save flag' }));
    expect(await within(form).findByRole('alert')).toHaveTextContent(/running experiment/);
    expect(window.location.hash).not.toContain('edited'); // it stays on the page, with the reason
  });

  it('cancelling the edit goes back to the list', async () => {
    const user = userEvent.setup();
    renderAuthed(flagEdit());
    await user.click(await screen.findByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(window.location.hash).toBe('#/flags?app=checkout&env=production'));
  });

  it('says when there is no such flag, and is locked for someone who is not an admin', async () => {
    renderAuthed(flagEdit('app=checkout&key=nope'));
    expect(await screen.findByText(/There is no flag “nope” in checkout/)).toBeInTheDocument();
    cleanup();
    renderAuthed(flagEdit(), viewerTok());
    expect(await screen.findByText(/Only admins can create or change flags/)).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: /^Edit / })).not.toBeInTheDocument();
  });
});

describe('the Experiment page', () => {
  it('lists every experiment with its status, flag, goal, layer and sessions, in tabs with counts', async () => {
    renderAuthed(exps());
    expect(await screen.findByRole('heading', { level: 1, name: 'Experiment' })).toBeInTheDocument();
    await screen.findByText('Order button wording');
    expect(screen.getByRole('button', { name: /All\s*4/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /Running\s*2/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Draft\s*1/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Ended\s*1/ })).toBeInTheDocument();
    const row = screen.getByRole('link', { name: 'Order button wording' }).closest('li')!;
    expect(row).toHaveTextContent('place-order-button');
    expect(row).toHaveTextContent('60% of layer checkout-page');
    expect(row).toHaveTextContent('342 sessions');
  });

  it('filters by status', async () => {
    const user = userEvent.setup();
    renderAuthed(exps());
    await screen.findByText('Order button wording');
    await user.click(screen.getByRole('button', { name: /Draft/ }));
    expect(window.location.hash).toContain('status=draft');
  });

  it('shows only the draft when asked', async () => {
    renderAuthed(exps('status=draft'));
    await screen.findByText('Search box');
    expect(screen.queryByText('Order button wording')).not.toBeInTheDocument();
  });

  it('creates an experiment as a draft on a flag of the app, with a layer and a goal, and opens it', async () => {
    const user = userEvent.setup();
    renderAuthed(newItem('experiment', ''));
    const form = await screen.findByRole('form', { name: 'New experiment' });
    await user.selectOptions(within(form).getByLabelText('Micro app'), 'checkout');
    await waitFor(() => expect(within(form).getByLabelText('Flag to test')).toHaveValue('free-shipping-banner'));
    await user.type(within(form).getByLabelText('Name'), 'Shipping again');
    await user.selectOptions(within(form).getByLabelText('Goal'), 'js.error');
    expect(within(form).getByLabelText('Better when')).toHaveValue('down'); // an error goal is better when there are fewer
    await user.selectOptions(within(form).getByLabelText('Layer'), 'checkout-page');
    await user.click(within(form).getByRole('button', { name: 'Save as draft' }));
    await waitFor(() => expect(window.location.hash).toBe('#/experiments/shipping-again'));
  });

  it('is read-only for someone who is not an admin', async () => {
    renderAuthed(exps(), viewerTok());
    await screen.findByText('Order button wording');
    expect(screen.queryByRole('link', { name: 'New experiment' })).not.toBeInTheDocument();
  });
});

describe('one experiment', () => {
  it('names the winner, with the sessions, goals, modeled improvement and probabilities of each variant', async () => {
    renderAuthed(detail('order-button-test'));
    expect(await screen.findByRole('heading', { level: 1, name: /Order button wording/ })).toHaveTextContent('Running');
    const result = screen.getByRole('status', { name: 'Result' });
    expect(result).toHaveTextContent('green is the winner');
    expect(result).toHaveTextContent('98.9% probability to be the best');
    const table = screen.getByRole('table');
    const rows = within(table).getAllByRole('row').slice(1);
    expect(within(rows[0]!).getByText('Baseline')).toBeInTheDocument();
    expect(rows[0]).toHaveTextContent('173');
    expect(within(rows[1]!).getByText('Winner')).toBeInTheDocument();
    expect(rows[1]).toHaveTextContent('+39.5%');
    expect(rows[1]).toHaveTextContent('98.9%');
    expect(rows[1]).toHaveTextContent('42%'); // 71 of 169
    expect(screen.getByRole('img', { name: /Goal rate of each variant/ }).querySelectorAll('.pf-series')).toHaveLength(2);
  });

  it('says it is too early when a variant has too few sessions, and never names a winner', async () => {
    renderAuthed(detail('free-shipping-test'));
    expect(await screen.findByRole('status', { name: 'Result' })).toHaveTextContent('Too early to call');
    expect(screen.queryByText('Winner')).not.toBeInTheDocument();
  });

  it('shows a draft as not started, and starts it', async () => {
    const user = userEvent.setup();
    renderAuthed(detail('search-box-test'));
    expect(await screen.findByRole('status', { name: 'Result' })).toHaveTextContent('Not started');
    await user.click(screen.getByRole('button', { name: 'Start experiment' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/flag search-box is off/); // the flag must be on first
  });

  it('has an Edit link to the experiment\'s own edit page, for a draft and for a started one, and no inline form', async () => {
    renderAuthed(detail('search-box-test'));
    expect(await screen.findByRole('link', { name: 'Edit' })).toHaveAttribute('href', '#/experiments/edit?id=search-box-test');
    expect(screen.queryByRole('form', { name: /Edit experiment/ })).not.toBeInTheDocument();
    cleanup();
    renderAuthed(detail('order-button-test'));
    expect(await screen.findByRole('link', { name: 'Edit' })).toHaveAttribute('href', '#/experiments/edit?id=order-button-test');
    expect(screen.queryByRole('button', { name: 'Rename' })).not.toBeInTheDocument(); // Edit does both
  });

  it('shows the note when the person comes back from the edit page', async () => {
    renderAuthed(detail('search-box-test', 'edited=Search box'));
    expect(await screen.findByText('Saved Search box.')).toBeInTheDocument();
  });

  it('edits a draft on its own page with the whole form, the id fixed, and goes back to the experiment with a note', async () => {
    const user = userEvent.setup();
    renderAuthed(expEdit('search-box-test'));
    expect(await screen.findByRole('heading', { level: 1, name: 'Edit Experiment' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /^← / })).toHaveAttribute('href', '#/experiments/search-box-test');
    const form = await screen.findByRole('form', { name: 'Edit experiment' });
    expect(within(form).getByLabelText('Id')).toBeDisabled();
    expect(within(form).getByLabelText('Traffic')).toBeInTheDocument(); // a draft can change its traffic and layer too
    const name = within(form).getByLabelText('Name');
    await user.clear(name);
    await user.type(name, 'Search box wording');
    await user.click(within(form).getByRole('button', { name: 'Save as draft' }));
    await waitFor(() => expect(window.location.hash).toBe('#/experiments/search-box-test?edited=Search%20box%20wording'));
  });

  it('lets a started experiment change only its name and hypothesis, and says why', async () => {
    const user = userEvent.setup();
    renderAuthed(expEdit('order-button-test'));
    const form = await screen.findByRole('form', { name: 'Edit experiment' });
    expect(form).toHaveTextContent(/only its name and hypothesis can change/);
    expect(within(form).queryByLabelText('Traffic')).not.toBeInTheDocument();
    expect(within(form).queryByLabelText('Flag to test')).not.toBeInTheDocument();
    expect(within(form).getByRole('button', { name: 'Save changes' })).toBeDisabled(); // nothing changed yet
    const name = within(form).getByLabelText('Name');
    await user.clear(name);
    expect(await within(form).findByRole('alert')).toHaveTextContent('Give the experiment a name.');
    await user.type(name, 'Order button words');
    await user.click(within(form).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(window.location.hash).toBe('#/experiments/order-button-test?edited=Order%20button%20words'));
  });

  it('cancelling the experiment edit goes back to the experiment; no such experiment and non-admins are said so', async () => {
    const user = userEvent.setup();
    renderAuthed(expEdit('order-button-test'));
    await user.click(await screen.findByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(window.location.hash).toBe('#/experiments/order-button-test'));
    cleanup();
    renderAuthed(expEdit('nope'));
    expect(await screen.findByText(/There is no such experiment/)).toBeInTheDocument();
    cleanup();
    renderAuthed(expEdit('order-button-test'), viewerTok());
    expect(await screen.findByText(/Only admins can create or change experiments/)).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'Edit experiment' })).not.toBeInTheDocument();
  });

  it('ends a running experiment after asking, and the buttons go', async () => {
    const user = userEvent.setup();
    renderAuthed(detail('free-shipping-test'));
    await user.click(await screen.findByRole('button', { name: 'End experiment' }));
    const dialog = screen.getByRole('alertdialog', { name: 'End the experiment?' });
    expect(dialog).toHaveTextContent(/keeps serving as it is set/);
    await user.click(within(dialog).getByRole('button', { name: 'End experiment' }));
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Ended'));
    expect(screen.queryByRole('button', { name: 'End experiment' })).not.toBeInTheDocument();
  });

  it('has no buttons for someone who is not an admin, and says when an experiment does not exist', async () => {
    renderAuthed(detail('order-button-test'), viewerTok());
    await screen.findByRole('heading', { level: 1, name: /Order button wording/ });
    expect(screen.queryByRole('button', { name: /End experiment|Rename/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Edit' })).not.toBeInTheDocument();
    renderAuthed(detail('nope'));
    expect(await screen.findByText('There is no such experiment.')).toBeInTheDocument();
  });
});

describe('the Layers page', () => {
  it('shows each layer of an app with how much of it running experiments use, and the experiments in it', async () => {
    renderAuthed(layers());
    expect(await screen.findByRole('heading', { level: 1, name: 'Layers' })).toBeInTheDocument();
    const card = await screen.findByRole('article', { name: 'Checkout page' });
    expect(card).toHaveTextContent('90% used · 10% free');
    expect(within(card).getByRole('img')).toHaveAccessibleName(/90% of the layer is used/);
    expect(within(card).getAllByRole('listitem')).toHaveLength(2);
    expect(within(card).getByRole('link', { name: 'Order button wording' })).toBeInTheDocument();
    expect(card).toHaveTextContent('60% of the layer');
  });

  it('creates a layer, and refuses to delete one with a live experiment in it', async () => {
    const user = userEvent.setup();
    const list = renderAuthed(layers());
    expect(await screen.findByRole('link', { name: 'New layer' })).toHaveAttribute('href', '#/layers/new');
    expect(screen.queryByRole('form', { name: 'New layer' })).not.toBeInTheDocument();
    list.unmount();
    renderAuthed(newItem('layer'));
    const form = await screen.findByRole('form', { name: 'New layer' });
    await user.type(within(form).getByLabelText('Name'), 'Basket page');
    expect(within(form).getByLabelText('Id')).toHaveValue('basket-page');
    await user.click(within(form).getByRole('button', { name: 'Create layer' }));
    await waitFor(() => expect(window.location.hash).toBe('#/layers?saved=Basket%20page'));
    cleanup();
    renderAuthed(layers('app=checkout&saved=Basket page'));
    expect(await screen.findByRole('article', { name: 'Basket page' })).toBeInTheDocument();
    await chooseAction(user, 'Checkout page', 'Delete');
    await user.click(await screen.findByRole('button', { name: 'Delete it' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/is in this layer/);
    await chooseAction(user, 'Basket page', 'Delete');
    await user.click(await screen.findByRole('button', { name: 'Delete it' }));
    await waitFor(() => expect(screen.queryByRole('article', { name: 'Basket page' })).not.toBeInTheDocument());
  });

  it('opens the edit page from the ⋯ menu, with Edit and Delete in it and Delete last', async () => {
    const user = userEvent.setup();
    renderAuthed(layers());
    await screen.findByRole('article', { name: 'Checkout page' });
    await user.click(screen.getByRole('button', { name: 'Actions for Checkout page' }));
    expect(within(screen.getByRole('menu')).getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['Edit', 'Delete']);
    await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
    await waitFor(() => expect(window.location.hash).toBe('#/layers/edit?app=checkout&id=checkout-page'));
    expect(screen.queryByRole('form', { name: 'Edit layer' })).not.toBeInTheDocument(); // the list holds no form
  });

  it('edits a layer on a page of its own: name and description, the id fixed, back to the list with a note', async () => {
    const user = userEvent.setup();
    renderAuthed(layerEdit());
    expect(await screen.findByRole('heading', { level: 1, name: 'Edit Layer' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '← Layers' })).toHaveAttribute('href', '#/layers?app=checkout');
    const form = await screen.findByRole('form', { name: 'Edit layer' });
    expect(within(form).getByLabelText('Name')).toHaveValue('Checkout page');
    expect(within(form).getByText(/cannot change: experiments refer to the layer by it/)).toBeInTheDocument();
    expect(within(form).queryByRole('textbox', { name: 'Id' })).not.toBeInTheDocument();
    expect(within(form).getByRole('button', { name: 'Save changes' })).toBeDisabled(); // nothing changed yet
    await user.clear(within(form).getByLabelText('Name'));
    expect(await within(form).findByRole('alert')).toHaveTextContent('Give the layer a name.');
    expect(within(form).getByRole('button', { name: 'Save changes' })).toBeDisabled();
    await user.type(within(form).getByLabelText('Name'), 'Checkout and basket');
    await user.clear(within(form).getByLabelText('Description'));
    await user.type(within(form).getByLabelText('Description'), 'Everything on the way to paying');
    await user.click(within(form).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(window.location.hash).toBe('#/layers?app=checkout&edited=Checkout%20and%20basket'));
    cleanup();
    renderAuthed(layers('app=checkout&edited=Checkout and basket'));
    expect(await screen.findByText('Saved Checkout and basket.')).toBeInTheDocument();
    const card = await screen.findByRole('article', { name: 'Checkout and basket' });
    expect(card).toHaveTextContent('checkout-page');
    expect(card).toHaveTextContent('Everything on the way to paying');
    expect(card).toHaveTextContent('90% used · 10% free'); // its experiments and traffic are untouched
    expect(within(card).getAllByRole('listitem')).toHaveLength(2);
  });

  it('cancelling the edit goes back to the layers and changes nothing', async () => {
    const user = userEvent.setup();
    renderAuthed(layerEdit());
    const form = await screen.findByRole('form', { name: 'Edit layer' });
    await user.type(within(form).getByLabelText('Name'), ' (draft)');
    await user.click(within(form).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(window.location.hash).toBe('#/layers?app=checkout'));
    cleanup();
    renderAuthed(layers());
    expect(await screen.findByRole('article', { name: 'Checkout page' })).toBeInTheDocument();
  });

  it('says where a layer\'s percentages are set: on its experiments, which are listed with their share', async () => {
    renderAuthed(layerEdit());
    const panel = await screen.findByRole('region', { name: 'Traffic in this layer' });
    expect(panel).toHaveTextContent('A layer has no percentage of its own');
    expect(panel).toHaveTextContent('each experiment in it takes a share');
    expect(panel).toHaveTextContent('90% used · 10% free');
    expect(within(panel).getByRole('link', { name: 'Order button wording' })).toHaveAttribute('href', '#/experiments/order-button-test');
    expect(panel).toHaveTextContent('60% of the layer');
  });

  it('the layers list says too that a layer has no percentage of its own', async () => {
    renderAuthed(layers());
    expect(await screen.findByText(/A layer has no percentage of its own: each experiment takes a share of it, set on the experiment/)).toBeInTheDocument();
  });

  it('the edit page says when there is no such layer, and is locked for someone who is not an admin', async () => {
    renderAuthed(layerEdit('app=checkout&id=nope'));
    expect(await screen.findByText(/There is no layer “nope” in checkout/)).toBeInTheDocument();
    cleanup();
    renderAuthed(layerEdit(), viewerTok());
    expect(await screen.findByText(/Only admins can create or change layers/)).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'Edit layer' })).not.toBeInTheDocument();
  });

  it('is read-only for someone who is not an admin', async () => {
    renderAuthed(layers(), viewerTok());
    await screen.findByRole('article', { name: 'Checkout page' });
    expect(screen.queryByRole('link', { name: 'New layer' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Actions for/ })).not.toBeInTheDocument();
  });
});
