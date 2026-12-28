// Real-browser end-to-end: demo app (SDK) -> ingest -> Kinesis -> indexer -> stores -> query API -> Journey UI replay.
import puppeteer from 'puppeteer-core';
import crypto from 'node:crypto';
import fs from 'node:fs';
const CHROME = process.env.CHROME_PATH || ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => fs.existsSync(p));
if (!CHROME) throw new Error('Chrome not found: install Google Chrome or set CHROME_PATH=/path/to/chrome');

const SECRET = 'dev-secret', QUERY = 'http://127.0.0.1:8081', DEMO = process.env.DEMO_URL ?? 'http://127.0.0.1:5180', UI = 'http://127.0.0.1:5173';
const SHOTS = process.env.SHOTS ?? '/tmp';
const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
function jwt(user, apps, admin = false) {
  const h = b64({ alg: 'HS256', typ: 'JWT' }), p = b64({ sub: user, preferred_username: user, exp: Math.floor(Date.now() / 1000) + 3600, journey_apps: apps, journey_admin: admin });
  return `${h}.${p}.${crypto.createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url')}`;
}
let pass = 0, fail = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ' :: ' + extra}`); ok ? pass++ : fail++; };
const api = async (path, token) => { const r = await fetch(QUERY + path, { headers: { Authorization: `Bearer ${token}` } }); return { status: r.status, body: await r.json().catch(() => null) }; };

const USER = 'Jane.Doe', SSN = '123-45-6789', PATIENT = 'Jane Doe';
const userTok = jwt(USER, ['shell', 'catalog', 'checkout']);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
try {
  // 1. record a session in the demo app
  const page = await browser.newPage();
  await page.setViewport({ width: 900, height: 600 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${DEMO}/?token=${userTok}`, { waitUntil: 'networkidle0' });
  await page.waitForSelector('[data-testid="add-p1"]');
  // the "AWS" badge marks a copy published to AWS (DEMO_URL points at the apps-account CloudFront), and only that
  const demoBadge = await page.$eval('#deploy-badge', (e) => (e.hidden ? '' : e.textContent.trim())).catch(() => '');
  check(process.env.DEMO_URL ? 'Maple Market served from AWS shows the AWS badge' : 'Maple Market on the dev server shows no AWS badge', process.env.DEMO_URL ? /^AWS/.test(demoBadge) : demoBadge === '', demoBadge);
  await page.click('[data-testid="add-p1"]');
  await page.click('[data-testid="add-p3"]');
  await wait(300);
  await page.click('#nav-checkout');
  await page.waitForSelector('#ssn'); // the checkout micro app is loaded on first use: wait for it instead of racing it
  await page.type('#ssn', SSN, { delay: 20 });
  await page.click('#promo'); // a button that does nothing: a dead click
  await wait(1100);
  await page.click('#boom');
  for (let i = 0; i < 4; i++) await page.click('#outage'); // four quick clicks on a failing button: a rage click. Each is a forced 503
  await wait(800);
  await page.click('#burst'); // 20 quick orders, some fail randomly
  await page.waitForFunction(() => document.getElementById('status').textContent === 'burst finished', { timeout: 60000 });
  for (let i = 0; i < 6; i++) { // the demo API fails ~12% of orders at random; retry until one converts
    await page.click('#go');
    const done = await page.waitForFunction(() => document.getElementById('status').textContent === 'done' || /failed/.test(document.getElementById('status').textContent), { timeout: 10000 }).then(() => page.$eval('#status', (e) => e.textContent === 'done')).catch(() => false);
    if (done) break;
  }
  await wait(4500); // SDK flush interval is 1.5 s; the demo API exports spans every 0.5 s
  await page.close();
  check('demo page recorded without crashing the SDK', !errors.some((e) => /journey/i.test(e)), errors.join('|'));

  // 2. wait for the indexer, then search by username (any casing)
  let found;
  for (let i = 0; i < 30 && !found; i++) {
    const r = await api(`/v1/sessions?username=${encodeURIComponent(USER.toLowerCase())}`, userTok);
    found = r.body?.sessions?.[0];
    if (!found) await new Promise((r) => setTimeout(r, 1000));
  }
  check('search by username finds the session', !!found);
  if (!found) throw new Error('no session; stopping');
  const sid = found.sessionId;
  let detail;
  for (let i = 0; i < 30; i++) {
    detail = (await api(`/v1/sessions/${sid}`, userTok)).body;
    if (detail?.hasReplay && detail.errorCount >= 1) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  check('session has replay and an error', detail?.hasReplay && detail.errorCount >= 1, JSON.stringify(detail));
  check('detail access to claims, username visible', detail?.detailApps?.includes('checkout') && detail?.username === USER, JSON.stringify(detail));

  // 3. timeline has the events we caused
  const tl = [];
  for (let cursor = ''; tl.length < 5000; ) { // every page: a session is more than 200 events now
    const page = (await api(`/v1/sessions/${sid}/timeline?limit=200${cursor ? `&cursor=${cursor}` : ''}`, userTok)).body;
    tl.push(...(page?.events ?? []));
    if (!page?.nextCursor) break;
    cursor = page.nextCursor;
  }
  const names = tl.map((e) => `${e.type}:${e.name}`);
  console.log('   timeline:', names.join(', '));
  check('timeline has nav', tl.some((e) => e.type === 'nav'));
  check('timeline has click', tl.some((e) => e.type === 'ui'));
  check('timeline has http.request', tl.some((e) => e.name === 'http.request'));
  check('SDK sends request details: safe headers, timing, and JSON bodies for /api calls (never Authorization)', tl.some((e) => e.name === 'http.request' && e.attrs?.requestHeaders && e.attrs?.responseHeaders && e.attrs?.timing) && tl.some((e) => e.name === 'http.request' && typeof e.attrs?.responseBody === 'string') && !JSON.stringify(tl).toLowerCase().includes('"authorization"'), JSON.stringify(tl.find((e) => e.name === 'http.request')?.attrs));
  check('timeline has error', tl.some((e) => e.type === 'error'));
  // backend spans from the demo API, joined to the browser calls through the trace id
  const servers = tl.filter((e) => e.type === 'trace' && e.attrs?.['span.kind'] === 'server');
  const clients = tl.filter((e) => e.name === 'http.request');
  check('backend server spans arrived (checkout and catalog)', servers.some((e) => e.app === 'checkout') && servers.some((e) => e.app === 'catalog'), JSON.stringify(servers.slice(0, 2)));
  check('server spans join browser calls by trace id', servers.some((s) => clients.some((c) => c.traceId && c.traceId === s.traceId)));
  check('a 503 server span is flagged as an error', servers.some((e) => Number(e.attrs?.['http.status_code']) === 503 && e.severity === 'error'));
  // The Spring Boot services name their spans "<METHOD> <path>", keep the real service name, and send child spans too.
  const lcpEv = tl.find((e) => e.name === 'web.lcp' && typeof e.attrs?.element === 'string');
  check('SDK sends the DOM element behind the largest paint as a short selector path (tags, ids and classes, no text)', !!lcpEv && lcpEv.attrs.element.length <= 200 && /^[\w#.\[\]="'\- >:]+$/.test(lcpEv.attrs.element) && !!lcpEv.attrs.elementTag, JSON.stringify(lcpEv?.attrs));
  const start = tl.find((e) => e.name === 'session.start');
  check('SDK session.start carries release, environment and the SDK version, plus network/device context', start?.attrs?.release === '2.4.1' && start?.attrs?.environment === 'local' && /journey-sdk/.test(start?.attrs?.sdk ?? '') && !!start?.attrs?.sdkVersion && !/\?|#/.test(start?.attrs?.referrer ?? ''), JSON.stringify(start?.attrs));
  const checkoutServer = servers.find((e) => e.attrs?.service === 'checkout-api');
  check('Spring request spans carry release, environment, container, host and runtime (OTel resource attributes, allow-listed by ingest)', checkoutServer?.attrs?.['service.version'] === '2.4.1' && checkoutServer?.attrs?.['deployment.environment.name'] === 'local' && checkoutServer?.attrs?.['container.name'] === 'maple-checkout' && !!checkoutServer?.attrs?.['host.name'] && !!checkoutServer?.attrs?.['process.runtime.version'], JSON.stringify(checkoutServer?.attrs));
  check('child spans do not repeat the deployment facts', tl.filter((e) => e.attrs?.['span.kind'] === 'internal').every((e) => e.attrs?.['container.name'] === undefined));
  check('Spring services: spans named METHOD /path, service name kept, child spans present', servers.some((e) => e.name === 'POST /api/checkout' && e.attrs?.service === 'checkout-api') && tl.some((e) => e.attrs?.['span.kind'] === 'internal' && e.name === 'payments.authorize'), JSON.stringify(servers.slice(0, 1)));
  check('frontend metrics and business events captured', tl.some((e) => e.type === 'metric') && tl.some((e) => e.name === 'cart.add') && tl.some((e) => e.name === 'checkout.submit'));
  check('SDK captured console output, page timings, the input trail and browser facts', tl.some((e) => e.name === 'console.error' && /HTTP 503/.test(e.attrs?.message ?? '')) && ['web.ttfb', 'web.fcp', 'web.page_load'].every((n) => tl.some((e) => e.name === n)) && tl.some((e) => e.name === 'input' && e.attrs?.selector === 'input#ssn') && tl.some((e) => e.name === 'session.start' && e.attrs?.browser), names.join(',').slice(0, 300));
  check('clicks carry a selector and position, and browser logs are not mistaken for backend ones', tl.some((e) => e.name === 'click' && e.attrs?.selector && Number.isFinite(e.attrs?.x)) && tl.some((e) => e.name === 'browser.checkout_failed'));
  const urls = JSON.stringify(tl);
  check('query string and ssn scrubbed from events', !urls.includes('ssn=123') && !urls.includes('patient=jane') && !urls.includes(SSN));

  // 4. masking: the stored replay must not contain the typed SSN or patient name
  let list = [];
  for (let i = 0; i < 45 && list.length < 2; i++) { // indexer flushes S3 segments every ~30 s
    list = (await api(`/v1/sessions/${sid}/replay?app=shell`, userTok)).body?.chunks ?? [];
    if (list.length < 2) await new Promise((r) => setTimeout(r, 1000));
  }
  check('replay chunks exist', list.length >= 2, String(list.length));
  let all = '';
  for (const c of list) { const r = await fetch(QUERY + c.url.replace(QUERY, ''), { headers: { Authorization: `Bearer ${userTok}` } }); all += await r.text(); }
  check('replay contains a DOM snapshot', all.includes('"type":2') || all.includes('"type": 2'));
  check('replay does NOT contain the typed SSN', !all.includes(SSN) && !all.includes('123456789'));
  check('replay does NOT contain the patient name', !all.includes(PATIENT));

  // 4b. session integrity: another user cannot add data to (or take over) a session they did not start
  const post = (path, tok, key, body) => fetch(`http://127.0.0.1:8080${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}`, 'X-Journey-Key': key }, body: JSON.stringify(body) });
  const mallory = jwt('Mallory', ['shell', 'catalog', 'checkout']);
  const hijack = await post('/v1/events', mallory, 'key-shell', { sessionId: sid, events: [{ type: 'ui', name: 'hijack.attempt', ts: Date.now() }] });
  const control = await post('/v1/events', userTok, 'key-shell', { sessionId: sid, events: [{ type: 'ui', name: 'owner.control', ts: Date.now() }] });
  check('ingest accepts both posts (ownership is enforced downstream, asynchronously)', hijack.status === 202 && control.status === 202, `${hijack.status} ${control.status}`);
  let after = [];
  for (let i = 0; i < 30 && !after.some((e) => e.name === 'owner.control'); i++) {
    await wait(1000);
    after = [];
    // a session now has more than one page of events (spans are nested), so read every page
    for (let cursor = ''; ;) {
      const page = (await api(`/v1/sessions/${sid}/timeline?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, userTok)).body;
      after.push(...(page?.events ?? []));
      if (!page?.nextCursor) break;
      cursor = page.nextCursor;
    }
  }
  check("the owner's later event is stored", after.some((e) => e.name === 'owner.control'));
  check("another user's event for the same session is dropped", !after.some((e) => e.name === 'hijack.attempt'));
  const owned = (await api(`/v1/sessions/${sid}`, userTok)).body;
  check('the session still belongs to its owner', owned?.username === USER, JSON.stringify(owned));
  const malloryView = await api(`/v1/sessions?username=mallory`, userTok);
  check('nothing was created under the intruder', (malloryView.body?.sessions ?? []).every((s) => s.sessionId !== sid));

  // 5. access control on the same session
  const other = jwt('someone.else', ['billing']);
  const o = (await api(`/v1/sessions/${sid}`, other)).body;
  check('other user sees skeleton but no detail and no username', o?.detailApps?.length === 0 && !o?.username);
  check('other user replay forbidden', (await api(`/v1/sessions/${sid}/replay?app=shell`, other)).status === 403);

  // 6. Journey UI plays the replay in a real browser
  // API catalog set-up: checkout-api is mapped to an app, catalog-api is left unmapped (a hand edit can be removed again)
  const adminTok = jwt('admin', ['*'], true);
  const catalogCall = (tok, method, svc, body) => fetch(`${QUERY}/v1/catalog/services${svc ? `/${svc}/override` : ''}`, { method, headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body });
  await catalogCall(adminTok, 'DELETE', 'catalog-api');
  check('catalog: an admin can map a service', (await catalogCall(adminTok, 'PUT', 'checkout-api', JSON.stringify({ appId: 'APP-2001', appName: 'Checkout', team: 'Payments Platform', contact: '#payments-oncall', category: 'billing' }))).status === 200);
  check('catalog: a normal user can read it but not change it', (await catalogCall(userTok, 'GET', '')).status === 200 && (await catalogCall(userTok, 'PUT', 'catalog-api', '{"team":"x"}')).status === 403 && (await catalogCall(userTok, 'GET', '')).headers.get('content-type')?.includes('json'));
  check('catalog: invalid edits are refused', (await catalogCall(adminTok, 'PUT', 'catalog-api', '{}')).status === 400 && (await catalogCall(adminTok, 'PUT', 'bad%20name', '{"team":"x"}')).status === 400);
  const ui = await browser.newPage();
  const pickRange = async (label) => {
    await ui.evaluate(() => document.querySelector('.tr-trigger[aria-label^="Time range"]').click());
    await ui.waitForSelector('.tr-panel', { timeout: 10000 });
    await ui.evaluate((l) => [...document.querySelectorAll('.tr-quick button')].find((b) => b.textContent === l).click(), label);
  };
  await ui.setViewport({ width: 1400, height: 900 });
  const uiErrors = [];
  ui.on('pageerror', (e) => uiErrors.push(e.message));
  await ui.evaluateOnNewDocument((t) => sessionStorage.setItem('journey.ui.token', t), jwt('admin', ['*'], true));
  await ui.goto(`${UI}/#/sessions/${sid}`, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await ui.waitForFunction(() => [...document.querySelectorAll('iframe')].some((f) => (f.contentDocument?.documentElement?.innerHTML?.length ?? 0) > 200), { timeout: 60000 }).catch(() => {});
  await wait(1500);
  await ui.screenshot({ path: `${SHOTS}/journey-ui-session.png` });
  const frames = await ui.$$eval('iframe', (fs) => fs.map((f) => ({ html: f.contentDocument?.documentElement?.innerHTML?.length ?? 0, text: f.contentDocument?.body?.innerText ?? '' })));
  console.log('   replay iframes:', JSON.stringify(frames).slice(0, 300));
  check('UI renders the replay iframe with content', frames.some((f) => f.html > 200));
  check('replayed DOM is masked (asterisks) and has no typed SSN', frames.some((f) => f.text.includes('***') && !f.text.includes('Fresh from the market')) && !frames.some((f) => f.text.includes(SSN)));
  const body = await ui.$eval('body', (b) => b.innerText);
  const tab = (name) => ui.$$eval('[role=tab]', (els, n) => els.find((e) => e.textContent.trim().startsWith(n))?.click(), name).then(() => wait(400));
  check('UI header shows who, browser, app metadata, outcome and score', /Chrome/.test(body) && /member/.test(body) && /Converted/.test(body) && /Experience score/.test(body), body.slice(0, 300));
  check('UI header shows the path', /catalog → checkout/i.test(body));
  check('UI the player has no browser bar above the replay, and the scrubber has event ticks', !(await ui.$('.frame-bar')) && (await ui.$$('.tickbar .tk')).length > 5);
  const tabNames = await ui.$$eval('[role=tab]', (els) => els.map((e) => e.textContent.trim().replace(/\d+$/, '')));
  check('UI tabs: Breadcrumbs first, no Journey tab, no separate Activity side panel', tabNames[0] === 'Breadcrumbs' && !tabNames.includes('Journey') && (await ui.$$('aside[aria-label="Activity"]')).length === 0, tabNames.join(','));
  const act = await ui.$eval('ul[aria-label="Activity"]', (e) => e.innerText).catch(() => '');
  check('UI events tab (the activity feed) lists visits with timings, and the rage click', /Visited/.test(act) && /First contentful paint|Largest contentful paint/.test(act) && /\d+ Clicks/.test(act), act.slice(0, 300));
  await tab('Console');
  check('UI console tab shows the captured console error', /Checkout failed with HTTP 503/.test(await ui.$eval('body', (b) => b.innerText)));
  const perf = await ui.$eval('.perf-section', (e) => e.innerText);
  check('UI performance section shows the element behind the largest paint', (await ui.$$('.perf-section .vital-el code')).length >= 1, perf.slice(0, 300));
  check('UI performance section (above the player, not a tab) shows page timings', /Time to first byte/.test(perf) && /Page load/.test(perf) && !(await ui.$$eval('[role=tab]', (els) => els.some((e) => e.textContent.trim() === 'Performance'))) && (await ui.$eval('.perf-section', (e) => !!(e.compareDocumentPosition(document.querySelector('.tickbar')) & Node.DOCUMENT_POSITION_FOLLOWING))), perf.slice(0, 200));
  check('UI layers start closed, directly under the main timeline', (await ui.$$('.layers.open')).length === 0 && (await ui.$eval('.tickbar + .timeline-layers', (e) => !!e).catch(() => false)));
  await ui.click('button.layers-toggle');
  await wait(900); // let the open animation finish
  check('UI layers open with a track each for Journey, Frontend and Backend', (await ui.$$('.layers.open .layer-track')).length === 3 && (await ui.$$('.layer-frontend .lt')).length > 5 && /journey[\s\S]*frontend[\s\S]*backend/i.test(await ui.$eval('.layers', (e) => e.innerText)));
  // timeline markers lead to the tabs: journey -> Events, frontend -> Network, backend -> Backend, main timeline -> Events
  const activeTab = () => ui.$eval('[role=tab][aria-selected=true]', (e) => e.textContent.replace(/\d+$/, ''));
  const clickMarker = (sel) => ui.evaluate((q) => { const el = document.querySelector(q); if (el) el.click(); return !!el; }, sel);
  await tab('Console');
  const hitJourney = await clickMarker('.layer-journey .lt');
  await wait(300);
  check('UI timeline: a Journey marker opens the Breadcrumbs tab', hitJourney && (await activeTab()) === 'Breadcrumbs', await activeTab());
  const hitFrontend = await clickMarker('.layer-frontend .lt');
  await wait(300);
  check('UI timeline: a Frontend marker opens the Network tab', hitFrontend && (await activeTab()) === 'Network', await activeTab());
  const hitBackend = await clickMarker('.layer-backend .lt');
  await wait(300);
  check('UI timeline: a Backend marker opens the Backend tab with the span details', hitBackend && (await activeTab()) === 'Backend' && (await ui.$$('.envelope-drawer')).length === 1, await activeTab());
  await tab('Console');
  const box = await ui.$eval('.tick-track .tk', (e) => { const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
  await ui.mouse.click(box.x, box.y);
  await wait(300);
  check('UI timeline: a click on a main-timeline marker opens the Breadcrumbs tab', (await activeTab()) === 'Breadcrumbs', await activeTab());
  await tab('Network');
  check('UI network tab shows the API waterfall with a failed call', /API waterfall/i.test(await ui.$eval('body', (b) => b.innerText)) && (await ui.$$('.wf-row.is-failed:not(.is-js)')).length >= 1);
  await ui.click('.wf-row.is-failed:not(.is-js)');
  // the flyout over the waterfall: headers, payload, response and timing the SDK captured, and the way to the backend span
  await ui.waitForSelector('aside[aria-label="Network call"]', { timeout: 5000 }).catch(() => {});
  const drawerTab = async (name) => { await ui.evaluate((n) => [...document.querySelectorAll('aside[aria-label="Network call"] [role=tab]')].find((b) => b.textContent === n)?.click(), name); await wait(150); return ui.$eval('aside[aria-label="Network call"]', (e) => e.innerText).catch(() => ''); };
  const headersTxt = await drawerTab('Headers');
  check('UI network flyout opens over the waterfall with Headers (content-type, request id)', /content-type/i.test(headersTxt) && /x-request-id|traceparent/i.test(headersTxt) && /Trace id/.test(headersTxt), headersTxt.slice(0, 300));
  const payloadTxt = await drawerTab('Payload');
  check('UI network flyout Payload tab shows the captured request body, or says none was sent (sensitive keys masked)', /[{[]|No request body/.test(payloadTxt) && !payloadTxt.includes(SSN), payloadTxt.slice(0, 300));
  const responseTxt = await drawerTab('Response');
  check('UI network flyout Response tab shows the captured response body', /"[a-zA-Z]+":/.test(responseTxt), responseTxt.slice(0, 300));
  const timingTxt = await drawerTab('Timing');
  check('UI network flyout Timing tab shows browser and server time', /Total in the browser/.test(timingTxt) && /Server span/.test(timingTxt), timingTxt.slice(0, 300));
  await drawerTab('Headers');
  const toBackend = await ui.evaluate(() => { const b = document.querySelector('aside[aria-label="Network call"] .trace-link button'); if (b) b.click(); return !!b; });
  await wait(300);
  check('UI network flyout links a failed call to its backend span', toBackend && (await ui.$eval('[role=tab][aria-selected=true]', (e) => e.textContent)) === 'Backend' && /trace|POST|GET/.test(await ui.$eval('.envelope-drawer', (e) => e.innerText).catch(() => '')));
  await tab('Network');
  await ui.click('.wf-row.is-failed:not(.is-js)');
  await ui.waitForSelector('aside[aria-label="Network call"]', { timeout: 5000 }).catch(() => {});
  await ui.keyboard.press('Escape');
  check('UI network flyout closes with Escape', (await ui.$$('aside[aria-label="Network call"]')).length === 0);
  await ui.click('.wf-row.is-failed:not(.is-js)');
  await tab('Backend');
  const bw = await ui.evaluate(() => ({ rows: document.querySelectorAll('.wf-backend .wf-row').length, bars: document.querySelectorAll('.wf-backend .wf-row .bar').length, ticks: document.querySelectorAll('.wf-backend .wf-head .tick').length, indents: [...document.querySelectorAll('.wf-backend .wf-label')].map((l) => parseInt(l.style.paddingLeft || '0', 10)) }));
  check('UI backend tab opens on a waterfall: a row and a bar per span on a shared axis, the work under a request indented', bw.rows >= 3 && bw.bars === bw.rows && bw.ticks === 5 && Math.max(...bw.indents) > Math.min(...bw.indents), JSON.stringify(bw));
  await ui.evaluate(() => [...document.querySelectorAll('[aria-label="Backend view"] button')].find((b) => b.textContent === 'List').click());
  await ui.waitForSelector('.ev', { timeout: 10000 });
  const body2 = await ui.$eval('body', (b) => b.innerText);
  check('UI backend tab shows server stats and spans', /Server spans/.test(body2) && /Server p95/.test(body2) && (await ui.$$('.ev')).length >= 3);
  const nestedRows = await ui.$$eval('.ev[data-depth]', (els) => els.map((e) => `${e.dataset.depth}:${e.querySelector(".ev-n")?.textContent}`));
  check('nested spans: the Backend view indents the work under its request (the cart write under cart.save, the history query three levels down)', nestedRows.includes('1:cart.save') && nestedRows.includes('2:db.write cart') && nestedRows.includes('3:db.query purchase history'), nestedRows.join(' | '));
  const svcText = await ui.$eval('.service-info', (e) => e.innerText).catch(() => '');
  const headText = await ui.$eval('.session-head', (e) => e.innerText).catch(() => '');
  check('UI Backend flyout shows a Service block (release, container, host, runtime) and the header shows release and environment', /Release\s+2\.4\.1/.test(svcText) && /Container\s+maple-/.test(svcText) && /Host/.test(svcText) && /Runtime/.test(svcText) && /release/i.test(headText) && /2\.4\.1/.test(headText) && /local/.test(headText), svcText + ' || ' + headText.slice(0, 300));
  const env = await ui.$eval('.envelope', (e) => e.textContent).catch(() => '');
  check('clicking a failed call shows its envelope', /"status": 503/.test(env) && /checkout/.test(env), env.slice(0, 200));
  const groupOn = async () => {
    // The Backend tab opens on the waterfall; grouping is a switch of the List view and is off by default.
    await ui.evaluate(() => [...document.querySelectorAll('[aria-label="Backend view"] button')].find((b) => b.textContent === 'List')?.click());
    await ui.waitForSelector('.backend-toolbar input[type=checkbox]', { timeout: 10000 });
    await ui.evaluate(() => { const i = document.querySelector('.backend-toolbar input[type=checkbox]'); if (i && !i.checked) i.click(); });
  };
  await groupOn();
  const groups1 = await ui.$$eval('.app-group > summary', (els) => els.map((e) => e.textContent));
  check('catalog: the Backend view groups spans by app, with the details in a popup', groups1.some((g) => /Checkout.*APP-2001/.test(g)) && !groups1.some((g) => /Payments Platform/.test(g)), groups1.join(' | '));
  check('catalog: a service with no entry is listed under Unmapped services', groups1.some((g) => /Unmapped services/.test(g)) && /catalog-api/.test(await ui.$eval('.app-group.is-unmapped', (e) => e.textContent).catch(() => '')));
  check('catalog: spans in the Network tab carry the app', await (async () => { await tab('Network'); return (await ui.$$('.wf-row .app-chip')).length > 0; })());
  await tab('Backend');
  await ui.screenshot({ path: `${SHOTS}/journey-ui-session-full.png`, fullPage: true });
  // play: the shared clock advances
  await ui.click('.play-btn');
  await wait(2500);
  const clockTxt = await ui.$eval('.clock', (e) => e.textContent);
  check('player clock advances while playing', !/^00:00\.0 /.test(clockTxt), clockTxt);
  await ui.click('.play-btn');
  // /v1/overview: totals over every session in a period, and sessions per day
  const weekEnd = Math.floor(Date.now() / 86400000) * 86400000 + 86400000;
  const ov = await api(`/v1/overview?from=${weekEnd - 7 * 86400000}&to=${weekEnd}`, userTok);
  const ovPrev = await api(`/v1/overview?from=${weekEnd - 14 * 86400000}&to=${weekEnd - 7 * 86400000}`, userTok);
  check('API /v1/overview gives totals and a bucket for each of the seven days', ov.status === 200 && ov.body?.totals?.sessions >= 1 && ov.body.totals.apiCalls >= 1 && ov.body.bucket === 'day' && ov.body.buckets.length === 7 && ov.body.buckets.reduce((n, d) => n + d.sessions, 0) >= 1 && Number.isFinite(ov.body.totals.apiP95Ms), JSON.stringify(ov.body));
  check('API /v1/overview covers one week at a time, so the previous week is a separate (here empty) period', ovPrev.status === 200 && ovPrev.body?.buckets?.length === 7 && ovPrev.body.totals.sessions <= ov.body.totals.sessions, JSON.stringify(ovPrev.body?.totals));
  const hourFrom = Math.floor(Date.now() / 3600000) * 3600000 + 3600000 - 24 * 3600000;
  const ovHour = await api(`/v1/overview?bucket=hour&from=${hourFrom}&to=${hourFrom + 24 * 3600000}`, userTok);
  const ovHourPrev = await api(`/v1/overview?bucket=hour&from=${hourFrom - 24 * 3600000}&to=${hourFrom}`, userTok);
  check('API /v1/overview by the hour gives 24 buckets for the past 24 hours, with today\'s sessions in them, and the 24 hours before are a separate period', ovHour.status === 200 && ovHour.body.bucket === 'hour' && ovHour.body.buckets.length === 24 && ovHour.body.buckets.every((b, i) => b.at === hourFrom + i * 3600000) && ovHour.body.buckets.reduce((n, b) => n + b.sessions, 0) >= 1 && ovHour.body.totals.sessions >= 1 && ovHourPrev.status === 200 && ovHourPrev.body.buckets.length === 24 && ovHourPrev.body.totals.sessions <= ovHour.body.totals.sessions, JSON.stringify([ovHour.body?.buckets?.length, ovHour.body?.totals, ovHourPrev.body?.totals]));
  check('API /v1/overview limits an hourly period to 72 hours and knows only hour and day', (await api(`/v1/overview?bucket=hour&from=${hourFrom}&to=${hourFrom + 73 * 3600000}`, userTok)).status === 400 && (await api(`/v1/overview?bucket=hour&from=${hourFrom}&to=${hourFrom + 72 * 3600000}`, userTok)).status === 200 && (await api(`/v1/overview?bucket=week&from=${hourFrom}&to=${hourFrom + 86400000}`, userTok)).status === 400);
  check('API /v1/overview rejects a missing, backwards or over-long range', (await api('/v1/overview', userTok)).status === 400 && (await api('/v1/overview?from=2&to=1', userTok)).status === 400 && (await api(`/v1/overview?from=1000&to=${1000 + 40 * 86400000}`, userTok)).status === 400);
  // left menu, the Overview and the Sessions list
  await ui.evaluate(() => { location.hash = '#/'; }); // same-document navigation: goto() can hang waiting for a load that never comes
  await ui.waitForSelector('.kpis', { timeout: 30000 }).catch(() => {});
  const dash = await ui.$eval('body', (b) => b.innerText);
  const menu = await ui.$$eval('nav[aria-label="Main"] a', (as) => as.map((a) => a.textContent.replace(/soon$/, '')));
  check('left menu lists the groups and items, shows who is signed in at the bottom, and there is no top header', ['Issues', 'Search', 'Alerts', 'Performance', 'Releases', 'Overview', 'Pages', 'Flows', 'Heat Maps', 'Sessions', 'Experiment', 'Layers', 'Feature Flags', 'Dynamic Content', 'App Configuration'].every((l) => menu.includes(l)) && (await ui.$$('header.top')).length === 0 && /admin/i.test(await ui.$eval('.side-foot', (e) => e.innerText)), menu.join(','));
  check('Overview compares this week with the previous week (key numbers with change, sessions per day as a solid line and a dotted line), and has no funnel', /Overview/.test(dash) && !/Funnel/.test(dash) && /Sessions per day/.test(dash) && /API latency p95/.test(dash) && /vs /.test(dash) && (await ui.$$('table.results')).length === 0 && (await ui.$$('circle.wk-point-now')).length === 7 && (await ui.$$('path.wk-line-now')).length === 1 && (await ui.$$('path.wk-line-prev')).length === 1 && (await ui.$$('.wk-bar, .wk-col')).length === 0, dash.slice(0, 400));
  await ui.screenshot({ path: `${SHOTS}/journey-ui-dashboard.png`, fullPage: true });
  const ovRange = await ui.$eval('.tr-trigger[aria-label^="Time range"] span', (b) => b.textContent.trim());
  check('UI Overview: the time range is one button in the header saying Past 7 days, and there is no switch for the comparison', ovRange === 'Past 7 days' && (await ui.$$('input[type=checkbox]')).length === 0 && !!(await ui.$('.catalog-head .tr-trigger[aria-label^="Time range"]')), ovRange);
  await pickRange('Past 24 hours');
  await ui.waitForFunction(() => /range=24h/.test(location.hash) && document.querySelectorAll('circle.wk-point-now').length === 24, { timeout: 20000 }).catch(() => {});
  const hourText = await ui.$eval('body', (b) => b.innerText);
  const hourDots = await ui.evaluate(() => ({ now: document.querySelectorAll('circle.wk-point-now').length, prev: document.querySelectorAll('circle.wk-point-prev').length, dotted: !!document.querySelector('path.wk-line-prev'), sessions: [...document.querySelectorAll('circle.wk-point-now > title')].reduce((n, t) => n + Number(/: (\d+) session/.exec(t.textContent)?.[1] ?? 0), 0) }));
  check('UI Overview: the past 24 hours is 24 hourly points against the 24 hours before in a dotted line, with the sessions of the last day in it', hourDots.now === 24 && hourDots.prev === 24 && hourDots.dotted && hourDots.sessions >= 1 && /Sessions per hour/.test(hourText) && /The 24 hours before/.test(hourText) && /times are UTC/.test(hourText), JSON.stringify(hourDots));
  await ui.screenshot({ path: `${SHOTS}/journey-ui-overview-24h.png`, fullPage: true });
  await pickRange('Past 7 days');
  await ui.waitForFunction(() => !/range=/.test(location.hash) && document.querySelectorAll('circle.wk-point-now').length === 7, { timeout: 20000 }).catch(() => {});
  check('UI Overview: back to the past 7 days is 7 daily points again', (await ui.$$('circle.wk-point-now')).length === 7 && /Sessions per day/.test(await ui.$eval('body', (b) => b.innerText)));
  await ui.click('nav[aria-label="Main"] a[href="#/sessions"]');
  await ui.waitForSelector('table.results tbody tr', { timeout: 30000 }).catch(() => {});
  const sessionsText = await ui.$eval('body', (b) => b.innerText);
  const heads = await ui.$$eval('table.results thead th', (ths) => ths.map((t) => t.textContent));
  const firstRow = await ui.$$eval('table.results tbody tr:first-child td', (tds) => tds.map((t) => t.textContent));
  check('Sessions (left menu) lists the session in a grid of session, time, speed, errors, page clicks, rage clicks, feedback and playback', heads.join('|') === 'Session|Started|Duration|API p95|Errors|Page clicks|Rage clicks|Feedback|Playback' && (await ui.$$('table.results tbody tr')).length >= 1 && (await ui.$eval('nav[aria-label="Main"] a[aria-current=page]', (e) => e.textContent)) === 'Sessions', heads.join('|'));
  const demoRow = await ui.$$eval('table.results tbody tr', (rows) => rows.map((r) => [...r.querySelectorAll('th,td')].map((c) => c.textContent)).find((c) => c[0].includes('') && Number(c[5]) > 0));
  check('Sessions grid counts page clicks and the demo rage click (from click times, all signed-in users)', !!demoRow && Number(demoRow[5]) >= 4 && Number(demoRow[6]) >= 1, JSON.stringify(demoRow ?? firstRow));
  check('Sessions grid has no Outcome, Score, Replay or Path column, and the menu no longer lists the click items', !/Outcome|Score|Replay|Path/.test(heads.join('|')) && !(await ui.$$eval('nav[aria-label="Main"] a', (as) => as.some((a) => /Page clicks|Playback|Rage clicks/.test(a.textContent)))), heads.join('|'));

  // Pages: page analytics from the real stack (SDK route tags -> indexer route column -> ClickHouse -> /v1/pages -> UI)
  const pagesRes = await api('/v1/pages', userTok);
  const pg = pagesRes.body ?? {};
  const pageOf = (route) => (pg.pages ?? []).find((x) => x.route === route);
  check('API /v1/pages returns pages grouped by app with views, sessions, entries and exits', pagesRes.status === 200 && !!pageOf('/catalog') && !!pageOf('/checkout') && pageOf('/catalog').views >= 1 && pageOf('/catalog').sessions >= 1 && pageOf('/catalog').entries >= 1, JSON.stringify((pg.pages ?? []).map((x) => `${x.app}${x.route}:${x.views}`)));
  check('API /v1/pages has load time percentiles (p50, p95, p99) from page loads and client-side page changes', (pg.pages ?? []).some((x) => x.load?.n >= 1 && x.load.p95 > 0 && x.load.p99 >= x.load.p95 && x.load.p95 >= x.load.p50), JSON.stringify((pg.pages ?? []).map((x) => [x.route, x.load])));
  check('API /v1/pages times client-side page changes (web.route_load) on the page that was opened', (pg.pages ?? []).some((x) => x.route === '/checkout' && x.load?.n >= 1), JSON.stringify(pageOf('/checkout')?.load));
  check('API /v1/pages attributes errors and API calls to a page, and rolls up per app and in total', (pg.pages ?? []).some((x) => x.apiCalls >= 1) && (pg.apps ?? []).length >= 2 && pg.total?.views >= 1 && pg.total?.sessions >= 1 && (pg.apps ?? []).every((a) => !a.route), JSON.stringify(pg.total));
  check('API /v1/pages puts a page under the app whose navigation shows it (a page calling another app\'s API does not create a second, empty row)', (pg.pages ?? []).every((x) => x.views > 0) && (pg.pages ?? []).filter((x) => x.route === '/catalog').length === 1, JSON.stringify((pg.pages ?? []).map((x) => `${x.app}${x.route}:${x.views}`)));
  const onlyCatalog = (await api('/v1/pages?app=catalog', userTok)).body;
  check('API /v1/pages filters by app and rejects a bad range', (onlyCatalog?.pages ?? []).length >= 1 && onlyCatalog.pages.every((x) => x.app === 'catalog') && (await api('/v1/pages?from=2&to=1', userTok)).status === 400);
  await ui.evaluate(() => { location.hash = '#/pages'; });
  await ui.waitForSelector('table[aria-label="Pages"] tbody tr', { timeout: 30000 }).catch(() => {});
  const pagesHeads = await ui.$$eval('table[aria-label="Pages"] thead th', (ths) => ths.map((t) => t.textContent.replace(/[▲▼]/g, '').trim()));
  const pagesText = await ui.$eval('body', (b) => b.innerText);
  check('UI Pages: a row per page with views, time, bounce and exit rate, load p50/p95/p99 and LCP, and the menu item is live', pagesHeads.join('|') === 'Page|Views|Sessions|Avg time on page|Bounce rate|Exit rate|Load p50|Load p95|Load p99|LCP p75|Sessions with errors|API calls failed' && /\/checkout/.test(pagesText) && !/Pages\s*SOON/i.test(await ui.$eval('nav[aria-label="Main"]', (n) => n.innerText)) && (await ui.$eval('nav[aria-label="Main"] a[aria-current=page]', (e) => e.textContent)) === 'Pages', pagesHeads.join('|'));
  check('UI Pages: totals are shown, there is no application grid or filter, and each page carries its application pill', (await ui.$$('[aria-label="Totals"] .kpi')).length >= 4 && (await ui.$$('table[aria-label="Applications"]')).length === 0 && (await ui.$$('select[aria-label="Application"]')).length === 0 && (await ui.$$('table[aria-label="Pages"] tbody tr th .badge')).length >= 1);
  await ui.screenshot({ path: `${SHOTS}/journey-ui-pages.png`, fullPage: true });
  // Heat maps: where people click and how far they scroll
  const pagesWithClicks = (await Promise.all((pg.pages ?? []).map((x) => api(`/v1/heatmap?app=${encodeURIComponent(x.app)}&route=${encodeURIComponent(x.route)}`, userTok)))).map((r) => r.body).filter((b) => b?.totals?.clicks > 0);
  const hmTop = pagesWithClicks.sort((a, b) => b.totals.clicks - a.totals.clicks)[0];
  check('API /v1/heatmap puts every click in a square cell (40 across, counted down from the top of the page), and the cells add up to the clicks', !!hmTop && hmTop.cols === 40 && hmTop.cells.length >= 1 && hmTop.cells.reduce((n, c) => n + c.n, 0) === hmTop.totals.clicks && hmTop.cells.every((c) => c.x >= 0 && c.x < 40 && c.y >= 0 && c.y < hmTop.rows), JSON.stringify(hmTop?.totals));
  check('API /v1/heatmap records the screen size of the clicks (page width and height) so different screens line up', hmTop?.viewport?.vw > 0 && hmTop.viewport.dh > 0 && hmTop.viewport.vh > 0, JSON.stringify(hmTop?.viewport));
  check('API /v1/heatmap ranks the elements by clicks, with a position and the sessions behind the map', hmTop?.elements?.length >= 1 && hmTop.elements.every((e, i, all) => (i === 0 || all[i - 1].clicks >= e.clicks) && e.cx >= 0 && e.cx <= 1 && e.cy >= 0 && e.cy <= 1 && e.element) && hmTop.sessions.some((x) => x.sessionId === sid), JSON.stringify(hmTop?.elements?.slice(0, 3)));
  const rageMaps = (await Promise.all((pg.pages ?? []).map((x) => api(`/v1/heatmap?app=${encodeURIComponent(x.app)}&route=${encodeURIComponent(x.route)}&kind=rage`, userTok)))).map((r) => r.body);
  check('API /v1/heatmap finds the rage clicks (four quick clicks on the outage button)', rageMaps.some((b) => b?.totals?.rage >= 1 && b.elements.some((e) => /outage/.test(e.element) && e.rage >= 1)), JSON.stringify(rageMaps.map((b) => b?.totals)));
  const deadMaps = (await Promise.all((pg.pages ?? []).map((x) => api(`/v1/heatmap?app=${encodeURIComponent(x.app)}&route=${encodeURIComponent(x.route)}&kind=dead`, userTok)))).map((r) => r.body);
  check('API /v1/heatmap finds the dead click (the promo button that does nothing)', deadMaps.some((b) => b?.totals?.dead >= 1 && b.elements.some((e) => /promo/.test(e.element) && e.dead >= 1)), JSON.stringify(deadMaps.map((b) => b?.totals)));
  const scrolls = pagesWithClicks.map((b) => b.scroll).concat(rageMaps.map((b) => b?.scroll)).filter((x) => x?.views >= 1);
  check('API /v1/heatmap reports scroll depth as the share of views that got each tenth of the way down (never rising with depth)', scrolls.length >= 1 && scrolls.every((x) => x.reach.length === 10 && x.reach.every((n, i, all) => n <= x.views && (i === 0 || all[i - 1] >= n)) && x.foldPct >= 0 && x.foldPct <= 100), JSON.stringify(scrolls[0]));
  const dev = (await api(`/v1/heatmap?app=${encodeURIComponent(hmTop?.app ?? '')}&route=${encodeURIComponent(hmTop?.route ?? '')}&device=Desktop`, userTok)).body;
  const tablet = (await api(`/v1/heatmap?app=${encodeURIComponent(hmTop?.app ?? '')}&route=${encodeURIComponent(hmTop?.route ?? '')}&device=Tablet`, userTok)).body;
  check('API /v1/heatmap narrows by device and lists the devices and browsers seen', dev?.totals?.clicks === hmTop?.totals?.clicks && tablet?.totals?.sessions === 0 && tablet.totals.clicks === 0 && hmTop.devices.some((d) => d.name === 'Desktop') && hmTop.browsers.length >= 1, JSON.stringify([hmTop?.devices, tablet?.totals]));
  const hmQ = `app=${encodeURIComponent(hmTop?.app ?? '')}&route=${encodeURIComponent(hmTop?.route ?? '')}`;
  check('API /v1/heatmap needs access to the page’s app, and refuses a bad kind or route', (await api(`/v1/heatmap?${hmQ}`, other)).status === 403 && (await api(`/v1/heatmap?${hmQ}&kind=scroll`, userTok)).status === 400 && (await api('/v1/heatmap?app=shell&route=nope', userTok)).status === 400);
  const noSignalsInTimeline = !tl.some((e) => ['click.rage', 'click.dead', 'scroll.depth'].includes(e.name) && e.type !== 'ui');
  check('SDK sends the click position on the page, rage clicks, dead clicks and scroll depth', tl.some((e) => e.name === 'click' && Number.isFinite(e.attrs?.px) && e.attrs?.vw > 0 && e.attrs?.dh > 0) && tl.some((e) => e.name === 'click.rage' && /outage/.test(e.attrs?.selector ?? '')) && tl.some((e) => e.name === 'click.dead' && /promo/.test(e.attrs?.selector ?? '')) && tl.some((e) => e.name === 'scroll.depth' && e.attrs?.maxPct > 0 && e.attrs.maxPct <= 100) && noSignalsInTimeline, JSON.stringify(tl.filter((e) => /click\./.test(e.name) || e.name === 'scroll.depth').map((e) => e.name)));
  await ui.evaluate((q) => { location.hash = `#/heatmaps?${q}`; }, hmQ);
  await ui.waitForSelector('.hm-cell', { timeout: 30000 }).catch(() => {});
  const hmText = await ui.$eval('body', (b) => b.innerText);
  check('UI Heat maps: totals, a click map with coloured cells and numbered elements, and the sessions behind it', /Heat Maps/.test(hmText) && (await ui.$$('.hm-cell')).length >= 1 && (await ui.$$('.hm-bubble')).length >= 1 && (await ui.$$('table[aria-label="Most clicked elements"] tbody tr')).length >= 1 && (await ui.$$('table[aria-label="Sessions behind this heat map"] tbody tr a[aria-label^="Play session"]')).length >= 1 && (await ui.$eval('nav[aria-label="Main"] a[aria-current=page]', (e) => e.textContent)) === 'Heat Maps', hmText.slice(0, 200));
  await ui.waitForFunction(() => document.querySelector('.hm-snap iframe') !== null, { timeout: 30000 }).catch(() => {});
  await wait(1500);
  const snapInfo = await ui.evaluate(() => {
    const f = document.querySelector('.hm-snap iframe');
    let text = '';
    try { text = f?.contentDocument?.body?.innerText ?? ''; } catch { /* cross-origin would land here */ }
    const stage = document.querySelector('.hm-stage');
    return { frame: !!f, chars: text.length, note: document.querySelector('.hm-note')?.textContent ?? '', pad: stage?.style.paddingBottom ?? '', h: f ? Number(f.getAttribute('height')) : 0, w: f ? Number(f.getAttribute('width')) : 0 };
  });
  check('UI Heat maps: the recorded page is drawn behind the map (a replay of one of its sessions), full page tall, and says it is masked', snapInfo.frame && snapInfo.chars > 20 && snapInfo.h >= 300 && snapInfo.w > 0 && /from a recording of session/.test(snapInfo.note) && /masked/.test(snapInfo.note), JSON.stringify(snapInfo));
  const noText = await ui.evaluate(() => { const t = document.querySelector('.hm-snap iframe')?.contentDocument?.body?.innerText ?? ''; return t; });
  check('UI Heat maps: the page behind the map is masked (no member ID or patient name from the demo)', !noText.includes(SSN) && !noText.includes(PATIENT), noText.slice(0, 120));
  const geo = await ui.evaluate(() => {
    const stage = document.querySelector('.hm-stage').getBoundingClientRect();
    const frame = document.querySelector('.hm-frame').getBoundingClientRect();
    const iframe = document.querySelector('.hm-snap iframe');
    const wrapper = iframe.closest('.replayer-wrapper');
    const scale = wrapper.getBoundingClientRect().width / Number(iframe.getAttribute('width'));
    const bubble = [...document.querySelectorAll('.hm-bubble')].find((b) => /outage/.test(b.getAttribute('aria-label')));
    const target = iframe.contentDocument.getElementById('outage');
    if (!bubble || !target) return null;
    const b = bubble.getBoundingClientRect();
    const t = target.getBoundingClientRect();
    const ir = iframe.getBoundingClientRect();
    return {
      stageW: stage.width, stageH: stage.height, frameW: frame.width, pad: parseFloat(document.querySelector('.hm-stage').style.paddingBottom) / 100,
      bubbleY: b.y + b.height / 2 - stage.y, buttonY: ir.y + (t.y + t.height / 2) * scale - stage.y,
      bubbleX: b.x + b.width / 2 - stage.x, buttonX: ir.x + (t.x + t.width / 2) * scale - stage.x,
    };
  });
  check('UI Heat maps: the map is as tall as its shape says (no drift from a mismatched frame), so its spots sit on the page behind', !!geo && Math.abs(geo.stageW - geo.frameW) < 1.5 && Math.abs(geo.stageH / geo.stageW - geo.pad) < 0.01, JSON.stringify(geo));
  check('UI Heat maps: the numbered circle for a button sits on that button in the page behind (within 8% of the map)', !!geo && Math.abs(geo.bubbleY - geo.buttonY) < 0.08 * geo.stageH && Math.abs(geo.bubbleX - geo.buttonX) < 0.12 * geo.stageW, JSON.stringify(geo));
  await ui.screenshot({ path: `${SHOTS}/journey-ui-heatmap-page.png`, fullPage: true });
  await ui.evaluate(() => [...document.querySelectorAll('label.switch')].find((l) => /Show the page behind the map/.test(l.textContent)).querySelector('input').click());
  await wait(500);
  check('UI Heat maps: the picture can be switched off, leaving the blank page', (await ui.$$('.hm-snap')).length === 0 && /blank page/.test(await ui.$eval('.hm-note', (e) => e.textContent)));
  await ui.evaluate(() => [...document.querySelectorAll('label.switch')].find((l) => /Show the page behind the map/.test(l.textContent)).querySelector('input').click());
  await wait(500);
  await ui.screenshot({ path: `${SHOTS}/journey-ui-heatmap.png`, fullPage: true });
  const rageApp = rageMaps.find((b) => b?.totals?.rage >= 1);
  await ui.evaluate((q) => { location.hash = `#/heatmaps?${q}&kind=rage`; }, `app=${encodeURIComponent(rageApp?.app ?? '')}&route=${encodeURIComponent(rageApp?.route ?? '')}`);
  await ui.waitForSelector('table[aria-label="Most clicked elements"] tbody tr', { timeout: 30000 }).catch(() => {});
  check('UI Heat maps: the Rage clicks view lists the element people got stuck on', /outage/.test(await ui.$eval('table[aria-label="Most clicked elements"]', (t) => t.innerText).catch(() => '')) && (await ui.$eval('[aria-label="Show"] button[aria-pressed=true]', (b) => b.textContent)) === 'Rage clicks');
  const scrollApp = pagesWithClicks.find((b) => b.scroll?.views >= 1) ?? rageMaps.find((b) => b?.scroll?.views >= 1);
  await ui.evaluate((q) => { location.hash = `#/heatmaps?${q}&view=scroll`; }, `app=${encodeURIComponent(scrollApp?.app ?? '')}&route=${encodeURIComponent(scrollApp?.route ?? '')}`);
  await ui.waitForSelector('.hm-band-label', { timeout: 30000 }).catch(() => {});
  check('UI Heat maps: the Scroll map shows how many views got to each tenth of the page', (await ui.$$('.hm-band-label')).length === 10 && /reach/.test(await ui.$eval('.hm-stage', (e) => e.innerText).catch(() => '')));
  await ui.screenshot({ path: `${SHOTS}/journey-ui-scrollmap.png`, fullPage: true });
  await ui.evaluate(() => { location.hash = '#/pages'; });
  await ui.waitForSelector('table[aria-label="Pages"] tbody tr', { timeout: 30000 }).catch(() => {});

  // Pages: Past 24 hours / Past 7 days / Custom
  const rangeBtn = await ui.$eval('.tr-trigger[aria-label^="Time range"] span', (b) => b.textContent.trim());
  check('UI Pages: the time range is one button in the header saying Past 7 days', rangeBtn === 'Past 7 days' && !!(await ui.$('.catalog-head .tr-trigger[aria-label^="Time range"]')), rangeBtn);
  await pickRange('Past 24 hours');
  await ui.waitForFunction(() => /range=24h/.test(location.hash) && document.querySelectorAll('table[aria-label="Pages"] tbody tr').length > 0, { timeout: 20000 }).catch(() => {});
  const day = await ui.$eval('body', (b) => b.innerText);
  check('UI Pages: Past 24 hours puts the choice in the address and still lists the pages viewed in the last day', /range=24h/.test(await ui.evaluate(() => location.hash)) && (await ui.$$('table[aria-label="Pages"] tbody tr')).length >= 1 && (await ui.$eval('.tr-trigger[aria-label^="Time range"] span', (b) => b.textContent.trim())) === 'Past 24 hours' && /\/checkout/.test(day), day.slice(0, 200));
  const day24 = (await api(`/v1/pages?from=${Date.now() - 86400000}&to=${Date.now()}`, userTok)).body;
  check('API /v1/pages for the last 24 hours returns the pages just viewed (a day is within the default week)', (day24?.pages ?? []).some((x) => x.route === '/checkout') && (day24?.total?.views ?? 0) <= (pg.total?.views ?? 0), JSON.stringify(day24?.total));
  const hrefDetail = await ui.$eval('table[aria-label="Pages"] tbody tr:first-child a[aria-label^="Open page"]', (a) => a.getAttribute('href'));
  check('UI Pages: a page opened from a 24 hour view keeps the range', /range=24h/.test(hrefDetail ?? '') && !/from=/.test(hrefDetail ?? ''), hrefDetail);
  await ui.evaluate(() => document.querySelector('.tr-trigger[aria-label^="Time range"]').click());
  await ui.waitForSelector('.tr-panel input[type=date]', { timeout: 10000 }).catch(() => {});
  check('UI Pages: the time range opens an absolute range with the From and To dates', (await ui.$$('.tr-panel input[type=date]')).length === 2);
  await ui.keyboard.press('Escape');
  await pickRange('Past 7 days');
  await ui.waitForFunction(() => !/range=/.test(location.hash) && document.querySelectorAll('table[aria-label="Pages"] tbody tr').length > 0, { timeout: 20000 }).catch(() => {});
  check('UI Pages: back to the past 7 days clears the dates from the address', !/range=|from=/.test(await ui.evaluate(() => location.hash)) && (await ui.$$('.tr-panel')).length === 0);

  // One page in depth: sessions, where the time goes, and the browser / device split
  const top = (pg.pages ?? [])[0];
  const detailQ = `/v1/pages/detail?app=${encodeURIComponent(top?.app ?? '')}&route=${encodeURIComponent(top?.route ?? '')}`;
  const pd = (await api(detailQ, userTok)).body;
  check('API /v1/pages/detail returns the page, the sessions that viewed it, load phases and long tasks', !!pd?.page && pd.page.route === top.route && pd.page.views >= 1 && pd.sessions?.length >= 1 && pd.sessions.some((x) => x.sessionId === sid) && pd.longTasks?.count >= 0 && pd.detail === true, JSON.stringify(pd?.page));
  check('API /v1/pages/detail splits the page by device, browser and operating system (from session.start)', pd?.devices?.some((x) => x.name === 'Desktop' && x.sessions >= 1) && pd?.browsers?.some((x) => /Chrome/.test(x.name) && x.sessions >= 1) && (pd?.oses ?? []).length >= 1, JSON.stringify([pd?.devices, pd?.browsers]));
  check('API /v1/pages/detail opens with at most ten sessions and says how many there are in all, and how many had errors', pd?.sessions?.length >= 1 && pd.sessions.length <= 10 && pd.sessionsTotal >= pd.sessions.length && pd.sessionsWithErrors >= 0 && pd.sessionsWithErrors <= pd.sessionsTotal, JSON.stringify([pd?.sessions?.length, pd?.sessionsTotal, pd?.sessionsWithErrors]));
  const sq = `app=${encodeURIComponent(top?.app ?? '')}&route=${encodeURIComponent(top?.route ?? '')}`;
  const one = (await api(`/v1/pages/sessions?${sq}&limit=1`, userTok)).body;
  const beyond = (await api(`/v1/pages/sessions?${sq}&offset=1000`, userTok)).body;
  const errsOnly = (await api(`/v1/pages/sessions?${sq}&errors=1`, userTok)).body;
  const anyLimited = (await api(`/v1/pages/sessions?${sq}`, other)).body;
  check('API /v1/pages/sessions pages through the sessions: a limit, an offset past the end, and the totals', one?.sessions?.length === 1 && one.total >= 1 && beyond?.sessions?.length === 0 && beyond.total === one.total && Number.isFinite(one.withErrors), JSON.stringify([one?.total, one?.sessions?.length, beyond?.sessions?.length]));
  check('API /v1/pages/sessions can return only the sessions with errors, and keeps browser and device from someone without access', (errsOnly?.sessions ?? []).every((x) => x.jsErrors + x.apiFailed > 0) && (errsOnly?.sessions?.length ?? 0) === Math.min(errsOnly?.withErrors ?? 0, 10) && (anyLimited?.sessions ?? []).every((x) => x.browser === undefined), JSON.stringify([errsOnly?.withErrors, errsOnly?.sessions?.length]));
  check('API /v1/pages/sessions refuses an odd route, and caps the page size', (await api('/v1/pages/sessions?app=shell&route=nope', userTok)).status === 400 && ((await api(`/v1/pages/sessions?${sq}&limit=9999`, userTok)).body?.sessions?.length ?? 99) <= 50);
  const withApis = (await Promise.all((pg.pages ?? []).map((x) => api(`/v1/pages/detail?app=${encodeURIComponent(x.app)}&route=${encodeURIComponent(x.route)}`, userTok)))).map((r) => r.body).find((b) => (b?.apis ?? []).length > 0);
  check('API /v1/pages/detail lists the API calls made from a page, slowest first, with method and path', !!withApis && withApis.apis.every((a, i, all) => i === 0 || all[i - 1].p95Ms >= a.p95Ms) && withApis.apis.some((a) => /^\/api\//.test(a.path) && a.calls >= 1 && a.method), JSON.stringify(withApis?.apis));
  const limited = (await api(detailQ, other)).body;
  check('API /v1/pages/detail holds back API calls, browsers and devices from someone without access to the app, but still lists the sessions', limited?.detail === false && limited.apis === undefined && limited.devices === undefined && limited.sessions?.length >= 1 && limited.sessions.every((x) => x.browser === undefined), JSON.stringify(Object.keys(limited ?? {})));
  check('API /v1/pages/detail refuses a missing or odd route, and 404s for a page with no views', (await api('/v1/pages/detail?app=shell&route=nope', userTok)).status === 400 && (await api('/v1/pages/detail?app=shell&route=%2Fa%3Fb%3D1', userTok)).status === 400 && (await api('/v1/pages/detail?app=shell&route=%2Fno-such-page', userTok)).status === 404);
  const allDetails = (await Promise.all((pg.pages ?? []).map((x) => api(`/v1/pages/detail?app=${encodeURIComponent(x.app)}&route=${encodeURIComponent(x.route)}`, userTok)))).map((r) => r.body).filter(Boolean);
  const withEl = allDetails.find((b) => (b.elements ?? []).length > 0);
  check('API /v1/pages/detail names the element that was the largest paint on a page, with how often and how slow', !!withEl && withEl.elements.every((e) => e.element && e.count >= 1 && e.p75Ms >= 0 && e.slow <= e.count) && /^[\w#.\[\]="'\- >:]+$/.test(withEl.elements[0].element), JSON.stringify(withEl?.elements));
  check('API /v1/pages/detail keeps the elements from someone without access to the app', (await Promise.all(allDetails.filter((b) => (b.elements ?? []).length > 0).map((b) => api(`/v1/pages/detail?app=${encodeURIComponent(b.app)}&route=${encodeURIComponent(b.route)}`, other)))).every((r) => r.body?.elements === undefined && r.body?.shifts === undefined));
  await ui.evaluate((q) => { location.hash = `#/pages/detail?${q}`; }, `app=${encodeURIComponent(withEl?.app ?? '')}&route=${encodeURIComponent(withEl?.route ?? '')}`);
  await ui.waitForSelector('table[aria-label="Slowest elements to render"]', { timeout: 30000 }).catch(() => {});
  const elText = await ui.$eval('body', (b) => b.innerText);
  check('UI page detail shows "What is slow to render" with the element path', /What is slow to render/.test(elText) && (await ui.$$('table[aria-label="Slowest elements to render"] tbody tr code')).length >= 1, elText.slice(0, 300));
  await ui.screenshot({ path: `${SHOTS}/journey-ui-page-elements.png`, fullPage: true });
  await ui.evaluate(() => { location.hash = '#/pages'; });
  await ui.waitForSelector('table[aria-label="Pages"] tbody tr', { timeout: 30000 }).catch(() => {});
  await ui.click('table[aria-label="Pages"] tbody tr:first-child a[aria-label^="Open page"]');
  await ui.waitForSelector('table[aria-label="Load phases"]', { timeout: 30000 }).catch(() => {});
  const detailText = await ui.$eval('body', (b) => b.innerText);
  check('UI clicking a page opens its detail: phases, devices, browsers, systems and the sessions with a playback link', /Where the time goes/.test(detailText) && (await ui.$$('table[aria-label="Devices"] tbody tr')).length >= 1 && (await ui.$$('table[aria-label="Browsers"] tbody tr')).length >= 1 && (await ui.$$('table[aria-label="Sessions that viewed this page"] tbody tr a[aria-label^="Play session"]')).length >= 1 && (await ui.$eval('nav[aria-label="Main"] a[aria-current=page]', (e) => e.textContent)) === 'Pages', detailText.slice(0, 300));
  check('UI page detail says how many sessions are shown out of how many, with the errors-only switch', /showing \d+ of \d+/.test(detailText) && (await ui.$$('label.switch input[type=checkbox]')).length >= 1 && /Only sessions with errors/.test(detailText), detailText.slice(detailText.indexOf('Sessions that viewed'), detailText.indexOf('Sessions that viewed') + 200));
  await ui.screenshot({ path: `${SHOTS}/journey-ui-page-detail.png`, fullPage: true });
  await ui.click('a.back-link');
  await ui.waitForSelector('table[aria-label="Pages"]', { timeout: 15000 }).catch(() => {});
  check('UI the back link returns to the Pages table', (await ui.$$('table[aria-label="Pages"]')).length === 1);

  // API catalog page: follow the Backend view's link for the unmapped service, fill the grid row, then look at the Backend view again
  await ui.evaluate((s) => { location.hash = `#/sessions/${s}`; }, sid);
  await ui.waitForSelector('[role=tab]', { timeout: 30000 });
  await tab('Backend');
  await groupOn();
  await ui.waitForSelector('a[aria-label="Map catalog-api in the API catalog"]', { timeout: 15000 });
  await ui.click('a[aria-label="Map catalog-api in the API catalog"]');
  await ui.waitForSelector('form[aria-label="New service"]', { timeout: 15000 }); // an unmapped service is added on its own page, not in the grid
  const newServicePage = await ui.evaluate(() => ({ hash: location.hash, service: document.querySelector('form[aria-label="New service"] input')?.value, grid: !!document.querySelector('table[aria-label="API catalog"]') }));
  check('catalog: the Backend link opens the page for a new service with the name filled in, and no form sits in the grid', /#\/catalog\/new\?service=catalog-api/.test(newServicePage.hash) && newServicePage.service === 'catalog-api' && !newServicePage.grid, JSON.stringify(newServicePage));
  for (const [label, text] of [['API URL', '/api/catalog'], ['App id', 'APP-2002'], ['App name', 'Catalog'], ['Team', 'Storefront'], ['Contact', 'storefront@example.com'], ['Category', 'catalog']]) {
    await ui.evaluate((l) => [...document.querySelectorAll('form[aria-label="New service"] label')].find((x) => x.firstChild?.textContent === l)?.querySelector('input')?.focus(), label);
    await ui.keyboard.type(text);
  }
  await ui.screenshot({ path: `${SHOTS}/journey-ui-api-catalog.png`, fullPage: true });
  await ui.evaluate(() => [...document.querySelectorAll('form[aria-label="New service"] button')].find((b) => b.textContent === 'Add service').click());
  check('catalog: the admin maps catalog-api in the grid row and the row shows it', await ui.waitForFunction(() => !document.querySelector('tr.is-editing') && /APP-2002.*Catalog.*Storefront.*Added by hand/.test([...document.querySelectorAll('tbody tr')].find((r) => r.textContent.startsWith('catalog-api'))?.textContent ?? ''), { timeout: 15000 }).then(() => true, () => false));
  await ui.evaluate((s) => { location.hash = `#/sessions/${s}`; location.reload(); }, sid);
  await ui.waitForSelector('[role=tab]', { timeout: 30000 });
  await tab('Backend');
  await groupOn();
  await ui.hover('.ev .app-pill').catch(() => ui.hover('.app-pill'));
  await ui.waitForSelector('[role=tooltip]', { timeout: 5000 }).catch(() => {});
  const tip = await ui.evaluate(() => {
    const t = document.querySelector('[role=tooltip]'), p = document.querySelector('.ev .app-pill:hover, .app-pill:hover');
    if (!t || !p) return null;
    const a = t.getBoundingClientRect(), b = p.getBoundingClientRect();
    return { text: t.textContent, below: a.top - b.bottom, left: a.left - b.left, visible: a.top >= 0 && a.bottom <= innerHeight };
  });
  check('catalog: hovering an app pill shows the app details right under the pill', !!tip && /APP-20\d\d/.test(tip.text) && tip.below >= 0 && tip.below < 20 && Math.abs(tip.left) < 320, JSON.stringify(tip));
  const groups2 = await ui.$$eval('.app-group > summary', (els) => els.map((e) => e.textContent));
  check('catalog: after mapping both services there are two app groups and none unmapped', groups2.length === 2 && !groups2.some((g) => /Unmapped/.test(g)) && /Checkout.*APP-2001/.test(groups2.join('|')) && /Catalog.*APP-2002/.test(groups2.join('|')), groups2.join(' | '));
  await ui.select('select[aria-label="Filter by team"]', 'Storefront');
  check('catalog: filtering by team narrows the groups', (await ui.$$eval('.app-group .app-name', (els) => els.map((e) => e.textContent))).join() === 'Catalog');
  await catalogCall(adminTok, 'DELETE', 'catalog-api'); // leave the demo as stack.sh seeds it
  check('UI had no page errors', uiErrors.length === 0, uiErrors.join('|'));

  // 6b. the Give feedback tab on the right edge of the Maple Market demo: signed out there is none; signed in it opens a panel, an answer is recorded
  //     for the micro app of the page, and the comment is masked before it leaves the browser
  {
    const fbUser = `Fbtab${Date.now() % 100000}`;
    const fp = await browser.newPage();
    const fbErrors = [];
    fp.on('pageerror', (e) => fbErrors.push(e.message));
    await fp.setViewport({ width: 1280, height: 800 });
    await fp.goto(`${DEMO}/login`, { waitUntil: 'networkidle0' });
    const tabSignedOut = await fp.evaluate(() => document.getElementById('feedback').hidden);
    await fp.goto(`${DEMO}/?token=${jwt(fbUser, ['shell', 'catalog', 'checkout'])}`, { waitUntil: 'networkidle0' });
    await fp.waitForSelector('[data-testid="add-p1"]');
    await wait(2500);
    const fbClosed = await fp.evaluate(() => { const t = document.getElementById('fb-tab'); const r = t.getBoundingClientRect(); return { hidden: document.getElementById('feedback').hidden, atRightEdge: Math.round(innerWidth - r.right) === 0, text: t.textContent, expanded: t.getAttribute('aria-expanded'), panel: getComputedStyle(document.getElementById('fb-panel')).visibility }; });
    await fp.click('#fb-tab'); await wait(500);
    const fbOpen = await fp.evaluate(() => ({ expanded: document.getElementById('fb-tab').getAttribute('aria-expanded'), panel: getComputedStyle(document.getElementById('fb-panel')).visibility, focus: document.activeElement?.name, sendOff: document.getElementById('fb-send').disabled, scoresOneRow: new Set([...document.querySelectorAll('.score')].map((e) => Math.round(e.getBoundingClientRect().top))).size === 1, scores: document.querySelectorAll('input[name="fb-score"]').length }));
    await fp.screenshot({ path: `${SHOTS}/demo-feedback-tab.png` });
    await fp.click('.score:nth-child(10)');
    await fp.type('#fb-comment', 'Fast checkout. Mail me at jane@example.com or 555 123 4567.');
    const fbReady = await fp.evaluate(() => ({ sendOff: document.getElementById('fb-send').disabled, count: document.getElementById('fb-count').textContent }));
    await fp.click('#fb-send'); await wait(300);
    const fbSent = await fp.evaluate(() => ({ thanks: !document.getElementById('fb-thanks').hidden, form: document.getElementById('fb-form').hidden }));
    await fp.click('#fb-done'); await wait(400);
    const fbAfter = await fp.evaluate(() => ({ expanded: document.getElementById('fb-tab').getAttribute('aria-expanded'), focus: document.activeElement?.id }));
    await fp.click('#fb-tab'); await wait(300);
    const fbAgain = await fp.evaluate(() => ({ form: !document.getElementById('fb-form').hidden, sendOff: document.getElementById('fb-send').disabled, checked: !!document.querySelector('input[name="fb-score"]:checked') }));
    await fp.keyboard.press('Escape'); await wait(400);
    const fbEsc = await fp.evaluate(() => document.getElementById('fb-tab').getAttribute('aria-expanded'));
    let fbAnswer;
    for (let n = 0; n < 20 && !fbAnswer; n++) { await wait(1000); fbAnswer = ((await api(`/v1/sessions?username=${encodeURIComponent(fbUser.toLowerCase())}`, userTok)).body?.sessions ?? [])[0]?.feedback; }
    const fbComments = (await (await fetch(`${QUERY}/v1/feedback/responses?from=${Date.now() - 3600000}&to=${Date.now() + 86400000}&limit=20`, { headers: { Authorization: `Bearer ${adminTok}` } })).json()).responses ?? [];
    const fbMine = fbComments.find((c) => /Fast checkout/.test(c.comment));
    await fp.close();
    check('demo: the Give feedback tab is not there signed out, and on the right edge of the page when signed in', tabSignedOut === true && fbClosed.hidden === false && fbClosed.atRightEdge && fbClosed.text === 'Give feedback' && fbClosed.expanded === 'false' && fbClosed.panel === 'hidden', JSON.stringify([tabSignedOut, fbClosed]));
    check('demo: clicking it opens a panel with the 0 to 10 question on one row, focus on the question, and Send off until a score is chosen', fbOpen.expanded === 'true' && fbOpen.panel === 'visible' && fbOpen.focus === 'fb-score' && fbOpen.sendOff && fbOpen.scores === 11 && fbOpen.scoresOneRow && !fbReady.sendOff && fbReady.count === '59 / 500', JSON.stringify([fbOpen, fbReady]));
    check('demo: sending thanks the visitor, Close returns focus to the tab, the panel opens empty again, and Escape closes it', fbSent.thanks && fbSent.form && fbAfter.expanded === 'false' && fbAfter.focus === 'fb-tab' && fbAgain.form && fbAgain.sendOff && !fbAgain.checked && fbEsc === 'false', JSON.stringify([fbSent, fbAfter, fbAgain, fbEsc]));
    check('demo: the answer reaches Journey for the micro app of the page (catalog), on the session, and its comment was masked before it left the browser', fbAnswer?.score === 9 && fbAnswer?.app === 'catalog' && !!fbMine && fbMine.comment === 'Fast checkout. Mail me at [email] or [number].' && fbErrors.length === 0, JSON.stringify([fbAnswer, fbMine?.comment, fbErrors]));
  }

  // 7. demo sign-in / sign-out: a username (no password) starts a Journey session, signing out ends it
  const lp = await browser.newPage();
  const lpErrors = [];
  lp.on('pageerror', (e) => lpErrors.push(e.message));
  await lp.goto(`${DEMO}/`, { waitUntil: 'networkidle0' });
  check('signed out: the login form shows and the shop nav is hidden', (await lp.$eval('#login-form', (e) => !e.closest('section').hidden)) && (await lp.$eval('#main-nav', (e) => e.hidden)) && new URL(lp.url()).pathname === '/login', lp.url());
  check('signed out: the SDK is not running', (await lp.evaluate(() => !window.journey && sessionStorage.getItem('journey.session_id') === null)));
  await lp.type('#username', 'bad name!');
  await lp.click('#login');
  await lp.waitForSelector('#login-error:not([hidden])', { timeout: 5000 }).catch(() => {});
  check('an invalid username is rejected with a message', await lp.$eval('#login-error', (e) => !e.hidden && e.textContent.length > 0));
  await lp.$eval('#username', (e) => (e.value = ''));
  await lp.type('#username', 'Login.Tester');
  await lp.click('#login');
  await lp.waitForSelector('[data-testid="add-p1"]', { timeout: 15000 });
  const sid1 = await lp.evaluate(() => sessionStorage.getItem('journey.session_id'));
  check('signed in: shows the user, lands on the catalog and starts a Journey session', (await lp.$eval('#who', (e) => e.textContent)) === 'Signed in as Login.Tester' && new URL(lp.url()).pathname === '/catalog' && !!sid1, `${lp.url()} ${sid1}`);
  await lp.click('[data-testid="add-p1"]');
  await wait(500);
  await lp.click('#logout');
  await lp.waitForSelector('#login-form', { visible: true, timeout: 5000 });
  check('signed out again: login form back, token and session id cleared, SDK stopped', (await lp.evaluate(() => sessionStorage.getItem('demo.auth') === null && sessionStorage.getItem('journey.session_id') === null && !window.journey)) && (await lp.$eval('#main-nav', (e) => e.hidden)) && new URL(lp.url()).pathname === '/login');
  let ltl = [];
  for (let i = 0; i < 30 && !ltl.some((e) => e.name === 'logout'); i++) {
    const found = (await api('/v1/sessions?username=login.tester', userTok)).body?.sessions?.find((s) => s.sessionId === sid1);
    if (found) ltl = (await api(`/v1/sessions/${sid1}/timeline?limit=200`, jwt('admin', ['*'], true))).body?.events ?? [];
    if (!ltl.some((e) => e.name === 'logout')) await wait(1000);
  }
  check('the session recorded login, activity and logout under that username', ['login', 'cart.add', 'logout'].every((n) => ltl.some((e) => e.name === n)), ltl.map((e) => e.name).join(','));
  await lp.type('#username', 'Login.Tester');
  await lp.click('#login');
  await lp.waitForFunction(() => document.getElementById('who').textContent === 'Signed in as Login.Tester' && !!sessionStorage.getItem('journey.session_id'), { timeout: 15000 }).catch(() => {});
  const sid2 = await lp.evaluate(() => sessionStorage.getItem('journey.session_id'));
  check('signing in again starts a new session', !!sid2 && sid2 !== sid1, `${sid1} ${sid2}`);
  check('login flow had no page errors', lpErrors.length === 0, lpErrors.join('|'));
  await lp.close();

  // 7b. micro frontends and Journey's Version rollout: the catalog and the checkout are separate, versioned bundles loaded by the shell. WHICH version a
  //     person gets, and on which channel (a blue or green backend), is decided in Journey: rules per app and environment (a default, named users, a
  //     percentage), a change that gives more people a new release waits for approval, a narrowing takes effect at once, and the shell asks the SDK.
  {
    const ENVIRONMENT = 'local'; // what the demo's SDK reports (web/demo/main.ts), so these are its rules
    const INGEST_URL = 'http://127.0.0.1:8080';
    const adminTok = jwt('admin', [], true);
    const second = jwt('admin.two', [], true);
    const api = (tok, method, path, body) => fetch(`${QUERY}${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    const asJson = async (res) => ({ status: res.status, body: await res.json().catch(() => ({})) });
    const rulesPath = '/v1/rollouts/catalog/' + ENVIRONMENT;
    // Put rules in force: propose them, and approve if they have to wait (one person is enough unless the policy says more).
    const apply = async (rules, by = adminTok) => {
      const put = await asJson(await api(by, 'PUT', rulesPath, { rules, note: 'browser test' }));
      if (put.status !== 200) return put;
      return put.body.activated ? put : asJson(await api(by, 'POST', rulesPath + '/approve'));
    };
    const reset = async () => {
      await api(adminTok, 'PUT', rulesPath + '/policy', { required: 1 });
      return apply({ default: {} });
    };
    // Ingest picks the published rules up within CAPTURE_POLL (2 s): ask it, as the person, until it says what we expect.
    const releaseFor = async (user, env = ENVIRONMENT) => (await fetch(`${INGEST_URL}/v1/release?environment=${env}`, { headers: { Authorization: `Bearer ${jwt(user, [])}`, 'X-Journey-Key': 'key-catalog' } })).json();
    const settled = async (user, want) => {
      for (let i = 0; i < 40; i++) {
        const r = await releaseFor(user);
        if (Object.entries(want).every(([k, v]) => r[k] === v)) return r;
        await wait(500);
      }
      return releaseFor(user);
    };
    const mfeErrors = [];
    const mfeLogin = async (name, { keepCache = false } = {}) => {
      const p = await browser.newPage();
      p.apiCalls = [];
      p.on('pageerror', (e) => mfeErrors.push(`${name}: ${e.message}`));
      p.on('request', (r) => r.url().includes('/api/products') && p.apiCalls.push(r.headers()['x-release'] ?? null));
      if (!keepCache) await p.evaluateOnNewDocument(() => { for (const k of Object.keys(localStorage)) if (k.startsWith('journey.release.')) localStorage.removeItem(k); });
      await p.setViewport({ width: 1200, height: 900 });
      await p.goto(`${DEMO}/`, { waitUntil: 'domcontentloaded' });
      await p.waitForSelector('#username');
      await p.type('#username', name);
      await p.click('#login');
      await p.waitForSelector('[data-testid="add-p1"]', { timeout: 20000 });
      return p;
    };
    const versionOf = (p, app) => p.$eval(`[data-testid="mfe-version-${app}"]`, (e) => e.dataset.version).catch(() => null);
    const manifest = await (await fetch(`${DEMO}/mfe/manifest.json`)).json();
    const newest = manifest.catalog.latest;
    const old = manifest.catalog.versions[manifest.catalog.versions.length - 2].version; // the one before the newest
    check('micro frontends: each app was built in several versions, each its own Module Federation bundle', manifest.catalog?.versions.length >= 2 && manifest.checkout?.versions.length >= 2 && (await fetch(`${DEMO}/mfe/catalog/${manifest.catalog.latest}/remoteEntry.js`)).ok, JSON.stringify(Object.keys(manifest)));
    await reset();

    // no rules: the newest of each, on stable, and the shell has no admin page of its own any more
    const visitor = await mfeLogin('Mfe.Visitor');
    const v0 = { catalog: await versionOf(visitor, 'catalog'), nav: await visitor.$$eval('#nav-admin', (e) => e.length) };
    await visitor.click('#nav-checkout');
    await visitor.waitForSelector('[data-testid="mfe-version-checkout"]');
    v0.checkout = await versionOf(visitor, 'checkout');
    await visitor.evaluate(() => { history.pushState({}, '', '/admin'); dispatchEvent(new PopStateEvent('popstate')); });
    await wait(300);
    check('micro frontends: with no rules a visitor gets the newest version of each (catalog, checkout), and Maple Market has no admin page: versions are decided in Journey', v0.catalog === newest && v0.checkout === manifest.checkout.latest && v0.nav === 0 && !(await visitor.$('#view-admin')), JSON.stringify(v0));
    check('micro frontends: with no rules nothing is added to the backend calls', visitor.apiCalls.length > 0 && visitor.apiCalls.every((h) => h === null), JSON.stringify(visitor.apiCalls));
    await visitor.close();

    // channels: a green channel of the catalog's configuration carries a request header for the backend (and a bad one is refused)
    const greenDoc = { journey: { requestHeaders: { 'X-Release': 'green' } }, cart: { maxItems: 10 } };
    const saved = await asJson(await api(adminTok, 'POST', `/v1/app-config/catalog/versions?channel=green&environment=${ENVIRONMENT}`, { doc: greenDoc, note: 'the green backend', activate: true }));
    const badHeader = await api(adminTok, 'POST', `/v1/app-config/catalog/versions?channel=green&environment=${ENVIRONMENT}`, { doc: { journey: { requestHeaders: { Authorization: 'Bearer x' } } } });
    const channels = await (await api(adminTok, 'GET', `/v1/app-config/channels?app=catalog&environment=${ENVIRONMENT}`)).json();
    const asUser = await api(jwt('Mfe.Other', []), 'POST', `/v1/app-config/catalog/versions?channel=green&environment=${ENVIRONMENT}`, { doc: greenDoc });
    check('channels: an admin saves a green configuration with a request header for the backend; a header that could carry credentials is refused, ordinary users cannot save', [200, 409].includes(saved.status) && badHeader.status === 400 && asUser.status === 403 && channels.channels?.[0] === 'stable' && channels.channels?.includes('green'), JSON.stringify([saved.status, badHeader.status, asUser.status, channels]));

    // rules: the default stays on the older version, one named user is sent to the newest on green. A change that gives people a new release waits.
    const rules = { default: { version: old }, users: { 'Mfe.Canary': { version: newest, channel: 'green' }, 'raj.new': { version: newest, channel: 'green' } } };
    const proposed = await asJson(await api(adminTok, 'PUT', rulesPath, { rules, note: 'try the new catalog on green' }));
    const waiting = await releaseFor('Mfe.Canary');
    check('rollout: a change that gives people a new release waits for approval: until then nobody is moved', proposed.status === 200 && proposed.body.activated === false && proposed.body.record?.pending?.by === 'admin' && waiting.channel === 'stable' && waiting.version === '', JSON.stringify([proposed.status, proposed.body.activated, waiting]));
    const nonAdmin = await api(jwt('Mfe.Other', []), 'GET', rulesPath);
    const approved = await asJson(await api(adminTok, 'POST', rulesPath + '/approve')); // one approval is enough while the policy says 1 (testing)
    const canaryNow = await settled('Mfe.Canary', { version: newest, channel: 'green' });
    const otherNow = await settled('Mfe.Other', { version: old, channel: 'stable' });
    check('rollout: only admins read the rules (403 otherwise); with the change approved Journey answers each person with their own release, and the answer never names anyone else', nonAdmin.status === 403 && approved.body.activated === true && canaryNow.reason === 'user' && otherNow.reason === 'default' && !JSON.stringify(canaryNow).includes('raj.new'), JSON.stringify([nonAdmin.status, approved.body.activated, canaryNow, otherNow]));

    const canary = await mfeLogin('MFE.CANARY'); // whatever the casing
    const cVer = await versionOf(canary, 'catalog');
    const cSort = await canary.$$eval('#sort', (e) => e.length); // only the newest catalog has the sort order
    const other = await mfeLogin('Mfe.Other');
    const oVer = await versionOf(other, 'catalog');
    const oSort = await other.$$eval('#sort', (e) => e.length);
    check('rollout: a named user (whatever the casing) gets the newer version on green while everyone else stays on the default', cVer === newest && cSort === 1 && oVer === old && oSort === 0, JSON.stringify({ cVer, cSort, oVer, oSort }));
    check('channels: on green the shop’s backend calls carry the channel’s header (X-Release: green) and for everyone else they do not', canary.apiCalls.length > 0 && canary.apiCalls.every((h) => h === 'green') && other.apiCalls.length > 0 && other.apiCalls.every((h) => h === null), JSON.stringify([canary.apiCalls, other.apiCalls]));
    const sessionOf = await canary.evaluate(() => sessionStorage.getItem('journey.session_id'));
    await canary.evaluate(() => window.journey.flush());
    let metas = [];
    for (let i = 0; i < 20 && !metas.some((m) => m.catalog_release_channel); i++) {
      await wait(500);
      const tl = await (await fetch(`${QUERY}/v1/sessions/${sessionOf}/timeline`, { headers: { Authorization: `Bearer ${adminTok}` } })).json().catch(() => ({}));
      metas = (tl.events ?? []).filter((e) => e.name === 'session.metadata').map((e) => e.attrs ?? {});
    }
    const rel = metas.find((m) => m.catalog_release_channel) ?? {};
    check('rollout: the session records which release it ran (catalog_release_version and catalog_release_channel in its metadata)', rel.catalog_release_channel === 'green' && rel.catalog_release_version === newest, JSON.stringify(metas));
    await canary.close();
    await other.close();

    // a person's answer is kept for its ttl: add a user, let them in once, then take them off the rule (a narrowing: at once on the server) and the same
    // browser keeps what it had until the cache runs out; a browser with no cache asks Journey and gets the default
    await apply({ default: { version: old }, users: { 'Mfe.Canary': { version: newest, channel: 'green' }, 'Mfe.Cache': { version: newest, channel: 'green' } } });
    await settled('Mfe.Cache', { channel: 'green' });
    const warm = await mfeLogin('Mfe.Cache'); // no cache yet: asks Journey, and keeps the answer
    const warmVer = await versionOf(warm, 'catalog');
    await warm.close();
    const removed = await asJson(await api(adminTok, 'PUT', rulesPath, { rules: { default: { version: old }, users: { 'Mfe.Canary': { version: newest, channel: 'green' } } } }));
    await settled('Mfe.Cache', { channel: 'stable' });
    const kept = await mfeLogin('Mfe.Cache', { keepCache: true }); // the same browser: its cached answer is still valid
    const keptVer = await versionOf(kept, 'catalog');
    await kept.close();
    const fresh = await mfeLogin('Mfe.Cache'); // no cache: asks Journey
    const freshVer = await versionOf(fresh, 'catalog');
    await fresh.close();
    check('rollout: removing a user is a narrowing and takes effect at once on the server; a browser keeps its answer for its ttl, and one that asks is back on the default', warmVer === newest && removed.body.activated === true && keptVer === newest && freshVer === old, JSON.stringify({ warmVer, activated: removed.body.activated, keptVer, freshVer }));

    // a percentage of everyone else, then lowering it is a narrowing; a version that was never built falls back to the newest built
    const pct = await apply({ default: { version: old }, percent: { value: 100, version: newest, channel: 'green' } });
    await settled('Mfe.Share', { reason: 'percent' });
    const share = await mfeLogin('Mfe.Share');
    const sVer = await versionOf(share, 'catalog');
    const sHeaders = [...share.apiCalls];
    await share.close();
    const lowered = await asJson(await api(adminTok, 'PUT', rulesPath, { rules: { default: { version: old }, percent: { value: 0, version: newest, channel: 'green' } } }));
    await settled('Mfe.Share', { reason: 'default' });
    const unbuilt = await apply({ default: { version: '9.9.9' } });
    await settled('Mfe.Share', { version: '9.9.9' });
    const lost = await mfeLogin('Mfe.Share');
    const lVer = await versionOf(lost, 'catalog');
    await lost.close();
    check('rollout: a percentage sends a share of everyone else to the new release, lowering it takes effect at once, and a version that was never built falls back to the newest built', pct.body.activated === true && sVer === newest && sHeaders.every((h) => h === 'green') && lowered.body.activated === true && lVer === newest, JSON.stringify({ pct: pct.status, sVer, lowered: lowered.body.activated, lVer }));

    // the two-person rule, and going back
    await api(adminTok, 'PUT', rulesPath + '/policy', { required: 2 });
    const mine = await asJson(await api(adminTok, 'PUT', rulesPath, { rules: { default: { version: old } } }));
    const selfOk = await asJson(await api(adminTok, 'POST', rulesPath + '/approve'));
    const dup = await api(adminTok, 'POST', rulesPath + '/approve');
    const otherOk = await asJson(await api(second, 'POST', rulesPath + '/approve'));
    const rolledBack = await asJson(await api(adminTok, 'POST', rulesPath + '/rollback'));
    check('rollout: with two people required the proposer’s own approval is not enough and the same person cannot approve twice; a second admin completes it; a rollback is immediate', mine.body.activated === false && selfOk.body.activated === false && dup.status === 409 && otherOk.body.activated === true && rolledBack.body.activated === true && rolledBack.body.record?.active?.default?.version === '9.9.9', JSON.stringify({ mine: mine.body.activated, self: selfOk.body.activated, dup: dup.status, other: otherOk.body.activated, back: rolledBack.body.record?.active?.default }));
    const hist = await (await api(adminTok, 'GET', rulesPath + '/history')).json();
    check('rollout: every step is in the history with who did it', ['rollout.propose', 'rollout.activate', 'rollout.rollback'].every((a) => (hist.history ?? []).some((h) => h.action === a)), JSON.stringify((hist.history ?? []).map((h) => h.action)));

    await reset();
    const after = await releaseFor('Mfe.Canary');
    check('rollout: the test puts the rules back (everyone on the newest, stable)', (await settled('Mfe.Canary', { reason: 'default', version: '' })).channel === 'stable' && after !== undefined, JSON.stringify(after));
    check('micro frontends: no page errors while loading, switching and unloading them', mfeErrors.length === 0, mfeErrors.join('|'));
  }

  // ---- Journey UI sign-in: a username only (the demo auth service signs the token), admin may change settings ----
  {
    const claimsOf = (pg) => pg.evaluate(() => { try { return JSON.parse(atob(sessionStorage.getItem('journey.ui.token').split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); } catch { return null; } });
    const signInUi = async (name) => {
      const pg = await browser.newPage();
      await pg.setViewport({ width: 1300, height: 800 });
      await pg.goto(`${UI}/`, { waitUntil: 'domcontentloaded', timeout: 90000 });
      await pg.waitForSelector('#username', { timeout: 20000 });
      await pg.type('#username', name);
      await pg.click('form button[type=submit]');
      return pg;
    };
    const lg = await browser.newPage();
    await lg.goto(`${UI}/`, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await lg.waitForSelector('#username', { timeout: 20000 });
    check('Journey sign-in asks for a username only (no token box), Sign in is off until a name is typed', !(await lg.$('textarea')) && (await lg.$eval('form button[type=submit]', (b) => b.disabled)));
    await lg.type('#username', 'bad name!');
    await lg.click('form button[type=submit]');
    await lg.waitForSelector('[role=alert]', { timeout: 10000 }).catch(() => {});
    check('Journey sign-in: a name with a space is refused with a message, still signed out', /username/i.test(await lg.$eval('[role=alert]', (e) => e.textContent).catch(() => '')) && (await claimsOf(lg)) === null);
    await lg.close();

    const nu = await signInUi('ui.viewer');
    await nu.waitForSelector('.sidebar', { timeout: 20000 });
    const c1 = await claimsOf(nu);
    check('Journey sign-in as an ordinary user: signed in, named in the menu, no admin claim', c1?.preferred_username === 'ui.viewer' && !c1.journey_admin && /ui\.viewer/.test(await nu.$eval('.side-foot', (e) => e.textContent)), JSON.stringify(c1));
    await nu.goto(`${UI}/#/configuration`, { waitUntil: 'domcontentloaded' });
    await nu.waitForFunction(() => /Only admins/.test(document.body.innerText), { timeout: 20000 }).catch(() => {});
    check('ordinary user sees the lock note on Journey configuration', /Only admins/.test(await nu.$eval('body', (b) => b.innerText)));
    await nu.evaluate(() => document.querySelector('.side-foot button').click());
    await nu.waitForSelector('[role=menuitem]', { timeout: 5000 }).catch(() => {});
    await nu.evaluate(() => [...document.querySelectorAll('[role=menuitem]')].find((m) => m.textContent === 'Sign out')?.click());
    await nu.waitForSelector('#username', { timeout: 10000 }).catch(() => {});
    check('signing out returns to the username form and clears the token', !!(await nu.$('#username')) && (await claimsOf(nu)) === null);
    await nu.close();

    const au = await signInUi('admin');
    await au.waitForSelector('.sidebar', { timeout: 20000 });
    const c2 = await claimsOf(au);
    check('Journey sign-in as admin: the token carries journey_admin and lasts hours', c2?.journey_admin === true && c2.exp - Date.now() / 1000 > 7 * 3600, JSON.stringify(c2));
    await au.goto(`${UI}/#/configuration`, { waitUntil: 'domcontentloaded' });
    await au.waitForFunction(() => document.querySelector('h1'), { timeout: 20000 }).catch(() => {});
    await wait(1500);
    check('admin does not see the lock note on Journey configuration', !/Only admins/.test(await au.$eval('body', (b) => b.innerText)));
    await au.close();
  }

  // ---- Journey configuration: the Session capture switch (always put back on at the end) ----
  const INGEST = 'http://127.0.0.1:8080';
  const adminTok2 = jwt('admin', ['*'], true);
  const setCap = (tok, enabled, suite = 'maple-market') => fetch(`${QUERY}/v1/settings/capture/${suite}`, { method: 'PUT', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }) });
  const getCap = async (tok) => (await fetch(`${QUERY}/v1/settings/capture`, { headers: { Authorization: `Bearer ${tok}` } })).json();
  const probe = (sess) => fetch(`${INGEST}/v1/events`, { method: 'POST', headers: { Authorization: `Bearer ${userTok}`, 'X-Journey-Key': 'key-shell', 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: sess, events: [{ type: 'ui', name: 'cfg.probe', ts: Date.now() }] }) });
  const demoVisit = async (user) => {
    const dp = await browser.newPage();
    await dp.goto(`${DEMO}/?token=${jwt(user, ['shell', 'catalog', 'checkout'])}`, { waitUntil: 'networkidle0' });
    await dp.waitForSelector('[data-testid="add-p1"]');
    await wait(3500); // the SDK asks ingest whether capture is on
    await dp.click('[data-testid="add-p1"]');
    await wait(4500); // past the flush interval
    const recording = await dp.evaluate(() => window.journey?.isRecording?.());
    await dp.close();
    return recording;
  };
  const sessionsOf = async (user) => (await api(`/v1/sessions?username=${encodeURIComponent(user.toLowerCase())}`, userTok)).body?.sessions ?? [];
  try {
    const initial = await getCap(userTok);
    check('API /v1/settings/capture lists Maple Market (on by default) and tells a normal user they cannot edit', initial.suites?.some((x) => x.suite === 'maple-market' && x.enabled === true) && initial.canEdit === false, JSON.stringify(initial));
    const nope = await fetch(`${QUERY}/v1/settings/capture/nope`, { method: 'PUT', headers: { Authorization: `Bearer ${adminTok2}`, 'Content-Type': 'application/json' }, body: '{"enabled":false}' });
    check('API a normal user cannot switch capture (403) and an unknown app is 404', (await setCap(userTok, false)).status === 403 && nope.status === 404 && (await getCap(userTok)).suites.find((x) => x.suite === 'maple-market').enabled === true);
    const off = await setCap(adminTok2, false);
    const offBody = await off.json();
    check('API an admin switches capture off for Maple Market, and it is saved with who and when', off.status === 200 && offBody.enabled === false && offBody.updatedBy === 'admin' && offBody.updatedAt > 0 && (await getCap(userTok)).suites.find((x) => x.suite === 'maple-market').enabled === false, JSON.stringify(offBody));
    await wait(3500); // ingest reads the published setting every 2 s in this stack
    const cfgOff = await (await fetch(`${INGEST}/v1/config`, { headers: { 'X-Journey-Key': 'key-shell' } })).json();
    const probeOff = await probe(`cfgoff${Date.now()}`);
    const probeOffBody = await probeOff.json();
    check('ingest stops collecting: its config says off, and an event from the app is answered as paused (202, nothing accepted)', cfgOff.capture === false && probeOff.status === 202 && probeOff.headers.get('x-journey-capture') === 'off' && probeOffBody.accepted === 0, JSON.stringify([cfgOff, probeOffBody]));
    const recordingOff = await demoVisit('Paused.User');
    await wait(1500);
    check('the Maple Market demo app records nothing while capture is off, and its SDK has stopped recording', recordingOff === false && (await sessionsOf('Paused.User')).length === 0, `recording=${recordingOff} sessions=${(await sessionsOf('Paused.User')).length}`);

    await ui.evaluate(() => { location.hash = '#/configuration'; });
    await ui.waitForSelector('input[role=switch]', { timeout: 20000 }).catch(() => {});
    const cfgText = await ui.$eval('body', (b) => b.innerText);
    check('UI Journey configuration (under Administration) shows the Session capture switch with capture off, and the menu item is live', /Journey Configuration/.test(cfgText) && /Capture off/.test(cfgText) && (await ui.$eval('input[role=switch]', (i) => i.checked)) === false && (await ui.$eval('nav[aria-label="Main"] a[aria-current=page]', (e) => e.textContent)) === 'Journey Configuration' && /administration/i.test(await ui.$eval('nav[aria-label="Main"]', (n) => n.textContent)), cfgText.slice(0, 200));
    const mainText = await ui.$eval('#main', (m) => m.innerText);
    check('UI Journey configuration is common to every app: one Session capture switch, no single app named', /every app on the platform/.test(mainText) && !/Maple Market|Northwind|Contoso|Fabrikam|No access to this application/.test(mainText) && (await ui.$$('input[role=switch][aria-label^="Session capture"]')).length === 1 && (await ui.$$('input[role=switch][aria-label*="become issues"]')).length === 3, mainText.slice(0, 300));
    await ui.screenshot({ path: `${SHOTS}/journey-ui-configuration.png`, fullPage: true });
    await ui.click('input[role=switch]');
    await ui.waitForFunction(() => /Capturing/.test(document.body.innerText) && document.querySelector('input[role=switch]')?.checked === true, { timeout: 20000 }).catch(() => {});
    check('UI turning capture back on needs no confirmation, and is saved', (await getCap(userTok)).suites.find((x) => x.suite === 'maple-market').enabled === true && /Session capture is on for all apps/.test(await ui.$eval('body', (b) => b.innerText)));
    await wait(3500);
    const probeOn = await probe(`cfgon${Date.now()}`);
    const probeOnBody = await probeOn.json();
    check('ingest collects again once capture is back on', probeOn.status === 202 && probeOn.headers.get('x-journey-capture') === 'on' && probeOnBody.accepted === 1, JSON.stringify(probeOnBody));
    const recordingOn = await demoVisit('Resumed.User');
    let resumed = [];
    for (let i = 0; i < 30 && resumed.length === 0; i++) { resumed = await sessionsOf('Resumed.User'); if (resumed.length === 0) await wait(1000); }
    check('the Maple Market demo app is recorded again after capture is switched back on', recordingOn === true && resumed.length >= 1, `recording=${recordingOn} sessions=${resumed.length}`);
    await ui.click('input[role=switch]');
    await ui.waitForSelector('[role=alertdialog]', { timeout: 5000 }).catch(() => {});
    const confirmText = await ui.$eval('[role=alertdialog]', (d) => d.innerText).catch(() => '');
    check('UI asks before turning capture off, and Cancel leaves it on', /Stop capturing sessions for all apps/.test(confirmText) && (await ui.$eval('input[role=switch]', (i) => i.checked)) === true);
    await ui.evaluate(() => [...document.querySelectorAll('[role=alertdialog] button')].find((b) => b.textContent === 'Cancel').click());
    await wait(300);
    check('UI Cancel closes the question and capture stays on', (await ui.$$('[role=alertdialog]')).length === 0 && (await getCap(userTok)).suites.find((x) => x.suite === 'maple-market').enabled === true);

    // ---- the Error capture switches: stop one kind of error, keep everything else (always put back on at the end) ----
    const getErr = async (tok) => (await fetch(`${QUERY}/v1/settings/errors`, { headers: { Authorization: `Bearer ${tok}` } })).json();
    const sendErr = (tok, suite, body) => fetch(`${QUERY}/v1/settings/errors/${suite}`, { method: 'PUT', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const errEvents = async (sess) => (await (await fetch(`${INGEST}/v1/events`, { method: 'POST', headers: { Authorization: `Bearer ${userTok}`, 'X-Journey-Key': 'key-shell', 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: sess, events: [
      { type: 'error', name: 'js.error', severity: 'error', ts: Date.now(), attrs: { message: 'boom' } },
      { type: 'ui', name: 'http.request', severity: 'error', ts: Date.now(), attrs: { url: '/api/x', status: 503 } },
      { type: 'ui', name: 'click', ts: Date.now() }] }) })).json()).accepted;
    const errInitial = await getErr(userTok);
    check('API /v1/settings/errors lists Maple Market with every kind of error captured, and tells a normal user they cannot edit', errInitial.suites?.some((x) => x.suite === 'maple-market' && x.javascript && x.api && x.backend) && errInitial.canEdit === false, JSON.stringify(errInitial));
    check('API a normal user cannot stop a kind of error (403), an unknown app is 404 and an empty or unknown body is 400', (await sendErr(userTok, 'maple-market', { javascript: false })).status === 403 && (await sendErr(adminTok2, 'nope', { javascript: false })).status === 404 && (await sendErr(adminTok2, 'maple-market', {})).status === 400 && (await sendErr(adminTok2, 'maple-market', { everything: false })).status === 400);
    const errOff = await sendErr(adminTok2, 'maple-market', { javascript: false });
    const errOffBody = await errOff.json();
    check('API an admin stops JavaScript errors only: saved with who and when, API and Backend errors still captured', errOff.status === 200 && errOffBody.javascript === false && errOffBody.api === true && errOffBody.backend === true && errOffBody.updatedBy === 'admin', JSON.stringify(errOffBody));
    await wait(3500); // ingest reads the published setting every 2 s in this stack
    const acceptedOff = await errEvents(`errcapoff${Date.now()}`);
    check('ingest does not collect the stopped kind: of a script error, a failed API call and a click, only the last two are accepted', acceptedOff === 2, `accepted=${acceptedOff}`);
    await sendErr(adminTok2, 'maple-market', { api: false });
    await wait(3500);
    const acceptedTwo = await errEvents(`errcaptwo${Date.now()}`);
    check('stopping API call errors too leaves only the click', acceptedTwo === 1, `accepted=${acceptedTwo}`);
    check('session capture itself is still on while error kinds are stopped', (await getCap(userTok)).suites.find((x) => x.suite === 'maple-market').enabled === true);
    await ui.evaluate(() => { location.hash = '#/configuration'; location.reload(); }); // a fresh load: the page was already open before the settings changed
    await ui.waitForSelector('input[role=switch][aria-label^="Capture "]', { timeout: 20000 }).catch(() => {});
    const errUi = await ui.evaluate(() => ({ labels: [...document.querySelectorAll('input[role=switch][aria-label^="Capture "]')].map((i) => i.getAttribute('aria-label') + ':' + i.checked), text: document.querySelector('[aria-labelledby=cfg-capture]')?.innerText ?? '' }));
    check('UI Journey configuration has one Capture section with an Errors part: JavaScript, API call and Backend switches showing what is stopped', errUi.labels.join('|') === 'Capture JavaScript errors for all apps:false|Capture API call errors for all apps:false|Capture Backend errors for all apps:true' && /Not captured/.test(errUi.text), JSON.stringify(errUi));
    await ui.evaluate(() => document.querySelector('input[role=switch][aria-label="Capture JavaScript errors for all apps"]').click());
    await wait(1500);
    check('UI turning a stopped kind back on needs no question, and is saved', (await getErr(userTok)).suites.find((x) => x.suite === 'maple-market').javascript === true);
    await ui.evaluate(() => document.querySelector('input[role=switch][aria-label="Capture Backend errors for all apps"]').click());
    await ui.waitForSelector('[role=alertdialog][aria-label^="Stop capturing Backend errors"]', { timeout: 5000 }).catch(() => {});
    const errConfirm = await ui.$eval('[role=alertdialog]', (d) => d.innerText).catch(() => '');
    await ui.evaluate(() => [...document.querySelectorAll('[role=alertdialog] button')].find((b) => b.textContent === 'Cancel').click());
    await wait(300);
    check('UI asks before stopping Backend errors, and Cancel leaves them captured', /Stop capturing Backend errors for all apps/.test(errConfirm) && (await getErr(userTok)).suites.find((x) => x.suite === 'maple-market').backend === true);
    await ui.screenshot({ path: `${SHOTS}/journey-ui-error-capture.png`, fullPage: true });
    await sendErr(adminTok2, 'maple-market', { javascript: true, api: true, backend: true });
    await wait(3500);
    const acceptedAll = await errEvents(`errcapall${Date.now()}`);
    check('ingest collects every kind again once they are switched back on', acceptedAll === 3, `accepted=${acceptedAll}`);
  } finally {
    await setCap(adminTok2, true).catch(() => {}); // never leave capture switched off
    await fetch(`${QUERY}/v1/settings/errors/maple-market`, { method: 'PUT', headers: { Authorization: `Bearer ${adminTok2}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ javascript: true, api: true, backend: true }) }).catch(() => {}); // nor any kind of error
  }
} finally { await browser.close(); }
console.log(`\npassed=${pass} failed=${fail}`);
process.exit(fail ? 1 : 0);
