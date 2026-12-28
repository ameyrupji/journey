import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { ConfigGrid } from '../src/components/ConfigGrid';
import { JsonTreeEditor } from '../src/components/JsonTree';
import { addTo, codeSample, countOf, diffDocs, docProblem, getAt, parseDoc, provenance, removeAt, renameKey, setAt, type Json } from '../src/lib/appconfig';
import { menuPath, parseHash } from '../src/lib/route';
import { createMockFetch, resetMockCatalog } from '../src/mock/handler';
import { MOCK_BASE } from '../src/mock/fixtures';
import { channelProblem, channelParam, withChannel } from '../src/components/ChannelBar';
import { AppConfigPage, AppConfigViewPage } from '../src/pages/AppConfigPage';
import { AuthProvider } from '../src/auth';
import { NewItemPage } from '../src/pages/NewItemPage';
import { admin as adminToken, chooseAction, renderAuthed, tokenWith } from './helpers';

beforeEach(() => {
  resetMockCatalog();
  window.location.hash = '';
});

const viewerTok = () => tokenWith({ sub: 'v', journey_apps: ['checkout'] });
const newVersion = (q = 'app=catalog&base=3') => <NewItemPage kind="appconfig" params={new URLSearchParams(q)} />;
const page = (q = 'app=catalog') => <AppConfigPage params={new URLSearchParams(q)} />;
const view = (q = 'app=catalog') => <AppConfigViewPage params={new URLSearchParams(q)} />;

describe('helpers', () => {
  it('route to the page under App Management', () => {
    expect(parseHash('#/app-config?app=catalog')).toMatchObject({ name: 'appconfig' });
    expect(menuPath(parseHash('#/app-config'))).toBe('/app-config');
    expect(parseHash('#/app-config/view?app=checkout&env=production&service=payments-api')).toMatchObject({ name: 'appconfigView' }); // one configuration of the micro app
    expect(menuPath(parseHash('#/app-config/view?app=checkout'))).toBe('/app-config'); // it opens under App configuration
  });
  it('check a document: JSON, an object, key names, secret-looking keys', () => {
    expect(parseDoc('{"a":1}')).toEqual({ ok: true, doc: { a: 1 } });
    expect(parseDoc('{bad')).toMatchObject({ ok: false });
    expect(parseDoc('[1]')).toMatchObject({ ok: false });
    expect(docProblem({ 'bad key': 1 })).toMatch(/key/);
    expect(docProblem({ db: { password: 'x' } })).toMatch(/secret/);
    expect(docProblem({ a: { b: [1, 2] } })).toBe('');
  });
  it('diff two documents element by element', () => {
    const c = diffDocs({ a: 1, b: { c: 2 }, d: 3 }, { a: 2, b: { c: 2, e: 4 }, f: [1] });
    const by = Object.fromEntries(c.map((x) => [x.path, x.op]));
    expect(by).toMatchObject({ a: 'changed', 'b.e': 'added', d: 'removed', f: 'added', 'f[0]': 'added' });
    expect(countOf(c)).toEqual({ added: 3, changed: 1, removed: 1 });
    expect(diffDocs({ a: 1 }, { a: 1 })).toEqual([]);
  });
  it('say where each element came from: introduced in, last updated in, and by whom', () => {
    const v = (version: number, by: string, a: Json, b: Json) => ({ version, createdBy: by, createdAt: version * 1000, changes: diffDocs(a, b) });
    const d1 = { x: 1 };
    const d2 = { x: 1, y: { z: 1 } };
    const d3 = { x: 2, y: { z: 1 } };
    const p = provenance([v(1, 'ada', {}, d1), v(2, 'bo', d1, d2), v(3, 'cy', d2, d3)], 3);
    expect(p.x).toMatchObject({ introducedIn: 1, introducedBy: 'ada', updatedIn: 3, updatedBy: 'cy', updates: 1 });
    expect(p.y).toMatchObject({ introducedIn: 2, introducedBy: 'bo', updatedIn: 2 });
    expect(p['y.z']).toMatchObject({ introducedIn: 2, updatedIn: 2 });
    expect(provenance([v(1, 'ada', {}, d1), v(2, 'bo', d1, d2), v(3, 'cy', d2, d3)], 2).x).toMatchObject({ updatedIn: 1 });
  });
  it('edit a document without changing the original', () => {
    const d: Json = { a: { b: 1 }, l: [1, 2] };
    expect(getAt(d, ['a', 'b'])).toBe(1);
    expect(setAt(d, ['a', 'b'], 5)).toEqual({ a: { b: 5 }, l: [1, 2] });
    expect(removeAt(d, ['l', 0])).toEqual({ a: { b: 1 }, l: [2] });
    expect(renameKey(d, ['a'], 'z')).toEqual({ z: { b: 1 }, l: [1, 2] });
    expect(addTo(d, ['l'], undefined, 3)).toEqual({ a: { b: 1 }, l: [1, 2, 3] });
    expect(addTo(d, ['a'], 'c', true)).toEqual({ a: { b: 1, c: true }, l: [1, 2] });
    expect(d).toEqual({ a: { b: 1 }, l: [1, 2] });
  });
  it('write how an app reads an element', () => {
    expect(codeSample('cart.maxItems', 10)).toBe("journey.config('cart.maxItems', 10)");
  });
});

describe('ConfigGrid and JsonTreeEditor', () => {
  const prov = { a: { introducedIn: 1, introducedAt: 1000, introducedBy: 'ada', updatedIn: 3, updatedAt: 3000, updatedBy: 'bo', updates: 1 } };
  it('shows who introduced and last changed an element, in their own columns, only with audit on', () => {
    const { rerender } = render(<ConfigGrid doc={{ a: 1 }} prov={prov} audit />);
    expect(screen.getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Key', 'Kind', 'Value', 'Introduced', 'Last changed']);
    const row = screen.getByRole('row', { name: /^a / });
    const cells = within(row).getAllByRole('cell'); // the key is the row header, then kind, value, introduced, last changed
    expect(cells[1]).toHaveTextContent('1');
    expect(cells[2]).toHaveTextContent('v1');
    expect(cells[2]).toHaveTextContent('ada');
    expect(cells[3]).toHaveTextContent('v3');
    expect(cells[3]).toHaveTextContent('bo');
    rerender(<ConfigGrid doc={{ a: 1 }} prov={prov} audit={false} />);
    expect(screen.getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Key', 'Kind', 'Value']);
    expect(screen.queryByText(/ada/)).toBeNull();
  });
  const doc = { cart: { maxItems: 10, limits: { soft: 5, hard: 9 } }, tags: ['a', 'b'], name: 'shop' };
  const names = () => screen.getAllByRole('row').slice(1).map((r) => r.querySelector('.jt-key')!.textContent);
  it('opens the first level, folds the deeper groups, and a group opens and closes on its toggle', async () => {
    const u = userEvent.setup();
    render(<ConfigGrid doc={doc} audit={false} />);
    expect(names()).toEqual(['cart', 'maxItems', 'limits', 'tags', '[0]', '[1]', 'name']); // cart and tags are open, limits is folded
    expect(screen.getByRole('button', { name: 'Collapse cart' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'Expand cart.limits' })).toHaveAttribute('aria-expanded', 'false');
    await u.click(screen.getByRole('button', { name: 'Expand cart.limits' }));
    expect(names()).toEqual(['cart', 'maxItems', 'limits', 'soft', 'hard', 'tags', '[0]', '[1]', 'name']);
    await u.click(screen.getByRole('button', { name: 'Collapse cart' })); // closing a group hides what is under it, whatever is open there
    expect(names()).toEqual(['cart', 'tags', '[0]', '[1]', 'name']);
  });
  it('has Expand all and Collapse all, and each is off when it would change nothing', async () => {
    const u = userEvent.setup();
    render(<ConfigGrid doc={doc} audit={false} />);
    expect(screen.getByText('3 groups and lists')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Expand all' })).toBeEnabled();
    await u.click(screen.getByRole('button', { name: 'Expand all' }));
    expect(names()).toEqual(['cart', 'maxItems', 'limits', 'soft', 'hard', 'tags', '[0]', '[1]', 'name']);
    expect(screen.getByRole('button', { name: 'Expand all' })).toBeDisabled();
    await u.click(screen.getByRole('button', { name: 'Collapse all' }));
    expect(names()).toEqual(['cart', 'tags', 'name']);
    expect(screen.getByRole('button', { name: 'Collapse all' })).toBeDisabled();
  });
  it('shows a group as its size and a value as it is typed: text in quotes, numbers and yes or no plain', () => {
    render(<ConfigGrid doc={{ g: { n: 1, on: true, s: 'x', z: null } }} audit={false} />);
    expect(within(screen.getByRole('row', { name: /^g Group/ })).getByText('4 keys')).toBeInTheDocument();
    expect(screen.getByText('"x"')).toBeInTheDocument();
    expect(screen.getByText('true')).toBeInTheDocument();
    expect(screen.getByText('null')).toBeInTheDocument();
  });
  it('says so when the configuration is empty, and has no toolbar for a document with no groups', () => {
    const { rerender } = render(<ConfigGrid doc={{}} audit={false} />);
    expect(screen.getByText(/The configuration is empty/)).toBeInTheDocument();
    rerender(<ConfigGrid doc={{ a: 1 }} audit={false} />);
    expect(screen.queryByRole('button', { name: 'Expand all' })).toBeNull();
  });
  it('edits a value, adds a key and refuses a secret-looking key', async () => {
    let doc: Record<string, Json> = { a: 1 };
    const { rerender } = render(<JsonTreeEditor doc={doc} onChange={(d) => { doc = d; }} />);
    const u = userEvent.setup();
    const val = screen.getByLabelText('Value of a');
    fireEvent.change(val, { target: { value: '7' } });
    expect(doc).toEqual({ a: 7 });
    rerender(<JsonTreeEditor doc={doc} onChange={(d) => { doc = d; }} />);
    await u.type(screen.getByLabelText('New key'), 'db-password');
    expect(screen.getByRole('alert')).toHaveTextContent(/secret/);
    expect(screen.getByRole('button', { name: 'Add key' })).toBeDisabled();
    await u.clear(screen.getByLabelText('New key'));
    await u.type(screen.getByLabelText('New key'), 'ok');
    await u.click(screen.getByRole('button', { name: 'Add key' }));
    expect(doc).toEqual({ a: 7, ok: '' });
  });
});

describe('Application Configuration Management', () => {
  it('shows an admin the active version as a grid with who introduced and last changed each element, and flips to plain JSON', async () => {
    renderAuthed(page());
    expect(await screen.findByRole('heading', { level: 1, name: 'Application Configuration Management' })).toBeInTheDocument();
    expect(await screen.findByLabelText('Version')).toHaveValue('3');
    const tree = await screen.findByLabelText('Configuration with who changed what and when');
    const recs = tree.querySelector('[data-path="recommendations"]')!;
    expect(within(tree as HTMLElement).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Key', 'Kind', 'Value', 'Introduced', 'Last changed']);
    expect(recs).toHaveTextContent('v2'); // introduced in version 2
    expect(recs).toHaveTextContent('bo');
    expect(screen.getByRole('button', { name: 'JSON' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('shows the plain JSON, with no audit information, when asked', async () => {
    renderAuthed(page('app=catalog&view=json'));
    await waitFor(() => expect(screen.getByLabelText('Configuration JSON')).toHaveTextContent('"maxItems": 10'));
    expect(screen.queryByRole('table', { name: /Configuration/ })).toBeNull(); // no grid, so no audit columns
  });

  it('shows another version, a draft, and makes it active after asking', async () => {
    renderAuthed(page('app=catalog&v=4'));
    expect(await screen.findByLabelText('Version')).toHaveValue('4');
    expect(screen.getAllByText('Draft').length).toBeGreaterThan(0);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Make this version active' }));
    await user.click(screen.getByRole('button', { name: 'Make active' }));
    expect(await screen.findByText(/Version 4 is now the active version/)).toBeInTheDocument();
  });

  it('saves an edit as a new draft version with a note, and shows what it changes', async () => {
    const list = renderAuthed(page());
    const user = userEvent.setup();
    expect(await screen.findByRole('link', { name: 'New version' })).toHaveAttribute('href', '#/app-config/new?app=catalog&env=production&base=3'); // its own page
    expect(screen.queryByRole('region', { name: 'New version' })).toBeNull();
    list.unmount();
    renderAuthed(newVersion());
    const max = await screen.findByLabelText('Value of cart.maxItems');
    await user.clear(max);
    await user.type(max, '12');
    expect(screen.getByRole('status', { name: '' })).toBeDefined();
    expect(await screen.findByText(/1 added|0 added · 1 changed/)).toBeInTheDocument();
    await user.type(screen.getByLabelText('Version note'), 'Twelve');
    await user.click(screen.getByRole('button', { name: 'Save as new version' }));
    await waitFor(() => expect(window.location.hash).toBe('#/app-config/view?app=catalog&env=production&v=5&saved=5&active=0'));
    cleanup();
    renderAuthed(page('app=catalog&v=5&saved=5&active=0'));
    expect(await screen.findByText(/Saved as version 5/)).toBeInTheDocument();
  });

  it('will not save an unchanged document or invalid JSON', async () => {
    renderAuthed(newVersion());
    const user = userEvent.setup();
    expect(await screen.findByRole('button', { name: 'Save as new version' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'JSON editor' }));
    const ta = screen.getByLabelText('Configuration JSON');
    await user.clear(ta);
    await user.type(ta, 'nope');
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save and make active' })).toBeDisabled();
  });

  it('lists every version with status, who and what, and an audit log', async () => {
    renderAuthed(page('app=catalog&tab=versions'));
    const t = await screen.findByRole('table');
    expect(within(t).getAllByRole('row')).toHaveLength(5);
    expect(t).toHaveTextContent('Bigger carts, and recommendations');
    expect(t).toHaveTextContent('never');
    const user = userEvent.setup();
    await chooseAction(user, 'version 2', 'Changes');
    expect(await screen.findByRole('region', { name: 'What version 2 changed' })).toHaveTextContent('recommendations.count');
  });

  it('shows the audit log of versions and activations', async () => {
    renderAuthed(page('app=catalog&tab=audit'));
    expect(await screen.findByText(/made version 3 the active version/)).toBeInTheDocument();
    expect(screen.getByText(/saved version 4/)).toBeInTheDocument();
  });

  it('shows someone who is not an admin only the active version, without audit information or tabs', async () => {
    renderAuthed(page(), viewerTok());
    expect(await screen.findByText(/Active version 3/)).toBeInTheDocument();
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryByText(/introduced by/)).toBeNull();
    expect(screen.queryByRole('link', { name: 'New version' })).toBeNull();
    expect(screen.getByText(/Only admins can change/)).toBeInTheDocument();
  });
});

describe('a micro app with several backends: a configuration for each', () => {
  const rowOf = (name: string) => within(screen.getByRole('table', { name: 'Configurations' })).getByText(name, { selector: 'a' }).closest('tr')!;

  it('shows an admin the configurations of the micro app as a grid, the browser first, with the active and the newest version and who saved it', async () => {
    renderAuthed(page('app=checkout'));
    const table = await screen.findByRole('table', { name: 'Configurations' });
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Configuration', 'Active version', 'Newest version', 'Last saved', 'Open']);
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.map((r) => within(r).getAllByRole('link')[0]!.textContent)).toEqual(['Browser', 'checkout-api', 'payments-api']);
    expect(rowOf('Browser')).toHaveTextContent('what browsers get');
    expect(rowOf('payments-api')).toHaveTextContent('backend');
    expect(rowOf('payments-api')).toHaveTextContent('v1'); // active
    expect(rowOf('payments-api')).toHaveTextContent('v2'); // newest
    expect(rowOf('payments-api')).toHaveTextContent('Draft waiting'); // saved, not made active
    expect(rowOf('payments-api')).toHaveTextContent(/by bo/);
    expect(rowOf('checkout-api')).not.toHaveTextContent('Draft waiting');
    expect(screen.getByRole('heading', { name: 'Configurations of checkout in production' })).toBeInTheDocument();
    expect(screen.queryByRole('tablist')).toBeNull(); // the versions and the audit log are on the page of one configuration
    expect(screen.queryByLabelText('Version')).toBeNull();
    expect(screen.getByText('Showing 3 of 3 configurations.')).toBeInTheDocument();
    expect(screen.queryByRole('searchbox')).toBeNull(); // a search box only once the list is long
  });

  it('opens a configuration on a page of its own from its row: the browser document with no service, a backend with its name', async () => {
    renderAuthed(page('app=checkout'));
    await screen.findByRole('table', { name: 'Configurations' });
    expect(within(rowOf('Browser')).getByRole('link', { name: 'Open the configuration of Browser' })).toHaveAttribute('href', '#/app-config/view?app=checkout&env=production');
    expect(within(rowOf('payments-api')).getByRole('link', { name: 'Open the configuration of payments-api' })).toHaveAttribute('href', '#/app-config/view?app=checkout&service=payments-api&env=production');
    expect(within(rowOf('payments-api')).getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual(['#/app-config/view?app=checkout&service=payments-api&env=production', '#/app-config/view?app=checkout&service=payments-api&env=production']);
  });

  it('goes straight to the one document for a micro app with no backends, and for anyone who is not an admin', async () => {
    renderAuthed(page('app=catalog'));
    expect(await screen.findByLabelText('Version')).toBeInTheDocument();
    expect(screen.queryByRole('table', { name: 'Configurations' })).toBeNull();
    cleanup();
    renderAuthed(page('app=checkout'), viewerTok()); // a normal user is not told what backends there are
    expect(await screen.findByText(/Active version 1/)).toBeInTheDocument();
    expect(screen.queryByRole('table', { name: 'Configurations' })).toBeNull();
    expect(screen.queryByText(/payments-api/)).toBeNull();
  });

  it('shows one backend on its own page: its document, its own versions, a way back to the list, and that it never reaches a browser', async () => {
    renderAuthed(view('app=checkout&service=payments-api'));
    expect(await screen.findByText(/configuration of the backend payments-api: it is never sent to a browser/)).toBeInTheDocument();
    expect(screen.queryByText(/sent to every browser that opens the app/)).toBeNull();
    expect(await screen.findByRole('link', { name: '← Application Configuration Management' })).toHaveAttribute('href', '#/app-config?app=checkout&env=production');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Backend payments-api of checkout'); // the title says which one it is
    const version = await screen.findByLabelText('Version');
    expect(within(version).getAllByRole('option').map((o) => o.textContent)).toEqual(['v2 · Draft', 'v1 · Active']); // its own two versions
    const grid = await screen.findByRole('table', { name: /Configuration with who changed what/ });
    expect(within(grid).getByText('timeoutMs')).toBeInTheDocument();
    expect(within(grid).queryByText('retryLimit')).toBeNull(); // not the browser document's
    expect(screen.getByRole('tablist', { name: 'Configuration views' })).toBeInTheDocument(); // Configuration, Versions and Audit log live here
  });

  it('shows the browser document on its own page too, with the way back, and keeps its own versions apart from every backend', async () => {
    renderAuthed(view('app=checkout'));
    expect(await screen.findByText(/sent to every browser that opens the app/)).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: '← Application Configuration Management' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Browser configuration of checkout');
    expect(await screen.findByLabelText('Version')).toHaveValue('1');
    expect(within(screen.getByLabelText('Version')).getAllByRole('option')).toHaveLength(1);
  });

  it('keeps tabs and versions in the address of that configuration, not of the list', async () => {
    const user = userEvent.setup();
    renderAuthed(view('app=checkout&service=payments-api'));
    await user.click(await screen.findByRole('tab', { name: /Versions/ }));
    expect(window.location.hash).toBe('#/app-config/view?app=checkout&service=payments-api&tab=versions');
  });

  it('makes a new version for the backend on its own page, then returns to that backend, and it is a version of that backend', async () => {
    const user = userEvent.setup();
    const detail = renderAuthed(view('app=checkout&service=payments-api'));
    expect(await screen.findByRole('link', { name: 'New version' })).toHaveAttribute('href', '#/app-config/new?app=checkout&env=production&service=payments-api&base=1');
    detail.unmount();
    renderAuthed(newVersion('app=checkout&service=payments-api&base=1'));
    expect(await screen.findByText(/for the backend/)).toHaveTextContent('payments-api');
    expect(screen.getByRole('link', { name: '← App Configuration' })).toHaveAttribute('href', '#/app-config/view?app=checkout&env=production&service=payments-api');
    expect(await screen.findByText(/New version of payments-api, from version 1/)).toBeInTheDocument();
    const t = await screen.findByLabelText('Value of provider.retries');
    await user.clear(t);
    await user.type(t, '5');
    await user.click(screen.getByRole('button', { name: 'Save as new version' }));
    await waitFor(() => expect(window.location.hash).toBe('#/app-config/view?app=checkout&env=production&service=payments-api&v=3&saved=3&active=0')); // its third version
    cleanup();
    renderAuthed(view('app=checkout&service=payments-api&v=3&saved=3&active=0'));
    expect(await screen.findByText(/Saved as version 3\. It is a draft: payments-api does not get it until it is made active/)).toBeInTheDocument();
  });

  it('refuses a backend of another micro app, and a normal user the configuration of any backend', async () => {
    renderAuthed(view('app=checkout&service=catalog-api'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Not found.'); // a backend of another micro app does not exist here
    cleanup();
    renderAuthed(view('app=checkout&service=payments-api'), viewerTok());
    expect(await screen.findByRole('alert')).toHaveTextContent('You do not have access to this data.');
  });
});

describe('the list of configurations when there are many backends', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => ({ service: i === 0 ? '' : `svc-${String(i).padStart(2, '0')}-api`, version: i % 3 === 0 ? 0 : 1, latest: i % 3 === 0 ? 0 : 1 + (i % 2), versions: i % 3 === 0 ? 0 : 1, savedAt: i % 3 === 0 ? 0 : Date.now() - i * 60000, savedBy: i % 3 === 0 ? '' : 'ada' }));
  const withTargets = (n: number) => {
    sessionStorage.setItem('journey.ui.token', adminToken());
    const inner = createMockFetch(0);
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/v1/app-config/targets')) return new Response(JSON.stringify({ app: 'checkout', targets: many(n) }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      return inner(input, init);
    }) as typeof fetch;
    return render(<AuthProvider fetchImpl={fetchImpl}><AppConfigPage params={new URLSearchParams('app=checkout')} /></AuthProvider>);
  };
  const names = () => within(screen.getByRole('table', { name: 'Configurations' })).getAllByRole('row').slice(1).map((r) => r.querySelector('th a')!.textContent);

  it('shows 25 at a time with a Show more button, so a long list is never one long page', async () => {
    const user = userEvent.setup();
    withTargets(60);
    await screen.findByRole('table', { name: 'Configurations' });
    expect(names()).toHaveLength(25);
    expect(names()[0]).toBe('Browser');
    expect(screen.getByText(/Showing 25 of 60 configurations/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show more' }));
    expect(names()).toHaveLength(50);
    await user.click(screen.getByRole('button', { name: 'Show more' }));
    expect(names()).toHaveLength(60);
    expect(screen.getByText(/Showing 60 of 60 configurations/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  });

  it('has a search box once the list is long, which narrows it and says when nothing matches', async () => {
    const user = userEvent.setup();
    withTargets(60);
    await screen.findByRole('table', { name: 'Configurations' });
    await user.type(screen.getByRole('searchbox', { name: 'Find a configuration' }), 'svc-4');
    expect(names()).toEqual(['svc-40-api', 'svc-41-api', 'svc-42-api', 'svc-43-api', 'svc-44-api', 'svc-45-api', 'svc-46-api', 'svc-47-api', 'svc-48-api', 'svc-49-api']);
    expect(screen.getByText(/Showing 10 of 10 configurations/)).toBeInTheDocument();
    await user.clear(screen.getByRole('searchbox', { name: 'Find a configuration' }));
    await user.type(screen.getByRole('searchbox', { name: 'Find a configuration' }), 'zzz');
    expect(screen.getByText(/No configuration matches “zzz”/)).toBeInTheDocument();
  });

  it('says when a backend has nothing active or nothing saved yet', async () => {
    withTargets(5); // the browser (index 0) and svc-03 have nothing; the others have a version
    await screen.findByRole('table', { name: 'Configurations' });
    const browser = screen.getByText('Browser', { selector: 'a' }).closest('tr')!;
    expect(browser).toHaveTextContent('None active');
    expect(browser).toHaveTextContent('No configuration yet');
    const other = screen.getByText('svc-01-api', { selector: 'a' }).closest('tr')!;
    expect(other).not.toHaveTextContent('None active');
  });
});

describe('channels: a configuration of its own for the people a rollout rule sends to a channel', () => {
  const getJson = async (path: string) => {
    const r = await createMockFetch(0)(`${MOCK_BASE}${path}`, { headers: { Authorization: `Bearer ${adminToken()}` } });
    return (await r.json()) as Record<string, unknown>;
  };
  it('keeps the channel in the address (stable is left out) and checks a name for a new one', () => {
    expect(channelParam(new URLSearchParams('app=catalog'))).toBe('stable');
    expect(channelParam(new URLSearchParams('app=catalog&channel=green'))).toBe('green');
    expect(channelParam(new URLSearchParams('channel=Bad!'))).toBe('stable');
    expect(withChannel('app=catalog', 'green')).toBe('app=catalog&channel=green');
    expect(withChannel('app=catalog&channel=green', 'stable')).toBe('app=catalog');
    expect(channelProblem('', ['stable'])).toBe('');
    expect(channelProblem('stable', ['stable'])).toMatch(/already/);
    expect(channelProblem('Green!', ['stable'])).toMatch(/lower case word/);
    expect(channelProblem('1green', ['stable'])).toMatch(/lower case word/);
    expect(channelProblem('green', ['stable', 'green'])).toMatch(/already/);
    expect(channelProblem('canary', ['stable', 'green'])).toBe('');
  });

  it('shows stable first and the other channels in the Channel selector', async () => {
    renderAuthed(page('app=catalog'));
    const select = await screen.findByRole('combobox', { name: 'Channel' });
    await waitFor(() => expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['stable', 'green']));
    expect(select).toHaveValue('stable');
  });

  it('shows the versions of the channel picked, not of stable', async () => {
    renderAuthed(page('app=catalog&channel=green&view=json'));
    expect(await screen.findByRole('combobox', { name: 'Channel' })).toHaveValue('green');
    expect(screen.getByText('green channel')).toBeInTheDocument(); // in the page title
    const versions = await screen.findByRole('combobox', { name: 'Version' }); // green has two versions, stable four
    expect(within(versions).getAllByRole('option').map((o) => o.textContent)).toEqual(['v2 · Draft', 'v1 · Active']);
    expect(screen.getByRole('link', { name: 'New version' })).toHaveAttribute('href', expect.stringContaining('channel=green'));
    expect(await screen.findByLabelText('Configuration JSON')).toHaveTextContent('X-Release');
  });

  it('moves to another channel from the selector, with the choice in the address', async () => {
    const user = userEvent.setup();
    renderAuthed(page('app=catalog'));
    const select = await screen.findByRole('combobox', { name: 'Channel' });
    await waitFor(() => expect(within(select).getAllByRole('option')).toHaveLength(2));
    await user.selectOptions(select, 'green');
    expect(window.location.hash).toBe('#/app-config?app=catalog&channel=green');
    await user.selectOptions(select, 'stable');
    expect(window.location.hash).toBe('#/app-config?app=catalog');
  });

  it('says what a channel with no active version of its own means for the people in it', async () => {
    renderAuthed(page('app=shell&channel=canary'));
    expect(await screen.findByText(/has no configuration in the canary channel yet/)).toBeInTheDocument();
    expect(screen.getByText(/People in the channel get the stable configuration until it has an active version/)).toBeInTheDocument();
  });

  it('starts a new channel as a copy of the stable configuration, saved as a draft, and goes to it', async () => {
    const user = userEvent.setup();
    renderAuthed(page('app=catalog'));
    await user.click(await screen.findByRole('button', { name: 'New channel' }));
    const name = screen.getByRole('textbox', { name: 'Channel name' });
    await user.type(name, 'Green!');
    expect(await screen.findByText(/short lower case word/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create from stable' })).toBeDisabled();
    await user.clear(name);
    await user.type(name, 'green');
    expect(await screen.findByText(/There is a channel called green already/)).toBeInTheDocument();
    await user.clear(name);
    await user.type(name, 'canary');
    await user.click(screen.getByRole('button', { name: 'Create from stable' }));
    await waitFor(() => expect(window.location.hash).toBe('#/app-config?app=catalog&created=canary&channel=canary'));
    const made = (await getJson('/v1/app-config?app=catalog&channel=canary')) as { active: unknown; versions: Array<{ status: string; note: string }> };
    expect(made.active).toBeNull(); // a draft: nobody in the channel gets it until it is made active
    expect(made.versions).toHaveLength(1);
    expect(made.versions[0]).toMatchObject({ status: 'draft', note: 'Copied from stable' });
    expect(((await getJson('/v1/app-config/channels?app=catalog')) as { channels: string[] }).channels).toEqual(['stable', 'canary', 'green']);
  });

  it('only admins can start a channel', async () => {
    renderAuthed(page('app=catalog'), viewerTok());
    await screen.findByRole('combobox', { name: 'Channel' });
    expect(screen.queryByRole('button', { name: 'New channel' })).not.toBeInTheDocument();
  });

  it('writes a new version into the channel, and tells how the journey section works', async () => {
    renderAuthed(newVersion('app=catalog&channel=green&base=1'));
    expect(await screen.findByRole('heading', { name: /New version in the green channel, from version 1/ })).toBeInTheDocument();
    expect(screen.getByText(/requestHeaders/)).toBeInTheDocument();
    expect(screen.getByText(/apiBaseUrl/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /App Configuration/ })).toHaveAttribute('href', expect.stringContaining('channel=green'));
  });
});
