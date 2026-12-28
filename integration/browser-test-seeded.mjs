// Real-browser checks for the Issues, Performance, Releases, Flags, Experiment and Layers pages, on the SEEDED demo data (they need errors of all three kinds, three
// releases and sessions left open across a deploy): SEED=1 ./stack.sh (or ./stack.sh, then node seed.mjs), then node browser-test-seeded.mjs. The main browser-test.mjs
// expects a fresh stack instead (it counts what it records itself), so the two are run on different data.
import puppeteer from 'puppeteer-core';
import crypto from 'node:crypto';
import fs from 'node:fs';
const CHROME = process.env.CHROME_PATH || ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => fs.existsSync(p));
if (!CHROME) throw new Error('Chrome not found: install Google Chrome or set CHROME_PATH=/path/to/chrome');

const SECRET = 'dev-secret', QUERY = 'http://127.0.0.1:8081', UI = 'http://127.0.0.1:5173';
const SHOTS = process.env.SHOTS ?? '/tmp';
const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
function jwt(user, apps, admin = false) {
  const h = b64({ alg: 'HS256', typ: 'JWT' }), p = b64({ sub: user, preferred_username: user, exp: Math.floor(Date.now() / 1000) + 3600, journey_apps: apps, journey_admin: admin });
  return `${h}.${p}.${crypto.createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url')}`;
}
let pass = 0, fail = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ' :: ' + extra}`); ok ? pass++ : fail++; };
const PROD = 'shell:production,catalog:production,checkout:production'; // the environment a page shows until someone picks another
const api = async (path, token) => { const r = await fetch(QUERY + path, { headers: { Authorization: `Bearer ${token}` } }); return { status: r.status, body: await r.json().catch(() => null) }; };
const userTok = jwt('Jane.Doe', ['shell', 'catalog', 'checkout']);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] });
try {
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
  // The micro app picked in the menu is kept in the browser, and a link that names one (?app=checkout) moves it. Start every page from "all micro apps" with a fresh load.
  const gotoRaw = ui.goto.bind(ui);
  ui.goto = async (url, opts) => {
    await gotoRaw(UI + '/robots.txt', { waitUntil: 'domcontentloaded' }).catch(() => {});
    await ui.evaluate(() => { localStorage.removeItem('journey.microapp'); localStorage.removeItem('journey.env'); }).catch(() => {});
    return gotoRaw(url, opts);
  };
  const send = async (method, path, tok, body) => { const r = await fetch(QUERY + path, { method, headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json().catch(() => null) }; };
  const issuesAll = await api('/v1/issues?state=all&from=' + (Date.now() - 30 * 86400000) + '&to=' + Date.now(), userTok);
  const iss = issuesAll.body?.issues ?? [];
  check('API /v1/issues lists numbered issues of the three kinds, with open and closed counts', issuesAll.status === 200 && iss.length >= 3 && iss.every((i) => i.number > 0 && ['javascript', 'api', 'backend'].includes(i.source) && ['open', 'closed'].includes(i.state) && i.occurrences > 0) && new Set(iss.map((i) => i.number)).size === iss.length && issuesAll.body.counts.open + issuesAll.body.counts.closed === iss.length, JSON.stringify(issuesAll.body?.counts));
  const claimsOnlyIssues = await api('/v1/issues?state=all&from=' + (Date.now() - 30 * 86400000) + '&to=' + Date.now(), jwt('claims.only', ['claims']));
  check('API /v1/issues shows an app only to people with detail access to it', claimsOnlyIssues.status === 200 && claimsOnlyIssues.body.issues.length === 0, JSON.stringify(claimsOnlyIssues.body?.counts));
  const first = iss.find((i) => i.source === 'javascript' && i.app === 'catalog') ?? iss[0];
  const issDetail = await api(`/v1/issues/${first.number}?from=${Date.now() - 30 * 86400000}&to=${Date.now()}`, userTok);
  check('API /v1/issues/{number} gives the chart, the latest events with their sessions, and the releases', issDetail.status === 200 && issDetail.body.issue.number === first.number && issDetail.body.buckets.length >= 28 && issDetail.body.recent.length >= 1 && issDetail.body.recent.every((o) => o.sessionId) && issDetail.body.releases.length >= 1, JSON.stringify(issDetail.body?.releases));
  check('API an issue of an app the caller cannot see is 404, and cannot be closed either', (await api(`/v1/issues/${first.number}`, jwt('claims.only', ['claims']))).status === 404 && (await send('PUT', `/v1/issues/${first.number}/state`, jwt('claims.only', ['claims']), { state: 'closed' })).status === 404);
  const closedRes = await send('PUT', `/v1/issues/${first.number}/state`, userTok, { state: 'closed' });
  const afterClose = await api('/v1/issues?state=closed&from=' + (Date.now() - 30 * 86400000) + '&to=' + Date.now(), userTok);
  const reopenRes = await send('PUT', `/v1/issues/${first.number}/state`, userTok, { state: 'open' });
  check('API closing an issue moves it to the closed list, and reopening brings it back', closedRes.status === 200 && afterClose.body.issues.some((i) => i.number === first.number && i.state === 'closed') && reopenRes.status === 200 && (await api(`/v1/issues/${first.number}`, userTok)).body.issue.state === 'open', JSON.stringify([closedRes.body, reopenRes.body]));
  const ignRes = await send('PUT', `/v1/issues/${first.number}/state`, userTok, { state: 'ignored' });
  const ignList = await api('/v1/issues?state=ignored&from=' + (Date.now() - 30 * 86400000) + '&to=' + Date.now(), userTok);
  const openAfterIgnore = await api('/v1/issues?state=open&from=' + (Date.now() - 30 * 86400000) + '&to=' + Date.now(), userTok);
  const ignReopen = await send('PUT', `/v1/issues/${first.number}/state`, userTok, { state: 'open' });
  check('API ignoring an issue moves it to the ignored list (with its own count) and out of the open one, and reopening brings it back', ignRes.status === 200 && ignList.body.issues.some((i) => i.number === first.number && i.state === 'ignored' && i.ignoredBy === 'Jane.Doe') && ignList.body.counts.ignored >= 1 && !openAfterIgnore.body.issues.some((i) => i.number === first.number) && openAfterIgnore.body.counts.ignored >= 1 && ignReopen.status === 200 && (await api(`/v1/issues/${first.number}`, userTok)).body.issue.state === 'open', JSON.stringify([ignRes.body, ignList.body?.counts]));
  check('API closing an issue needs a valid state', (await send('PUT', `/v1/issues/${first.number}/state`, userTok, { state: 'done' })).status === 400);
  const isSet = await api('/v1/settings/issues', userTok);
  check('API /v1/settings/issues shows which kinds of error become issues (all on to start), and only admins change it', isSet.status === 200 && isSet.body.suites.some((x) => x.suite === 'maple-market' && x.javascript && x.api && x.backend) && isSet.body.canEdit === false && (await send('PUT', '/v1/settings/issues/maple-market', userTok, { api: false })).status === 403);
  const t30 = Date.now();
  const perfApi = await api(`/v1/performance?from=${t30 - 29 * 86400000}&to=${t30}&bucket=day`, userTok);
  check('API /v1/performance gives totals, a point for every day, the releases deployed in the period and every release with its numbers', perfApi.status === 200 && perfApi.body.totals.sessions > 0 && perfApi.body.series.length >= 30 && perfApi.body.byRelease.length >= 2 && perfApi.body.releases.length >= 1 && perfApi.body.byRelease.every((r) => r.release && r.firstSeen > 0 && r.sessions > 0), JSON.stringify([perfApi.body?.series?.length, perfApi.body?.byRelease?.map((r) => r.release)]));
  const byRel = Object.fromEntries((perfApi.body?.byRelease ?? []).map((r) => [r.release, r]));
  check('API /v1/performance shows 2.4.1 slower and flakier than 2.4.0, and 2.4.2 better than 2.4.1 (the seeded story)', !!byRel['2.4.0'] && !!byRel['2.4.1'] && !!byRel['2.4.2'] && byRel['2.4.1'].loadP95 > byRel['2.4.0'].loadP95 && byRel['2.4.1'].apiErrors / byRel['2.4.1'].apiCalls > byRel['2.4.0'].apiErrors / byRel['2.4.0'].apiCalls && byRel['2.4.2'].loadP95 < byRel['2.4.1'].loadP95 && byRel['2.4.2'].serverP95 < byRel['2.4.1'].serverP95, JSON.stringify(Object.values(byRel).map((r) => [r.release, r.loadP95, r.serverP95])));
  const apps = Object.fromEntries((perfApi.body?.byApp ?? []).map((a) => [a.app, a]));
  check('API /v1/performance lists every micro app side by side (byApp), each with sessions and timings', ['shell', 'catalog', 'checkout'].every((a) => apps[a]?.sessions > 0) && Object.values(apps).some((a) => a.lcpP75 > 0 && a.apiCalls > 0), JSON.stringify(Object.values(apps).map((a) => [a.app, a.sessions, a.lcpP75])));
  const perfOne = await api(`/v1/performance?from=${t30 - 29 * 86400000}&to=${t30}&bucket=day&app=checkout`, userTok);
  check('API /v1/performance?app= narrows the totals and the series to that micro app, and byApp still lists them all', perfOne.status === 200 && perfOne.body.totals.sessions > 0 && perfOne.body.totals.sessions < perfApi.body.totals.sessions && perfOne.body.totals.sessions === apps.checkout?.sessions && perfOne.body.byApp.length === perfApi.body.byApp.length, JSON.stringify([perfOne.body?.totals?.sessions, perfApi.body?.totals?.sessions, apps.checkout?.sessions]));
  // ---- Sessions: a page at a time, and filtered by what a session has ----
  const sFrom = t30 - 29 * 86400000;
  const sess = (qs) => api(`/v1/sessions?from=${sFrom}&to=${t30}&${qs}`, userTok);
  const s1 = await sess('limit=10');
  const s2 = s1.body?.nextCursor ? await sess(`limit=10&cursor=${encodeURIComponent(s1.body.nextCursor)}`) : undefined;
  const ids1 = (s1.body?.sessions ?? []).map((x) => x.sessionId);
  const ids2 = (s2?.body?.sessions ?? []).map((x) => x.sessionId);
  check('API /v1/sessions gives ten sessions and a nextCursor, and the cursor gives the next ten (older, none twice)', s1.status === 200 && ids1.length === 10 && !!s1.body.nextCursor && ids2.length === 10 && ids2.every((id) => !ids1.includes(id)) && s2.body.sessions[0].startedAt <= s1.body.sessions[9].startedAt && s1.body.sessions.every((x, i, a) => i === 0 || a[i - 1].startedAt >= x.startedAt), JSON.stringify([ids1.length, ids2.length]));
  check('API /v1/sessions refuses an unknown filter name and a bad cursor (400)', (await sess('has=everything')).status === 400 && (await sess('cursor=%21%21')).status === 400);
  const hasErr = await sess('limit=100&has=errors');
  const hasFb = await sess('limit=100&has=feedback');
  const hasRage = await sess('limit=100&has=rage');
  const hasClicks = await sess('limit=100&has=clicks');
  check('API /v1/sessions?has= keeps only sessions that have errors, feedback, rage clicks or page clicks', hasErr.body.sessions.length > 0 && hasErr.body.sessions.every((x) => x.errorCount > 0) && hasFb.body.sessions.length > 0 && hasFb.body.sessions.every((x) => x.feedback?.score >= 0) && hasRage.body.sessions.length > 0 && hasRage.body.sessions.every((x) => x.stats?.rageClicks > 0) && hasClicks.body.sessions.length > 0 && hasClicks.body.sessions.every((x) => x.stats?.clicks > 0), JSON.stringify([hasErr.body?.sessions?.length, hasFb.body?.sessions?.length, hasRage.body?.sessions?.length, hasClicks.body?.sessions?.length]));
  const hasAnd = await sess('limit=100&has=errors,rage,feedback');
  const hasTwo = await sess('limit=100&has=errors,rage');
  check('API /v1/sessions?has= with several names needs every one (AND): each session has all of them, and more names never give more sessions', hasTwo.status === 200 && hasTwo.body.sessions.every((x) => x.errorCount > 0 && x.stats?.rageClicks > 0) && hasAnd.body.sessions.every((x) => x.errorCount > 0 && x.stats?.rageClicks > 0 && x.feedback) && hasAnd.body.sessions.length <= hasTwo.body.sessions.length, JSON.stringify([hasAnd.body?.sessions?.length, hasTwo.body?.sessions?.length]));
  // a filtered page is full while there are matches, and walking the pages gives every match once
  const walk = async (qs) => { const ids = []; let cur = ''; for (let n = 0; n < 40; n++) { const r = await sess(`limit=10&${qs}${cur ? `&cursor=${encodeURIComponent(cur)}` : ''}`); ids.push(...r.body.sessions.map((x) => x.sessionId)); if (!r.body.nextCursor) break; cur = r.body.nextCursor; } return ids; };
  const fbWalked = await walk('has=feedback');
  check('API /v1/sessions?has=feedback walked ten at a time gives every match once, in the same order as one big page of a hundred', fbWalked.length === new Set(fbWalked).size && fbWalked.length >= hasFb.body.sessions.length && JSON.stringify(fbWalked.slice(0, hasFb.body.sessions.length)) === JSON.stringify(hasFb.body.sessions.map((x) => x.sessionId)) && (hasFb.body.nextCursor ? fbWalked.length > 100 : fbWalked.length === hasFb.body.sessions.length), JSON.stringify([fbWalked.length, hasFb.body?.sessions?.length]));
  // a release is a deployment of the whole site: picking one micro app must not make the release lines (and the deploy dates) disappear
  const relNames = (r) => (r ?? []).map((x) => x.release).join();
  const fbOne = await api(`/v1/feedback?from=${t30 - 29 * 86400000}&to=${t30}&bucket=day&app=checkout`, userTok);
  const fbAll = await api(`/v1/feedback?from=${t30 - 29 * 86400000}&to=${t30}&bucket=day`, userTok);
  check('API the deploy markers of Performance and Feedback are the same for one micro app as for all of them (a release is not tied to a micro app)', relNames(perfApi.body.releases) !== '' && relNames(perfOne.body.releases) === relNames(perfApi.body.releases) && perfOne.body.byRelease.every((r) => r.firstSeen > 0) && relNames(fbOne.body.releases) !== '' && relNames(fbOne.body.releases) === relNames(fbAll.body.releases), JSON.stringify([relNames(perfApi.body.releases), relNames(perfOne.body.releases), relNames(fbOne.body.releases), relNames(fbAll.body.releases)]));
  const pagesAll = await api(`/v1/pages?from=${t30 - 6 * 86400000}&to=${t30}`, userTok);
  const pagesOne = await api(`/v1/pages?from=${t30 - 6 * 86400000}&to=${t30}&app=checkout`, userTok);
  check('API /v1/pages?app= lists only the pages of that micro app (what the Pages and Heat maps pages ask for when one is picked in the menu)', pagesAll.status === 200 && pagesOne.status === 200 && new Set(pagesAll.body.pages.map((p) => p.app)).size > 1 && pagesOne.body.pages.length > 0 && pagesOne.body.pages.every((p) => p.app === 'checkout') && pagesOne.body.pages.length < pagesAll.body.pages.length, JSON.stringify([pagesAll.body?.pages?.map((p) => p.app + p.route), pagesOne.body?.pages?.map((p) => p.app + p.route)]));
  check('API /v1/performance rejects a missing, backwards or over-long period', (await api('/v1/performance', userTok)).status === 400 && (await api(`/v1/performance?from=${t30}&to=${t30 - 1}`, userTok)).status === 400 && (await api(`/v1/performance?from=${t30 - 40 * 86400000}&to=${t30}`, userTok)).status === 400);

  await ui.goto(`${UI}/#/issues`, { waitUntil: 'domcontentloaded' });
  await ui.waitForSelector('.iss-row', { timeout: 20000 }).catch(() => {});
  const issUi = await ui.evaluate(() => ({ rows: document.querySelectorAll('.iss-row').length, open: document.querySelector('.iss-tabs button.on')?.innerText, active: document.querySelector('nav[aria-label="Main"] a[aria-current=page]')?.textContent, labels: [...new Set([...document.querySelectorAll('.iss-row .label')].map((l) => l.textContent))].sort(), title: document.querySelector('h1')?.textContent, range: document.querySelector('[aria-label^="Time range:"] span')?.textContent.trim() }));
  check('UI Issues: a GitHub-style list of open issues with the Open and Closed tabs, kind labels, and the menu item is live', issUi.title === 'Issues' && issUi.rows >= 3 && /Open\s*\d+/.test(issUi.open) && issUi.active === 'Issues' && issUi.labels.join() === 'API call,Backend,JavaScript' && issUi.range === 'Past 30 days', JSON.stringify(issUi));
  await ui.screenshot({ path: `${SHOTS}/journey-ui-issues.png`, fullPage: true });
  await ui.select('select[aria-label="Kind of error"]', 'javascript');
  await ui.waitForFunction(() => /source=javascript/.test(location.hash) && [...document.querySelectorAll('.iss-row .label')].every((l) => l.textContent === 'JavaScript'), { timeout: 15000 }).catch(() => {});
  check('UI Issues: filtering by kind keeps only that kind, and the filter is in the address', /source=javascript/.test(await ui.evaluate(() => location.hash)) && (await ui.$$eval('.iss-row', (rs) => rs.length)) >= 1 && (await ui.$$eval('.iss-row .label', (ls) => ls.every((l) => l.textContent === 'JavaScript'))));
  await ui.goto(`${UI}/#/issues/${first.number}`, { waitUntil: 'domcontentloaded' });
  await ui.waitForSelector('.iss-h1', { timeout: 20000 }).catch(() => {});
  const issPage = await ui.evaluate(() => ({ h1: document.querySelector('.iss-h1')?.textContent, state: document.querySelector('.iss-state')?.innerText.trim(), bars: document.querySelectorAll('.iss-bar').length, sessionLinks: [...document.querySelectorAll('table.results a[href^="#/sessions/"]')].length, releases: [...document.querySelectorAll('section[aria-labelledby=iss-rel] tbody tr')].length }));
  check('UI Issue page: number and title, Open, a chart of events, the latest events linked to their sessions, and the releases', new RegExp(`#${first.number}$`).test(issPage.h1) && issPage.state === 'Open' && issPage.bars >= 7 && issPage.sessionLinks >= 1 && issPage.releases >= 1, JSON.stringify(issPage));
  await ui.screenshot({ path: `${SHOTS}/journey-ui-issue.png`, fullPage: true });
  const busiest = [...iss].sort((a, b) => b.occurrences - a.occurrences)[0];
  const evApi = await api(`/v1/issues/${busiest.number}?from=${Date.now() - 30 * 86400000}&to=${Date.now()}&env=${PROD}`, userTok);
  const evPage2 = await api(`/v1/issues/${busiest.number}/events?from=${Date.now() - 30 * 86400000}&to=${Date.now()}&offset=10&limit=10&env=${PROD}`, userTok);
  check('API /v1/issues/{number} gives 10 latest events and whether there are more, the deploys in the period, and /events pages through the rest', evApi.body.recent.length === 10 && evApi.body.recentMore === true && evApi.body.deploys.map((d) => d.release).join() === '2.4.1,2.4.2' && evPage2.status === 200 && evPage2.body.events.length >= 1 && evPage2.body.events[0].at <= evApi.body.recent[9].at && evPage2.body.events.every((e) => !evApi.body.recent.some((r) => r.sessionId === e.sessionId && r.at === e.at)), JSON.stringify([evApi.body.recent?.length, evApi.body.recentMore, evApi.body.deploys, evPage2.body?.events?.length]));
  await ui.goto(`${UI}/#/issues/${busiest.number}`, { waitUntil: 'domcontentloaded' });
  await ui.waitForSelector('.iss-h1', { timeout: 20000 }).catch(() => {});
  await ui.waitForFunction(() => document.querySelectorAll('section[aria-labelledby=iss-recent] tbody tr').length > 0, { timeout: 15000 }).catch(() => {});
  const evUi = await ui.evaluate(() => ({ marks: [...document.querySelectorAll('.wk-chart .pf-release text')].map((t) => t.textContent).join('+'), rows: document.querySelectorAll('section[aria-labelledby=iss-recent] tbody tr').length, more: [...document.querySelectorAll('button')].some((b) => b.textContent === 'Load more') }));
  await ui.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Load more')?.click());
  await ui.waitForFunction((n) => document.querySelectorAll('section[aria-labelledby=iss-recent] tbody tr').length > n, { timeout: 15000 }, evUi.rows).catch(() => {});
  const evUi2 = await ui.evaluate(() => ({ rows: document.querySelectorAll('section[aria-labelledby=iss-recent] tbody tr').length }));
  check('UI Issue page: the events chart marks 2.4.1 and 2.4.2 where they were deployed, and Latest events shows 10 with Load more adding the next ones', evUi.marks === '2.4.1+2.4.2' && evUi.rows === 10 && evUi.more && evUi2.rows > 10, JSON.stringify([evUi, evUi2]));
  await ui.goto(`${UI}/#/issues/${first.number}`, { waitUntil: 'domcontentloaded' });
  await ui.waitForSelector('.iss-h1', { timeout: 20000 }).catch(() => {});
  await ui.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Close issue').click());
  await ui.waitForFunction(() => /Closed/.test(document.querySelector('.iss-state')?.innerText ?? '') && [...document.querySelectorAll('button')].some((b) => b.textContent === 'Reopen issue'), { timeout: 15000 }).catch(() => {});
  const closedUi = await ui.evaluate(() => document.querySelector('.iss-state')?.innerText.trim());
  await ui.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Reopen issue')?.click());
  await ui.waitForFunction(() => /Open/.test(document.querySelector('.iss-state')?.innerText ?? ''), { timeout: 15000 }).catch(() => {});
  check('UI Issue page: Close issue closes it, and Reopen issue opens it again', closedUi === 'Closed' && (await ui.$eval('.iss-state', (e) => e.innerText.trim())) === 'Open', closedUi);

  await ui.goto(`${UI}/#/issues/${first.number}`, { waitUntil: 'domcontentloaded' });
  await ui.waitForSelector('.iss-h1', { timeout: 20000 }).catch(() => {});
  await ui.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Ignore issue')?.click());
  await ui.waitForFunction(() => /Ignored/.test(document.querySelector('.iss-state')?.innerText ?? ''), { timeout: 15000 }).catch(() => {});
  const ignUi = await ui.evaluate(() => ({ state: document.querySelector('.iss-state')?.innerText.trim(), reopen: [...document.querySelectorAll('button')].some((b) => b.textContent === 'Reopen issue') }));
  await ui.goto(`${UI}/#/issues?state=ignored`, { waitUntil: 'domcontentloaded' });
  await ui.waitForSelector('.iss-row', { timeout: 20000 }).catch(() => {});
  const tabs = await ui.evaluate(() => {
    const c = document.querySelector('.iss-tabs button .count');
    const cs = getComputedStyle(c);
    const lum = (rgb) => { const [r, g, b] = rgb.match(/\d+/g).slice(0, 3).map(Number).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
    return { tabs: [...document.querySelectorAll('.iss-tabs button')].map((b) => b.innerText.replace(/\s+/g, ' ').trim()).filter((t) => !/Clear/.test(t)), rows: document.querySelectorAll('.iss-row').length, contrast: [...document.querySelectorAll('.iss-tabs button .count')].map((c) => ratio(getComputedStyle(c).color, getComputedStyle(c).backgroundColor)) };
  });
  await ui.screenshot({ path: `${SHOTS}/journey-ui-issues-ignored.png`, fullPage: false });
  check('UI Issue page: Ignore issue ignores it, and the Ignored tab lists it with a count', ignUi.state === 'Ignored' && ignUi.reopen && tabs.rows >= 1 && /^Open \d+$/.test(tabs.tabs[0]) && /^Closed \d+$/.test(tabs.tabs[1]) && /^Ignored [1-9]\d*$/.test(tabs.tabs[2]), JSON.stringify([ignUi, tabs]));
  check('UI Issues: the counts beside Open, Closed and Ignored are legible (contrast at least 4.5 to 1)', tabs.contrast.length === 3 && tabs.contrast.every((r) => r >= 4.5), JSON.stringify(tabs.contrast));
  await ui.goto(`${UI}/#/issues/${first.number}`, { waitUntil: 'domcontentloaded' });
  await ui.waitForSelector('.iss-h1', { timeout: 20000 }).catch(() => {});
  await ui.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Reopen issue')?.click());
  await ui.waitForFunction(() => /Open/.test(document.querySelector('.iss-state')?.innerText ?? ''), { timeout: 15000 }).catch(() => {});

  await ui.goto(`${UI}/#/performance`, { waitUntil: 'domcontentloaded' });
  await ui.waitForSelector('.pf-chart svg', { timeout: 20000 }).catch(() => {});
  const perfUi = await ui.evaluate(() => ({
    title: document.querySelector('h1')?.textContent,
    active: document.querySelector('nav[aria-label="Main"] a[aria-current=page]')?.textContent,
    charts: document.querySelectorAll('.pf-chart svg.wk-chart').length,
    marks: [...document.querySelectorAll('.pf-chart')].map((c) => [...c.querySelectorAll('.pf-release text')].map((t) => t.textContent).join('+')),
    lines: document.querySelectorAll('.pf-chart .pf-line').length,
    rows: [...document.querySelectorAll('.pf-table tbody tr')].map((r) => r.querySelector('th').textContent + ':' + (r.querySelector('.badge')?.textContent ?? '')),
    tiles: [...document.querySelectorAll('[aria-label="Key numbers"] .tile span')].map((s) => s.textContent),
  }));
  check('UI Performance: key numbers, four charts with a dashed line and the version at each release deployed in the period, and the menu item is live', perfUi.title === 'Performance' && perfUi.active === 'Performance' && perfUi.charts === 4 && perfUi.marks.every((m) => m === '2.4.1+2.4.2') && perfUi.lines >= 8 && perfUi.tiles.includes('Page load p95') && perfUi.tiles.includes('API errors'), JSON.stringify(perfUi));
  check('UI Performance: the releases table sets 2.4.1 against 2.4.0 as a regression and 2.4.2 against 2.4.1 as an improvement', perfUi.rows.join() === '2.4.0:,2.4.1:Regression,2.4.2:Improvement', perfUi.rows.join());
  const byAppUi = await ui.evaluate(() => ({ rows: [...document.querySelectorAll('table[aria-label="Performance by micro app"] tbody th')].map((t) => t.textContent) }));
  await ui.evaluate(() => [...document.querySelectorAll('table[aria-label="Performance by micro app"] tbody button')].find((b) => b.textContent === 'checkout')?.click());
  await ui.waitForFunction(() => /Showing checkout only/.test(document.body.innerText), { timeout: 15000 }).catch(() => {});
  const pickedUi = await ui.evaluate(() => ({ shown: /Showing checkout only/.test(document.body.innerText), menu: document.querySelector('button[aria-label="App"]')?.innerText, rows: document.querySelectorAll('table[aria-label="Performance by micro app"]').length }));
  await ui.click('button[aria-label="App"]'); // back to all, so the next pages are not narrowed: choosing the app itself
  await ui.evaluate(() => [...document.querySelectorAll('#app-tree button')].find((b) => b.textContent === 'Maple Market')?.click());
  await ui.waitForSelector('table[aria-label="Performance by micro app"]', { timeout: 15000 }).catch(() => {});
  const backUi = await ui.evaluate(() => ({ table: !!document.querySelector('table[aria-label="Performance by micro app"]'), shown: /Showing .* only/.test(document.body.innerText) }));
  check('UI Performance: a By micro app table lists catalog, checkout and shell when all are shown; choosing a row shows only that micro app (the menu follows) and the comparison goes; choosing Maple Market brings it back', byAppUi.rows.join() === 'catalog,checkout,shell' && pickedUi.shown && /checkout/.test(pickedUi.menu ?? '') && pickedUi.rows === 0 && backUi.table && !backUi.shown, JSON.stringify([byAppUi, pickedUi, backUi]));
  await ui.screenshot({ path: `${SHOTS}/journey-ui-performance.png`, fullPage: true });
  await pickRange('Past 24 hours');
  await ui.waitForFunction(() => /range=24h/.test(location.hash) && document.querySelectorAll('.pf-chart .pf-s0 .pf-point').length >= 4, { timeout: 20000 }).catch(() => {});
  check('UI Performance: the past 24 hours is charted by the hour', (await ui.$$eval('.pf-chart', (cs) => cs.length)) === 4 && /by the hour/.test(await ui.$eval('body', (b) => b.innerText)));

  const tr = Date.now();
  const relApi = await api(`/v1/releases?from=${tr - 29 * 86400000}&to=${tr}&bucket=day&env=${PROD}`, userTok);
  const rb = relApi.body;
  check('API /v1/releases names the latest release and its deploy time, and lists every release newest first, outdated or latest', relApi.status === 200 && rb.latest === '2.4.2' && rb.deployedAt > 0 && rb.releases.map((r) => r.release).join() === '2.4.2,2.4.1,2.4.0' && rb.releases[0].status === 'latest' && rb.releases[1].status === 'outdated', JSON.stringify(rb?.releases?.map((r) => [r.release, r.status])));
  check('API /v1/releases gives sessions by release for every day, with the older release still present on the day the latest went out', rb.adoption.length >= 29 && rb.adoption.some((p) => p.byRelease['2.4.1'] > 0 && p.byRelease['2.4.2'] > 0), JSON.stringify(rb.adoption?.length));
  const old = rb.stragglers;
  check('API /v1/releases lists the sessions still on an older release after the latest went out, carried over the deploy or served the old build, with a pseudonymous user', old.sessions >= 5 && old.users >= 1 && old.list.every((x) => x.release !== '2.4.2' && x.lastSeen > rb.deployedAt && ['carried', 'served'].includes(x.kind) && x.userHash.length > 8 && x.events > 0) && old.list.some((x) => x.kind === 'carried'), JSON.stringify([old.sessions, old.users, old.list?.[0]]));
  const relNarrow = await api(`/v1/releases?from=${tr - 29 * 86400000}&to=${tr}&bucket=day`, jwt('claims.only', ['claims']));
  check('API /v1/releases keeps browser and device of a straggler to people with detail access to its app', relNarrow.status === 200 && relNarrow.body.stragglers.list.length >= 1 && relNarrow.body.stragglers.list.every((x) => !x.browser && !x.device) && old.list.some((x) => x.browser), '');
  check('API /v1/releases rejects a missing, backwards or over-long period', (await api('/v1/releases', userTok)).status === 400 && (await api(`/v1/releases?from=${tr}&to=${tr - 1}`, userTok)).status === 400 && (await api(`/v1/releases?from=${tr - 40 * 86400000}&to=${tr}`, userTok)).status === 400);
  await ui.goto(`${UI}/#/releases`, { waitUntil: 'domcontentloaded' });
  await ui.waitForSelector('.rel-bar', { timeout: 20000 }).catch(() => {});
  const relUi = await ui.evaluate(() => ({
    title: document.querySelector('h1')?.textContent,
    active: document.querySelector('nav[aria-label="Main"] a[aria-current=page]')?.textContent,
    bars: document.querySelectorAll('.rel-bar').length,
    colours: [...new Set([...document.querySelectorAll('.rel-bar')].map((b) => b.getAttribute('class').split(' ')[1]))].sort().join(),
    marks: [...document.querySelectorAll('.pf-release text')].map((t) => t.textContent).join('+'),
    releases: [...document.querySelectorAll('.rel-table tbody tr')].map((r) => r.querySelector('th').innerText.trim() + ':' + r.querySelector('.badge').innerText).join(),
    stragglers: [...document.querySelectorAll('section[aria-labelledby=rel-old] tbody tr')].length,
    kinds: [...new Set([...document.querySelectorAll('section[aria-labelledby=rel-old] tbody .badge')].map((b) => b.innerText))].sort().join('|'),
    links: document.querySelectorAll('section[aria-labelledby=rel-old] a[href^="#/sessions/"]').length,
    tiles: document.querySelector('[aria-label="Key numbers"]')?.innerText.replace(/\s+/g, ' '),
  }));
  check('UI Releases: the latest release, sessions stacked by release with a dashed line at each deploy, and the menu item is live', relUi.title === 'Releases' && relUi.active === 'Releases' && relUi.bars >= 20 && /rel-c0/.test(relUi.colours) && /rel-c1/.test(relUi.colours) && relUi.marks === '2.4.1+2.4.2' && /Latest release 2\.4\.2/.test(relUi.tiles), JSON.stringify(relUi));
  check('UI Releases: the table lists 2.4.2 as latest and the older ones as outdated', relUi.releases === '2.4.2:Latest,2.4.1:Outdated,2.4.0:Outdated', relUi.releases);
  check('UI Releases: the sessions still on an older release are listed with how they got there and a link to each session', relUi.stragglers >= 5 && relUi.links === relUi.stragglers && /Never reloaded|Served the old build/.test(relUi.kinds), JSON.stringify([relUi.stragglers, relUi.kinds, relUi.links]));
  await ui.screenshot({ path: `${SHOTS}/journey-ui-releases.png`, fullPage: true });
  const pageSize = await ui.evaluate(() => ({ rows: document.querySelectorAll('section[aria-labelledby=rel-old] tbody tr').length, text: document.querySelector('section[aria-labelledby=rel-old] .load-more')?.innerText.replace(/\s+/g, ' ') ?? '', more: [...document.querySelectorAll('section[aria-labelledby=rel-old] .load-more button')].map((b) => b.textContent) }));
  const total = old.list.length;
  let afterMore = pageSize.rows;
  if (total > 10) {
    await ui.evaluate(() => document.querySelector('section[aria-labelledby=rel-old] .load-more button')?.click());
    await wait(500);
    afterMore = await ui.evaluate(() => document.querySelectorAll('section[aria-labelledby=rel-old] tbody tr').length);
  }
  check('UI Releases: the sessions still on an older release are listed ten at a time, with a button for ten more', pageSize.rows === Math.min(10, total) && new RegExp(`Showing ${Math.min(10, total)} of ${old.sessions}`).test(pageSize.text) && (total <= 10 ? pageSize.more.length === 0 && afterMore === total : pageSize.more[0] === `Show ${Math.min(10, total - 10)} more` && afterMore === Math.min(20, total)), JSON.stringify([pageSize, total, afterMore]));
  // ---- Flags, Experiment and Layers (A/B testing). The seed made 5 flags, 2 layers and 5 experiments; the demo app uses place-order-button.
  const adminTokAb = jwt('admin', ['*'], true);
  const sendAb = async (method, path, tok, body) => { const r = await fetch(QUERY + path, { method, headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json().catch(() => null) }; };
  const flagsApi = await api('/v1/flags?app=checkout', userTok);
  check('API /v1/flags lists the flags of an app with their variants, the sessions shown each, and the experiment on each', flagsApi.status === 200 && flagsApi.body.canEdit === false && flagsApi.body.flags.map((f) => f.key).join() === 'free-shipping-banner,place-order-button' && flagsApi.body.flags.every((f) => f.variants.length === 2 && f.exposures.length === 2 && f.exposures.every((x) => x.sessions > 0)) && flagsApi.body.flags.find((f) => f.key === 'place-order-button').experiment?.id === 'order-button-test', JSON.stringify(flagsApi.body?.flags?.map((f) => [f.key, f.exposures])));
  const winner = await api('/v1/experiments/order-button-test', userTok);
  const wr = winner.body.results;
  check('API the order button experiment has a clear winner (green), a baseline, an improvement with its interval, and a healthy split', winner.status === 200 && winner.body.experiment.status === 'running' && wr.winner === 'green' && wr.baseline === 'control' && wr.enoughData && !wr.srm && wr.arms.find((a) => a.key === 'green').improvement > 0.2 && wr.arms.find((a) => a.key === 'green').low > 0 && wr.arms.find((a) => a.key === 'green').beatsBaseline > 0.95 && winner.body.daily.length >= 5, JSON.stringify(wr));
  const early = (await api('/v1/experiments/free-shipping-test', userTok)).body.results;
  const flat = (await api('/v1/experiments/recs-layout-test', userTok)).body.results;
  const ended = (await api('/v1/experiments/trust-badge-test', userTok)).body;
  const draft = (await api('/v1/experiments/search-box-test', userTok)).body;
  check('API the other experiments tell their stories: too early, no real difference between the arms (a winner by chance is possible, so the gap is checked), ended, and a draft with no results', !early.enoughData && !early.winner && flat.enoughData && Math.abs(flat.arms[0].rate - flat.arms[1].rate) < 0.06 && ended.experiment.status === 'ended' && ended.experiment.endedAt > ended.experiment.startedAt && draft.experiment.status === 'draft' && draft.results === undefined, JSON.stringify([early.enoughData, flat.arms.map((x) => x.rate), ended.experiment.status, draft.experiment.status]));
  const layersApi = (await api('/v1/layers?app=checkout', userTok)).body.layers[0];
  check('API the checkout layer holds two running experiments in separate slices that add up to 90% of it', layersApi.id === 'checkout-page' && layersApi.used === 90 && layersApi.experiments.length === 2 && layersApi.experiments[0].layerStart === 0 && layersApi.experiments[1].layerStart === 6000, JSON.stringify(layersApi));
  const cfgAb = await (await fetch('http://127.0.0.1:8080/v1/flags', { headers: { 'X-Journey-Key': 'key-checkout' } })).json();
  const liveOrder = cfgAb.flags.find((l) => l.flag.key === 'place-order-button');
  check('ingest serves the flags of the app of the key, with the running experiment and its slice of the layer, and none of another app', cfgAb.flags.length === 2 && liveOrder.experiment.id === 'order-button-test' && liveOrder.experiment.layer === 'checkout-page' && liveOrder.experiment.start === 0 && liveOrder.experiment.width === 6000 && !cfgAb.flags.some((l) => ['recs-layout', 'trust-badge', 'search-box'].includes(l.flag.key)), JSON.stringify(cfgAb.flags.map((l) => [l.flag.key, l.experiment])));
  check('API only admins change flags, experiments and layers (403 for others), and a flag under test keeps its variants (409)', (await sendAb('PUT', '/v1/flags/checkout/x-flag', userTok, { name: 'x' })).status === 403 && (await sendAb('POST', '/v1/experiments/search-box-test/start', userTok)).status === 403 && (await sendAb('PUT', '/v1/layers/checkout/x', userTok, { name: 'x' })).status === 403 && (await sendAb('PUT', '/v1/flags/checkout/place-order-button', adminTokAb, { name: 'Place order button', enabled: true, rollout: 100, default: 'control', variants: [{ key: 'control', weight: 10 }, { key: 'green', weight: 90 }] })).status === 409);
  check('API a draft cannot start while its flag is off, and a layer with live experiments cannot be deleted', (await sendAb('POST', '/v1/experiments/search-box-test/start', adminTokAb)).status === 409 && (await sendAb('DELETE', '/v1/layers/checkout/checkout-page', adminTokAb)).status === 409 && (await sendAb('DELETE', '/v1/flags/checkout/place-order-button', adminTokAb)).status === 409);

  await ui.goto(`${UI}/#/flags?app=checkout`, { waitUntil: 'domcontentloaded' });
  await ui.waitForSelector('.flags-table tbody tr', { timeout: 20000 }).catch(() => {});
  const flagsUi = await ui.evaluate(() => ({ title: document.querySelector('h1')?.textContent, active: document.querySelector('nav[aria-label="Main"] a[aria-current=page]')?.textContent, rows: [...document.querySelectorAll('.flags-table tbody tr')].map((r) => r.querySelector('th b').textContent + ':' + [...r.querySelectorAll('.chip')].map((c) => c.textContent).join('|')).join(), switches: document.querySelectorAll('.flags-table input[role=switch]').length, exp: [...document.querySelectorAll('.flags-table a[href^="#/experiments/"]')].map((a) => a.getAttribute('href')).join() }));
  check('UI Flags: the flags of the app with state and variants, no time range or session counts, a link to the experiment, switches for an admin, and the menu item is live', flagsUi.title === 'Feature Flag Management' && flagsUi.active === 'Feature Flags' && flagsUi.rows === 'Free shipping banner:off 50%|on 50%,Place order button:control 50%|green 50%' && flagsUi.switches === 2 && flagsUi.exp === '#/experiments/free-shipping-test,#/experiments/order-button-test', JSON.stringify(flagsUi));
  await ui.screenshot({ path: `${SHOTS}/journey-ui-flags.png`, fullPage: true });
  await ui.goto(`${UI}/#/experiments`, { waitUntil: 'domcontentloaded' });
  await ui.waitForSelector('.iss-row', { timeout: 20000 }).catch(() => {});
  const expUi = await ui.evaluate(() => ({ tabs: [...document.querySelectorAll('.iss-tabs button')].map((b) => b.innerText.replace(/\s+/g, ' ').trim()).join('|'), rows: document.querySelectorAll('.iss-row').length, active: document.querySelector('nav[aria-label="Main"] a[aria-current=page]')?.textContent, first: document.querySelector('.iss-row')?.innerText.replace(/\s+/g, ' ') }));
  check('UI Experiment: all experiments in tabs with counts (All 5, Running 3, Draft 1, Ended 1), each with its flag, goal and sessions', expUi.tabs === 'All 5|Running 3|Draft 1|Ended 1' && expUi.rows === 5 && expUi.active === 'Experiment' && /sessions/.test(expUi.first), JSON.stringify(expUi));
  await ui.goto(`${UI}/#/experiments/order-button-test`, { waitUntil: 'domcontentloaded' });
  await ui.waitForSelector('.ex-table tbody tr', { timeout: 20000 }).catch(() => {});
  const exUi = await ui.evaluate(() => ({ h1: document.querySelector('h1')?.innerText.replace(/\s+/g, ' '), verdict: document.querySelector('.verdict')?.innerText.replace(/\s+/g, ' '), rows: [...document.querySelectorAll('.ex-table tbody tr')].map((r) => r.querySelector('th').innerText.replace(/\s+/g, ' ').trim()).join('|'), lines: document.querySelectorAll('.wk-chart .pf-series').length, buttons: [...document.querySelectorAll('button')].map((b) => b.textContent).filter((t) => /End experiment|Rename/.test(t)).join() }));
  check('UI Experiment page: names green the winner with its probability, lists the variants with baseline and winner marked, draws the goal rate over time, and has End experiment for an admin', /Order button wording Running/.test(exUi.h1) && /green is the winner/.test(exUi.verdict) && /probability to be the best/.test(exUi.verdict) && /^control Baseline\|green Winner$/.test(exUi.rows) && exUi.lines === 2 && /End experiment/.test(exUi.buttons), JSON.stringify(exUi));
  await ui.screenshot({ path: `${SHOTS}/journey-ui-experiment.png`, fullPage: true });
  await ui.goto(`${UI}/#/layers?app=checkout`, { waitUntil: 'domcontentloaded' });
  await ui.waitForSelector('.alloc', { timeout: 20000 }).catch(() => {});
  const layersUi = await ui.evaluate(() => ({ cards: document.querySelectorAll('.layers-grid article').length, text: document.querySelector('.layers-grid article')?.innerText.replace(/\s+/g, ' '), segs: [...document.querySelectorAll('.alloc-seg')].map((x) => x.style.left + '/' + x.style.width).join(), active: document.querySelector('nav[aria-label="Main"] a[aria-current=page]')?.textContent }));
  check('UI Layers: the checkout layer shows 90% used in two separate slices, with its experiments', layersUi.cards === 1 && /90% used · 10% free/.test(layersUi.text) && layersUi.segs === '0%/60%,60%/30%' && /Order button wording/.test(layersUi.text) && /Free shipping banner/.test(layersUi.text) && layersUi.active === 'Layers', JSON.stringify(layersUi));
  await ui.screenshot({ path: `${SHOTS}/journey-ui-layers.png`, fullPage: true });

  // the real demo app: the SDK downloads the flags from ingest, decides this session's variant with the shared rule, shows it, and records the exposure
  const DEMO = 'http://127.0.0.1:5180';
  const fnv = (str) => { let h = 2166136261; for (const b of Buffer.from(str, 'utf8')) { h ^= b; h = Math.imul(h, 16777619) >>> 0; } return h >>> 0; };
  const bucketOf = (salt, sess) => fnv(`${salt}:${sess}`) % 10000;
  const expected = (sess) => {
    const x = liveOrder.experiment;
    if (bucketOf(`layer:${x.layer}`, sess) < x.start || bucketOf(`layer:${x.layer}`, sess) >= x.start + x.width) return { variant: 'control', exposed: false };
    const v = bucketOf(`var:place-order-button:${x.id}`, sess) / 10000 * 100;
    return { variant: v < 50 ? 'control' : 'green', exposed: true };
  };
  const seen = { exposed: 0, outside: 0, green: 0, control: 0 };
  let demoOk = true;
  let demoDetail = '';
  for (let i = 0; i < 6 && (seen.exposed < 2 || seen.outside < 1); i++) {
    const dp = await browser.newPage();
    const user = `Flag.Tester${Date.now()}${i}`;
    await dp.goto(`${DEMO}/?token=${jwt(user, ['shell', 'catalog', 'checkout'])}`, { waitUntil: 'networkidle0' });
    await dp.waitForSelector('[data-testid="add-p1"]');
    await dp.click('[data-testid="add-p1"]');
    await dp.click('#nav-checkout');
    await dp.waitForSelector('#go[data-variant]', { timeout: 10000 }).catch(() => {});
    const got = await dp.evaluate(() => ({ sid: sessionStorage.getItem('journey.session_id'), variant: document.getElementById('go')?.dataset.variant, text: document.getElementById('go')?.textContent }));
    const want = expected(got.sid);
    await wait(4500);
    const tl = await api(`/v1/sessions/${encodeURIComponent(got.sid)}/timeline?limit=200`, adminTokAb);
    const exposure = (tl.body?.events ?? []).filter((e) => e.name === 'flag.exposure' && e.attrs?.flag === 'place-order-button');
    const ok = got.variant === want.variant && (want.exposed ? exposure.length === 1 && exposure[0].attrs.variant === want.variant && exposure[0].attrs.experiment === 'order-button-test' : exposure.length === 0) && got.text === (got.variant === 'green' ? 'Complete purchase' : 'Place order');
    if (!ok) { demoOk = false; demoDetail = JSON.stringify([got, want, exposure.map((e) => e.attrs)]); }
    seen[want.exposed ? 'exposed' : 'outside']++;
    if (want.exposed) seen[want.variant]++;
    await dp.close();
  }
  check('the demo app shows each session the variant the shared rule gives it, records one exposure with the experiment id when the session is in the experiment and none when it is not', demoOk && seen.exposed >= 1, demoDetail || JSON.stringify(seen));
  // ---- release notes: a popover on the version in every chart, Read more for a long text, and admins edit them
  const LONGNOTE = 'Fixes the price lookup on the catalog page.\n\n' + Array.from({ length: 12 }, (_, i) => `- Change number ${i + 1}: something that took a few words to say.`).join('\n') + '\n\nThe very last line.';
  const notesAdmin = jwt('admin', ['*'], true);
  const putNote = (rel, notes, tok = notesAdmin) => fetch(`${QUERY}/v1/release-notes/${rel}`, { method: 'PUT', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ notes }) }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
  try {
    const saved = await putNote('2.4.1', LONGNOTE);
    const read = await api('/v1/release-notes', userTok);
    check('API admins save release notes (trimmed, with who and when), everyone signed in reads them, and others cannot write', saved.status === 200 && saved.body.updatedBy === 'admin' && read.body.canEdit === false && read.body.notes.find((n) => n.release === '2.4.1')?.notes === LONGNOTE.trim() && (await putNote('2.4.1', 'x', userTok)).status === 403 && (await putNote('bad%20name', 'x')).status === 400 && (await putNote('2.4.1', 'x'.repeat(4001))).status === 400, JSON.stringify(saved));
    for (const [name, hash, sel] of [['Performance', '#/performance', '.pf-chart svg .pf-release'], ['Releases', '#/releases', '.card-panel svg .pf-release'], ['an issue', `#/issues/${first.number}`, '.card-panel svg .pf-release']]) {
      await ui.goto(`${UI}/${hash}`, { waitUntil: 'domcontentloaded' });
      await ui.waitForSelector(sel, { timeout: 20000 }).catch(() => {});
      await wait(800); // the notes are loaded once, after the page
      let ok = false;
      let info = '';
      const target = await ui.evaluateHandle((sel2) => [...document.querySelectorAll(sel2)].find((g) => /2\.4\.1/.test(g.getAttribute('aria-label'))), sel);
      const el = target.asElement();
      if (el) {
        const label = await el.evaluate((g) => g.getAttribute('aria-label'));
        const box = await (await el.$('text')).boundingBox(); // the version label itself
        if (box) await ui.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await ui.waitForSelector('.notes-pop', { timeout: 5000 }).catch(() => {});
        info = await ui.evaluate(() => ({ pop: document.querySelector('.notes-pop')?.innerText.replace(/\s+/g, ' '), more: !!([...document.querySelectorAll('.notes-pop button')].find((b) => b.textContent === 'Read more')), dotted: !!document.querySelector('.pf-release.has-notes') }));
        ok = /Release 2\.4\.1/.test(info.pop) && /Fixes the price lookup/.test(info.pop) && !/The very last line/.test(info.pop) && info.more && info.dotted && /has release notes/.test(label);
      }
      check(`UI ${name}: hovering a version shows its release notes in a popover, cut short with Read more when long`, ok, JSON.stringify(info));
      if (name === 'Performance') {
        await ui.evaluate(() => [...document.querySelectorAll('.notes-pop button')].find((b) => b.textContent === 'Read more')?.click());
        await ui.waitForFunction(() => /#\/releases\/2\.4\.1/.test(location.hash) && document.querySelector('.notes-body') && document.querySelector('[aria-label="This release"]'), { timeout: 10000 }).catch(() => {});
        const pageInfo = await ui.evaluate(() => ({ hash: location.hash, h1: document.querySelector('h1')?.innerText.replace(/\s+/g, ' '), body: document.querySelector('.notes-body')?.innerText, edit: [...document.querySelectorAll('button')].some((b) => b.textContent === 'Edit notes'), panel: !!document.querySelector('.notes-panel'), tiles: document.querySelector('[aria-label="This release"]')?.innerText.replace(/\s+/g, ' '), menu: document.querySelector('nav[aria-label="Main"] a[aria-current=page]')?.textContent, gh: [...document.querySelectorAll('button')].some((b) => /Pull from GitHub/.test(b.textContent)) }));
        check('UI Read more goes to the release page (not a flyout), under Releases, with all of the notes, how the release ran, and Edit notes for an admin', pageInfo.hash === '#/releases/2.4.1' && /Release 2\.4\.1/.test(pageInfo.h1) && /The very last line\./.test(pageInfo.body) && /Change number 12/.test(pageInfo.body) && pageInfo.edit && !pageInfo.panel && /Sessions started/.test(pageInfo.tiles) && pageInfo.menu === 'Releases' && pageInfo.gh, JSON.stringify(pageInfo).slice(0, 400));
        await ui.screenshot({ path: `${SHOTS}/journey-ui-release-page.png`, fullPage: true });
        await ui.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Edit notes')?.click());
        await ui.waitForSelector('textarea[aria-label="Release notes"]', { timeout: 5000 });
        await ui.evaluate(() => { const t = document.querySelector('textarea[aria-label="Release notes"]'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(t, 'Edited in the browser.'); t.dispatchEvent(new Event('input', { bubbles: true })); });
        await ui.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Save notes')?.click());
        await ui.waitForFunction(() => !document.querySelector('textarea[aria-label="Release notes"]') && /Edited in the browser\./.test(document.querySelector('.notes-body')?.innerText ?? ''), { timeout: 10000 }).catch(() => {});
        const after = (await api('/v1/release-notes', userTok)).body.notes.find((n) => n.release === '2.4.1');
        check('UI an admin edits the notes on the release page, and they are saved', after?.notes === 'Edited in the browser.' && after.updatedBy === 'admin', JSON.stringify(after));
        // the GitHub preview: the repository is set in Journey configuration; the release page only has a button
        const noGhFields = await ui.evaluate(() => ({ button: [...document.querySelectorAll('#rn-notes ~ .actions button, .panel-head button')].some((b) => /Pull from GitHub/.test(b.textContent)), fields: !!document.querySelector('input[aria-label="GitHub repository"]'), section: !!document.getElementById('rn-github') }));
        await ui.evaluate(() => localStorage.removeItem('journey.preview.github'));
        await ui.evaluate(() => [...document.querySelectorAll('button')].find((b) => /Pull from GitHub/.test(b.textContent))?.click());
        await ui.waitForSelector('.gh-demo[role=status]', { timeout: 5000 }).catch(() => {});
        const unset = await ui.evaluate(() => ({ text: document.querySelector('.gh-demo')?.innerText ?? '', link: document.querySelector('.gh-demo a')?.getAttribute('href') }));
        await ui.goto(`${UI}/#/configuration`, { waitUntil: 'domcontentloaded' });
        await ui.waitForSelector('input[aria-label="GitHub repository"]:not([disabled])', { timeout: 10000 }).catch(() => {}); // enabled once the page knows the person is an admin
        await ui.type('input[aria-label="GitHub repository"]', 'maple-market/storefront');
        await ui.evaluate(() => [...document.querySelectorAll('#cfg-github ~ form button, section[aria-labelledby=cfg-github] button')].find((b) => b.textContent === 'Save')?.click());
        await wait(300);
        const cfgGh = await ui.evaluate(() => ({ stored: localStorage.getItem('journey.preview.github'), preview: /Preview/.test(document.getElementById('cfg-github')?.innerText ?? '') }));
        await ui.goto(`${UI}/#/releases/2.4.1`, { waitUntil: 'domcontentloaded' });
        await ui.waitForSelector('.notes-body', { timeout: 10000 }).catch(() => {});
        await ui.evaluate(() => [...document.querySelectorAll('button')].find((b) => /Pull from GitHub/.test(b.textContent))?.click());
        await ui.waitForSelector('.gh-list li', { timeout: 5000 }).catch(() => {});
        const gh = await ui.evaluate(() => ({ items: document.querySelectorAll('.gh-list li').length, sample: /sample data/.test(document.querySelector('.gh-demo')?.innerText ?? ''), note: /Nothing is connected or fetched/.test(document.querySelector('.gh-demo [role=note]')?.innerText ?? ''), tag: /in release 2\.4\.1/.test(document.querySelector('.gh-demo h3')?.innerText ?? '') }));
        await ui.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Use as release notes')?.click());
        await ui.waitForSelector('textarea[aria-label="Release notes"]', { timeout: 5000 }).catch(() => {});
        const filled = await ui.evaluate(() => document.querySelector('textarea[aria-label="Release notes"]')?.value ?? '');
        check('UI the GitHub repository is set in Journey configuration (a preview, kept in the browser), and the release page only has a Pull from GitHub button, which says so when no repository is set', noGhFields.button && !noGhFields.fields && !noGhFields.section && /No GitHub repository is set/.test(unset.text) && unset.link === '#/configuration' && cfgGh.preview && /maple-market\/storefront/.test(cfgGh.stored), JSON.stringify([noGhFields, unset, cfgGh]));
        check('UI Pull from GitHub lists sample merged pull requests of the configured repository, says nothing is fetched, and puts them in the editor as release notes', gh.items >= 4 && gh.sample && gh.note && gh.tag && /^2\.4\.1\n/.test(filled) && /All changes: github\.com\/maple-market\/storefront/.test(filled), JSON.stringify([gh, filled.slice(0, 80)]));
        await ui.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Cancel')?.click());
        await ui.evaluate(() => localStorage.removeItem('journey.preview.github'));
        await putNote('2.4.1', LONGNOTE);
      }
    }
  } finally {
    await putNote('2.4.1', ''); // leave no notes behind
  }
  // ---- App Management: Feature Flag Management (rollout, kill switch, history) and Dynamic Content Management
  const amAdmin = jwt('admin', ['*'], true);
  const amSend = async (method, path, tok, body) => { const r = await fetch(QUERY + path, { method, headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json().catch(() => null) }; };
  const contentShell = await api('/v1/content?app=shell', userTok);
  const byId = Object.fromEntries((contentShell.body?.items ?? []).map((i) => [i.id, i]));
  check('API /v1/content lists the content of an app with where each item is in its life, and tells a normal user they cannot edit', contentShell.status === 200 && contentShell.body.canEdit === false && byId['site-banner']?.status === 'live' && byId['maintenance']?.status === 'scheduled' && byId['old-promo']?.status === 'expired' && byId['site-banner'].severity === 'info', JSON.stringify(Object.values(byId).map((i) => [i.id, i.status])));
  const ingestContent = await (await fetch('http://127.0.0.1:8080/v1/content', { headers: { 'X-Journey-Key': 'key-shell' } })).json();
  check('ingest serves the content of the app of the key: what is live or coming, not what has ended, and nothing of another app', ingestContent.items.some((i) => i.key === 'site-banner') && ingestContent.items.some((i) => i.key === 'maintenance') && !ingestContent.items.some((i) => i.key === 'old-promo') && !ingestContent.items.some((i) => i.key === 'order-placed'), JSON.stringify(ingestContent.items.map((i) => i.key)));
  check('API only admins change content (403 otherwise), the id must match the key and language, and the text is checked', (await amSend('PUT', '/v1/content/shell/x', userTok, { key: 'x', type: 'text', value: 'x', enabled: true })).status === 403 && (await amSend('PUT', '/v1/content/shell/other', amAdmin, { key: 'x', type: 'text', value: 'x', enabled: true })).status === 400 && (await amSend('PUT', '/v1/content/shell/x', amAdmin, { key: 'x', type: 'html', value: 'x', enabled: true })).status === 400 && (await amSend('PUT', '/v1/content/shell/x', amAdmin, { key: 'x', type: 'text', value: '', enabled: true })).status === 400);
  const flagHist = await amSend('GET', '/v1/flags/checkout/place-order-button/history', amAdmin);
  check('API the change history of a flag comes from the audit trail (admins only)', flagHist.status === 200 && flagHist.body.history.length >= 1 && flagHist.body.history[0].action === 'flag.save' && /flag=place-order-button enabled=true rollout=100/.test(flagHist.body.history[0].detail) && (await amSend('GET', '/v1/flags/checkout/place-order-button/history', userTok)).status === 403, JSON.stringify(flagHist.body?.history?.[0]));

  // the demo app shows content that was written in Journey, in the visitor's language, and a change reaches it without a deployment
  const demoPage = async (user, lang) => {
    const dp = await browser.newPage();
    if (lang) await dp.evaluateOnNewDocument((l) => Object.defineProperty(navigator, 'language', { get: () => l }), lang);
    await dp.goto(`${DEMO}/?token=${jwt(user, ['shell', 'catalog', 'checkout'])}`, { waitUntil: 'networkidle0' });
    await dp.waitForSelector('[data-testid="add-p1"]');
    await dp.waitForFunction(() => !document.getElementById('banner').hidden, { timeout: 8000 }).catch(() => {});
    await wait(500);
    const out = await dp.evaluate(() => ({ banner: document.getElementById('banner').textContent, hidden: document.getElementById('banner').hidden, severity: document.getElementById('banner').dataset.severity, heading: document.getElementById('title').textContent }));
    await dp.close();
    return out;
  };
  const en = await demoPage(`Content.Tester${Date.now()}`);
  const fr = await demoPage(`Content.Testeur${Date.now()}`, 'fr-CA');
  check('the demo app shows the banner and heading written in Journey, and the French heading to a French visitor', en.banner === 'Spring sale: free shipping on orders over $50.' && !en.hidden && en.severity === 'info' && en.heading === 'Fresh from the market' && fr.heading === 'Frais du marché', JSON.stringify([en, fr]));
  try {
    await amSend('PUT', '/v1/content/shell/site-banner?environment=local', amAdmin, { key: 'site-banner', type: 'banner', severity: 'warning', value: 'Changed without a deployment.', enabled: true });
    await wait(3500); // ingest re-reads the published content every 2 s in this stack
    const changed = await demoPage(`Content.Changer${Date.now()}`);
    await amSend('PUT', '/v1/content/shell/site-banner?environment=local', amAdmin, { key: 'site-banner', type: 'banner', severity: 'info', value: 'Spring sale: free shipping on orders over $50.', enabled: false });
    await wait(3500);
    const off = await demoPage(`Content.Switcher${Date.now()}`);
    check('a change in Journey reaches the demo app without a deployment: new text and look, and switched off the banner is gone', changed.banner === 'Changed without a deployment.' && changed.severity === 'warning' && off.hidden === true, JSON.stringify([changed, off]));
  } finally {
    await amSend('PUT', '/v1/content/shell/site-banner?environment=local', amAdmin, { key: 'site-banner', type: 'banner', severity: 'info', value: 'Spring sale: free shipping on orders over $50.', enabled: true });
  }

  // what a browser is sent is only what it needs: no who or when, no names, no descriptions, no limits
  const wire = async (path, key) => (await (await fetch(`http://127.0.0.1:8080${path}`, { headers: { 'X-Journey-Key': key } })).json());
  await wait(3000); // ingest re-reads what was just restored
  const wc = await wire('/v1/content', 'key-shell');
  const wf = await wire('/v1/flags', 'key-checkout');
  const wa = await wire('/v1/appconfig', 'key-catalog');
  const only = (obj, allowed) => Object.keys(obj).every((k) => allowed.includes(k));
  check('ingest sends a browser only what it needs: content without who or when or the app, flags without names, descriptions or who changed them, the configuration as only its version number, document and the channel it was served from, without who changed it or the notes', wc.items.length >= 2 && wc.items.every((i) => only(i, ['key', 'locale', 'type', 'value', 'severity', 'startsAt', 'endsAt'])) && wf.flags.length >= 2 && wf.flags.every((l) => only(l.flag, ['key', 'enabled', 'rollout', 'default', 'variants']) && only(l, ['flag', 'experiment'])) && wf.flags.some((l) => l.experiment && only(l.experiment, ['id', 'layer', 'start', 'width'])) && only(wa, ['version', 'config', 'channel']) && wa.channel === 'stable' && wa.version === 2 && wa.config?.cart?.maxItems === 10 && !/updatedBy|updatedAt|admin|seed/.test(JSON.stringify([wc, wf, wa])), JSON.stringify([Object.keys(wc.items[0] ?? {}), Object.keys(wf.flags[0]?.flag ?? {}), Object.keys(wa)]));

  // ---- Application configuration: one JSON document per app, a version for every edit
  const cfgCat = await api('/v1/app-config?app=catalog', userTok);
  check('API /v1/app-config gives a normal user only the active version (its number and document), no versions and no names', cfgCat.status === 200 && cfgCat.body.canEdit === false && cfgCat.body.active?.version === 2 && cfgCat.body.active.config?.cart?.maxItems === 10 && cfgCat.body.versions === undefined && !/admin|seed|note/.test(JSON.stringify(cfgCat.body)), JSON.stringify(cfgCat.body));
  // ---- a micro app with several backends: checkout has checkout-api and payments-api, each with a configuration of its own, read with the backend's own key
  const bkAdm = await amSend('GET', '/v1/app-config/targets?app=checkout', amAdmin);
  const bkPay = await amSend('GET', '/v1/app-config?app=checkout&service=payments-api', amAdmin);
  const svcCfg = async (key) => (await fetch('http://127.0.0.1:8080/v1/appconfig', { headers: { 'X-Journey-Key': key } })).json();
  const svcStatus = async (key) => (await fetch('http://127.0.0.1:8080/v1/appconfig', { headers: { 'X-Journey-Key': key } })).status;
  const [ingPay, ingChk, ingBrowser, ingBrowserKeyOnService] = [await svcCfg('svc-payments-api'), await svcCfg('svc-checkout-api'), await svcCfg('key-checkout'), await svcCfg('key-checkout')];
  check('API /v1/app-config/targets?app=checkout lists the browser, each named configuration and each backend (admins) with the active and the newest version and who saved it, and a backend has its own versions: payments-api has an active one and a draft', bkAdm.status === 200 && bkAdm.body.targets?.map((t) => t.service || (t.name && t.name !== 'default' ? `:${t.name}` : '(browser)')).join() === '(browser),:shipping,checkout-api,payments-api' && bkAdm.body.targets.every((t) => t.version === 1) && bkAdm.body.targets.map((t) => t.latest).join() === '1,1,1,2' && bkAdm.body.targets[3].savedBy === 'seed' && bkAdm.body.targets[3].savedAt > 0 && bkPay.status === 200 && bkPay.body.service === 'payments-api' && bkPay.body.active?.version === 1 && bkPay.body.active.config.provider.timeoutMs === 2000 && bkPay.body.versions.map((v) => v.version + ':' + v.status).join() === '2:draft,1:active', JSON.stringify([bkAdm.body?.targets, bkPay.body?.versions?.map((v) => v.version + ':' + v.status)]));
  const bkUser = await api('/v1/app-config?app=checkout&service=payments-api', userTok);
  const bkOther = await amSend('GET', '/v1/app-config?app=checkout&service=catalog-api', amAdmin);
  const bkNoTargets = await api('/v1/app-config/targets?app=checkout', userTok);
  const bkPlain = await api('/v1/app-config?app=checkout', userTok);
  check('API a backend\'s configuration is for admins only (403), a backend of another micro app is not found (404), and a normal user is not even told what backends there are', bkUser.status === 403 && bkOther.status === 404 && bkNoTargets.status === 403 && bkPlain.status === 200 && bkPlain.body.targets === undefined && !/payments-api/.test(JSON.stringify([bkNoTargets.body, bkPlain.body])), JSON.stringify([bkUser.status, bkOther.status]));
  check('ingest gives a backend its own configuration with its own service key, another backend of the same app its own, and the app key (the one in every browser) only the browser document', ingPay.version === 1 && ingPay.config.provider?.timeoutMs === 2000 && ingChk.version === 1 && ingChk.config.pool?.size === 20 && !ingChk.config.provider && ingBrowser.config.payment?.retryLimit === 2 && !ingBrowser.config.provider && !ingBrowser.config.pool && (await svcStatus('nope')) === 401, JSON.stringify([ingPay, ingChk, ingBrowser]));
  // making the draft active changes what that backend gets, and nothing else; then back
  const bkAct = await amSend('POST', '/v1/app-config/checkout/versions/2/activate?service=payments-api', amAdmin);
  await wait(3500);
  const ingPay2 = await svcCfg('svc-payments-api');
  const ingChk2 = await svcCfg('svc-checkout-api');
  const ingBrowser2 = await svcCfg('key-checkout');
  const bkBack = await amSend('POST', '/v1/app-config/checkout/versions/1/activate?service=payments-api', amAdmin);
  check('making payments-api version 2 active reaches that backend within seconds (timeout 3000), and changes neither its sibling backend nor the browser document; version 1 rolls it back', bkAct.status === 200 && ingPay2.version === 2 && ingPay2.config.provider.timeoutMs === 3000 && ingChk2.version === 1 && ingBrowser2.version === 1 && ingBrowser2.config.payment?.retryLimit === 2 && bkBack.status === 200, JSON.stringify([bkAct.status, ingPay2, ingChk2.version, ingBrowser2.version, bkBack.status]));
  const cfgAdm = await amSend('GET', '/v1/app-config?app=catalog', amAdmin);
  const cfgVers = cfgAdm.body?.versions ?? [];
  check('API an admin also gets every version newest first with its status (a draft ready for a deployment, the active one, the replaced one), who saved it, what changed and when it was made active', cfgVers.map((v) => `${v.version}:${v.status}`).join() === '3:draft,2:active,1:inactive' && cfgVers[0].createdBy === 'seed' && cfgVers[0].counts.added > 0 && cfgVers[2].activations.length === 1 && cfgVers[1].note === 'Bigger carts, and recommendations', JSON.stringify(cfgVers.map((v) => [v.version, v.status])));
  const cfgPost = (tok, body) => amSend('POST', '/v1/app-config/catalog/versions', tok, body);
  const baseDoc = (await amSend('GET', '/v1/app-config/catalog/versions/2', amAdmin)).body.doc;
  const latestDoc = (await amSend('GET', '/v1/app-config/catalog/versions/3', amAdmin)).body.doc; // an unchanged document is measured against the latest version
  check('API only admins save a version (403 otherwise); an unchanged document (409), a key that looks like a secret, a document that is not an object and one with a bad key name are refused', (await cfgPost(userTok, { doc: { a: 1 } })).status === 403 && (await cfgPost(amAdmin, { doc: latestDoc })).status === 409 && (await cfgPost(amAdmin, { doc: { db: { password: 'x' } } })).status === 400 && (await cfgPost(amAdmin, { doc: [1] })).status === 400 && (await cfgPost(amAdmin, { doc: { 'bad key': 1 } })).status === 400);
  const prov = await amSend('GET', '/v1/app-config/catalog/versions/2', amAdmin);
  const pv = prov.body?.provenance ?? {};
  check('API each element says which version introduced it and when it was last updated, and by whom (admins only)', pv['cart.maxItems']?.introducedIn === 1 && pv['cart.maxItems'].updatedIn === 2 && pv['cart.maxItems'].updatedBy === 'seed' && pv.recommendations?.introducedIn === 2 && pv['theme.accent']?.updatedIn === 1 && (await amSend('GET', '/v1/app-config/catalog/versions/2', userTok)).status === 403, JSON.stringify([pv['cart.maxItems'], pv.recommendations]));
  const cmp = await amSend('GET', '/v1/app-config/catalog/versions/3?against=2', amAdmin);
  check('API compare a version with another: what changed, element by element', cmp.status === 200 && cmp.body.compare?.changes?.some((c) => c.path === 'cart.maxItems' && c.op === 'changed' && c.before === 10 && c.after === 15), JSON.stringify(cmp.body?.compare?.changes?.slice(0, 3)));
  const aud = await amSend('GET', '/v1/app-config/catalog/audit', amAdmin);
  check('API the audit log lists every version saved and every activation, with who and when (admins only)', aud.status === 200 && aud.body.history.some((h) => h.action === 'config.version' && /version=3 /.test(h.detail)) && aud.body.history.some((h) => h.action === 'config.activate' && /version=2 previous=1/.test(h.detail)) && (await amSend('GET', '/v1/app-config/catalog/audit', userTok)).status === 403, JSON.stringify(aud.body?.history?.[0]));
  // the demo app limits the cart by the active version, and making another version active reaches it without a deployment
  const fillCart = async (user, clicks) => {
    const dp = await browser.newPage();
    await dp.goto(`${DEMO}/?token=${jwt(user, ['shell', 'catalog', 'checkout'])}`, { waitUntil: 'networkidle0' });
    await dp.waitForSelector('[data-testid="add-p1"]');
    await wait(1200); // the configuration arrives
    for (let i = 0; i < clicks; i++) { await dp.click('[data-testid="add-p1"]'); await wait(60); }
    const out = await dp.evaluate(() => ({ count: document.getElementById('cart-count').textContent, note: document.getElementById('limit-note').hidden ? '' : document.getElementById('limit-note').textContent }));
    await dp.close();
    return out;
  };
  try {
    const normal = await fillCart(`Config.Tester${Date.now()}`, 12);
    const saved = await amSend('POST', '/v1/app-config/catalog/versions?environment=local', amAdmin, { doc: { ...baseDoc, cart: { maxItems: 3 } }, note: 'A small limit', base: 2 }); // the demo runs in local: that is where it reads its configuration
    await wait(3500);
    const stillOld = await fillCart(`Config.Draft${Date.now()}`, 12); // a draft is not sent to browsers
    const newNo = saved.body?.version?.version ?? saved.body?.version;
    const act = await amSend('POST', `/v1/app-config/catalog/versions/${newNo}/activate?environment=local`, amAdmin);
    await wait(3500);
    const limited = await fillCart(`Config.Limiter${Date.now()}`, 6);
    await amSend('POST', '/v1/app-config/catalog/versions/2/activate?environment=local', amAdmin); // roll back
    await wait(3500);
    const back = await fillCart(`Config.Back${Date.now()}`, 12);
    check('the demo app limits the cart by the active version of the configuration: a saved draft changes nothing, making it active changes the limit (10, then 3) with no deployment, and making the old version active rolls back', normal.count === '10' && normal.note === 'You can have at most 10 items in your cart.' && saved.status === 200 && stillOld.count === '10' && act.status === 200 && limited.count === '3' && limited.note === 'You can have at most 3 items in your cart.' && back.count === '10', JSON.stringify([normal, saved.status, stillOld, act.status, limited, back]));
  } finally {
    await amSend('POST', '/v1/app-config/catalog/versions/2/activate?environment=local', amAdmin);
  }
  // The Journey pages below look at production (the first environment of the app), and expect the version saved above to be in its list, made
  // active once and rolled back, as it was in local. The demo does not read production, so this changes nothing it shows.
  const prodSaved = await cfgPost(amAdmin, { doc: { ...baseDoc, cart: { maxItems: 3 } }, note: 'A small limit', base: 2 });
  const prodNo = prodSaved.body?.version?.version ?? prodSaved.body?.version;
  await amSend('POST', `/v1/app-config/catalog/versions/${prodNo}/activate`, amAdmin);
  await amSend('POST', '/v1/app-config/catalog/versions/2/activate', amAdmin);
  await ui.goto(`${UI}/#/app-config/view?app=catalog`, { waitUntil: 'domcontentloaded' }); // catalog has a backend too, so its document is on its own page
  await ui.waitForSelector('table.cfg-grid', { timeout: 20000 }).catch(() => {});
  await ui.waitForFunction(() => document.querySelectorAll('table.cfg-grid thead th').length >= 5, { timeout: 20000 }).catch(() => {}); // the Introduced and Last changed columns arrive with a second request
  const cfgUi = await ui.evaluate(() => ({
    title: document.querySelector('h1')?.textContent,
    active: document.querySelector('nav[aria-label="Main"] a[aria-current=page]')?.textContent,
    tabs: [...document.querySelectorAll('[role=tab]')].map((b) => b.textContent.replace(/\s+/g, ' ').trim()).join('|'),
    version: document.querySelector('select[aria-label=Version]')?.value,
    warn: /never a secret/.test(document.querySelector('[role=note]')?.innerText ?? ''),
    audit: document.querySelector('[data-path="recommendations"]')?.innerText.replace(/\s+/g, ' '),
    cart: document.querySelector('[data-path="cart.maxItems"]')?.innerText.replace(/\s+/g, ' '),
    json: !!document.querySelector('pre.json-code'),
    heads: [...document.querySelectorAll('table.cfg-grid thead th')].map((t) => t.textContent).join('|'),
  }));
  check('UI Application Configuration Management: tabs, the active version as a grid where every element says which version introduced it, who and when, and when it was last changed', cfgUi.title === 'Browser configuration of catalog' && cfgUi.active === 'App Configuration' && /^Configuration\|Versions \(\d+\)\|Audit log$/.test(cfgUi.tabs) && cfgUi.version === '2' && cfgUi.warn && /v2\s+seed/.test(cfgUi.audit) && /v1\s+seed.*v2\s+seed/.test(cfgUi.cart) && cfgUi.heads === 'Key|Kind|Value|Introduced|Last changed' && !cfgUi.json, JSON.stringify(cfgUi));
  await ui.screenshot({ path: `${SHOTS}/journey-ui-app-config.png`, fullPage: true });
  // groups open and close: folding cart hides its key, Collapse all hides every key under a group, Expand all brings them back
  const rowsOpen = async () => ui.evaluate(() => ({ maxItems: !!document.querySelector('tr[data-path="cart.maxItems"]'), recs: !!document.querySelector('tr[data-path="recommendations.count"]') }));
  const grid0 = await rowsOpen();
  await ui.evaluate(() => document.querySelector('button[aria-label="Collapse cart"]')?.click());
  const grid1 = await rowsOpen();
  await ui.evaluate(() => [...document.querySelectorAll('.cfg-grid-tools button')].find((b) => b.textContent === 'Collapse all')?.click());
  const grid2 = await rowsOpen();
  await ui.evaluate(() => [...document.querySelectorAll('.cfg-grid-tools button')].find((b) => b.textContent === 'Expand all')?.click());
  const grid3 = await rowsOpen();
  check('UI the configuration grid opens and closes groups: the first level is open, a toggle folds one group, Collapse all folds every group and Expand all opens them again', grid0.maxItems && grid0.recs && !grid1.maxItems && grid1.recs && !grid2.maxItems && !grid2.recs && grid3.maxItems && grid3.recs, JSON.stringify([grid0, grid1, grid2, grid3]));
  // flip to the plain JSON
  await ui.evaluate(() => [...document.querySelectorAll('.cfg-bar .seg button')].find((b) => b.textContent === 'JSON')?.click());
  await ui.waitForSelector('pre.json-code', { timeout: 10000 }).catch(() => {});
  const plain = await ui.evaluate(() => ({ text: document.querySelector('pre.json-code')?.innerText.replace(/\s+/g, ''), audit: document.querySelectorAll('table.cfg-grid').length }));
  check('UI the same document can be read as plain JSON, without the audit information', /"maxItems":10/.test(plain.text) && /"layout":"list"/.test(plain.text) && plain.audit === 0, JSON.stringify(plain));
  await ui.goto(`${UI}/#/app-config?app=checkout`, { waitUntil: 'domcontentloaded' });
  await ui.waitForSelector('table[aria-label="Configurations"]', { timeout: 20000 }).catch(() => {});
  const bkUi1 = await ui.evaluate(() => ({ rows: [...document.querySelectorAll('table[aria-label="Configurations"] tbody tr')].map((r) => r.innerText.replace(/\s+/g, ' ').trim()), tabs: document.querySelectorAll('[role=tablist]').length, hrefs: [...document.querySelectorAll('table[aria-label="Configurations"] tbody th a')].map((a) => a.getAttribute('href')) }));
  await ui.evaluate(() => [...document.querySelectorAll('table[aria-label="Configurations"] tbody th a')].find((a) => a.textContent === 'payments-api')?.click());
  await ui.waitForSelector('table.cfg-grid tr[data-path="provider"]', { timeout: 15000 }).catch(() => {});
  const bkUi2 = await ui.evaluate(() => ({ hash: location.hash, back: document.querySelector('p.small a')?.textContent, title: document.querySelector('h1')?.innerText, notice: document.querySelector('[role=note]')?.innerText, rows: [...document.querySelectorAll('table.cfg-grid tbody tr')].map((r) => r.getAttribute('data-path')).join(), versions: [...(document.querySelector('select[aria-label=Version]')?.options ?? [])].map((o) => o.textContent).join(), tabs: document.querySelectorAll('[role=tablist]').length, newVersion: [...document.querySelectorAll('a.btn')].find((a) => a.textContent === 'New version')?.getAttribute('href') }));
  await ui.evaluate(() => [...document.querySelectorAll('p.small a')].find((a) => /Application Configuration Management/.test(a.textContent))?.click());
  await ui.waitForSelector('table[aria-label="Configurations"]', { timeout: 15000 }).catch(() => {});
  const bkUi3 = await ui.evaluate(() => ({ hash: location.hash, grid: !!document.querySelector('table[aria-label="Configurations"]') }));
  check('UI App configuration shows a micro app with backends as a grid of configurations (Browser, the shipping configuration, checkout-api, payments-api: active and newest version, who saved it), with no document or tabs on it', bkUi1.rows.length === 4 && /^Browser what browsers get v1/.test(bkUi1.rows[0]) && /^shipping browser configuration v1 v1/i.test(bkUi1.rows[1]) && /^checkout-api backend v1 v1/.test(bkUi1.rows[2]) && /^payments-api backend v1 v2 Draft waiting .*by seed/.test(bkUi1.rows[3]) && bkUi1.tabs === 0 && bkUi1.hrefs.length === 4 && bkUi1.hrefs[0] === '#/app-config/view?app=checkout&env=production' && /(^|[?&])name=shipping(&|$)/.test(bkUi1.hrefs[1]) && /service=checkout-api/.test(bkUi1.hrefs[2]) && /service=payments-api/.test(bkUi1.hrefs[3]) && bkUi1.hrefs.every((h) => /env=production/.test(h)), JSON.stringify(bkUi1));
  // ---- named configurations: several documents per app, each with its own versions, active version, channels and environments
  {
    const ing = async (key, query = '') => { const r = await fetch(`http://127.0.0.1:8080/v1/appconfig${query}`, { headers: { 'X-Journey-Key': key } }); return { status: r.status, body: await r.json() }; };
    const labelOf = (t) => (t.service ? t.service : t.name && t.name !== 'default' ? `:${t.name}` : '(browser)');
    const catT = await amSend('GET', '/v1/app-config/targets?app=catalog', amAdmin);
    const catNames = await api('/v1/app-config/names?app=catalog', userTok);
    const nameList = (catNames.body?.names ?? []).map((n) => n.name ?? n);
    const searchUser = await api('/v1/app-config?app=catalog&name=search', userTok);
    const searchAdm = await amSend('GET', '/v1/app-config?app=catalog&name=search', amAdmin);
    const defaultExplicit = await api('/v1/app-config?app=catalog&name=default', userTok);
    const defaultPlain = await api('/v1/app-config?app=catalog', userTok);
    check('API named configurations: the targets of an app list its default document first, then each named one by name, then the backends, each with its own active and newest version', catT.status === 200 && catT.body.targets.map(labelOf).join() === '(browser),:search,catalog-api' && catT.body.targets[1].version === 2 && catT.body.targets[1].latest === 2 && catT.body.targets[0].latest >= 3, JSON.stringify(catT.body.targets));
    check('API named configurations: the names list gives default first and then each name, to any signed-in user', catNames.status === 200 && nameList.join() === 'default,search', JSON.stringify(catNames.body));
    check('API a named configuration has its own active version and document (a normal user gets those only), its own list of versions for an admin, and no name means the default document', searchUser.status === 200 && searchUser.body.active?.version === 2 && searchUser.body.active.config.suggestions.enabled === true && searchUser.body.versions === undefined && searchAdm.body.versions?.length === 2 && defaultExplicit.body.active?.version === defaultPlain.body.active?.version && defaultPlain.body.active.version === 2 && defaultPlain.body.active.config.cart !== undefined, JSON.stringify([searchUser.body, defaultExplicit.body.active, defaultPlain.body.active?.version]));
    const searchIng = await ing('key-catalog', '?name=search');
    const noName = await ing('key-catalog', '?name=nope');
    const allCat = await ing('key-catalog', '?names=all');
    const allChk = await ing('key-checkout', '?names=all');
    const plainIng = await ing('key-catalog');
    check('ingest: ?name= serves that configuration (and an empty version 0 for one that does not exist), ?names=all adds every active named configuration to the default document, and an app key never gets another app\'s', searchIng.status === 200 && searchIng.body.version === 2 && searchIng.body.config.pageSize === 12 && searchIng.body.name === 'search' && noName.body.version === 0 && Object.keys(noName.body.config).length === 0 && allCat.body.configs?.search?.version === 2 && allCat.body.version === plainIng.body.version && allCat.body.config.cart !== undefined && allChk.body.configs?.shipping?.config.freeFrom === 50 && allChk.body.configs?.search === undefined && allCat.body.configs?.shipping === undefined, JSON.stringify([searchIng.body, noName.body, Object.keys(allCat.body.configs ?? {}), Object.keys(allChk.body.configs ?? {})]));
    // saving the first version creates a configuration, in one environment only
    const made = await amSend('POST', '/v1/app-config/catalog/versions?name=staging-only&environment=staging', amAdmin, { doc: { banner: { text: 'staging only' } }, note: 'A configuration made in staging', activate: true });
    await wait(3500); // ingest picks a published change up within its poll (2 s)
    const inStaging = await ing('key-catalog', '?names=all&environment=staging');
    const inLocal = await ing('key-catalog', '?names=all&environment=local');
    const inProd = await ing('key-catalog', '?names=all');
    const stagingNames = await api('/v1/app-config/names?app=catalog&environment=staging', userTok);
    check('API a first version creates a named configuration, in that environment only: staging serves it, local and production do not', made.status === 200 && made.body.version === 1 && inStaging.body.configs?.['staging-only']?.config.banner.text === 'staging only' && inLocal.body.configs?.['staging-only'] === undefined && inProd.body.configs?.['staging-only'] === undefined && (stagingNames.body?.names ?? []).map((n) => n.name ?? n).includes('staging-only') && !nameList.includes('staging-only'), JSON.stringify([made.status, Object.keys(inStaging.body.configs ?? {}), Object.keys(inLocal.body.configs ?? {})]));
    const noAdmin = await amSend('POST', '/v1/app-config/catalog/versions?name=by-user', userTok, { doc: { a: 1 } });
    const badName = await amSend('POST', '/v1/app-config/catalog/versions?name=Bad%20Name!', amAdmin, { doc: { a: 1 } });
    const withService = await amSend('POST', '/v1/app-config/checkout/versions?name=shipping&service=payments-api', amAdmin, { doc: { a: 1 } });
    check('API only admins create a configuration (403), a bad name is refused (400), and a name together with a backend service is refused (400: a backend has one configuration)', noAdmin.status === 403 && badName.status === 400 && withService.status === 400, JSON.stringify([noAdmin.status, badName.status, withService.status]));
    // at most 20 named configurations per app (counted in an environment nobody else uses)
    let made20 = 0;
    for (let n = 1; n <= 20; n++) if ((await amSend('POST', `/v1/app-config/shell/versions?name=limit-${String(n).padStart(2, '0')}&environment=qa`, amAdmin, { doc: { n }, activate: true })).status === 200) made20++;
    const twentyFirst = await amSend('POST', '/v1/app-config/shell/versions?name=limit-21&environment=qa', amAdmin, { doc: { n: 21 }, activate: true });
    const twentyAgain = await amSend('POST', '/v1/app-config/shell/versions?name=limit-01&environment=qa', amAdmin, { doc: { n: 100 }, activate: true });
    check('API an app can have at most 20 named configurations: the 21st is refused, and a new version of one that exists is still accepted', made20 === 20 && [400, 409].includes(twentyFirst.status) && twentyAgain.status === 200 && twentyAgain.body.version === 2, JSON.stringify([made20, twentyFirst.status, twentyFirst.body, twentyAgain.status]));
  }

  check('UI opening a backend from the grid shows its own document, versions, tabs, a notice that it never reaches a browser and a New version link, with a way back to the grid', /\/app-config\/view\?app=checkout&service=payments-api/.test(bkUi2.hash) && /Application Configuration Management/.test(bkUi2.back ?? '') && /Backend payments-api of checkout/.test(bkUi2.title ?? '') && /backend payments-api: it is never sent to a browser/.test(bkUi2.notice ?? '') && /provider/.test(bkUi2.rows) && !/payment/.test(bkUi2.rows) && /^v2 · \w+,v1 · Active$/.test(bkUi2.versions) && bkUi2.tabs === 1 && /service=payments-api/.test(bkUi2.newVersion ?? '') && bkUi3.grid && /#\/app-config\?app=checkout$/.test(bkUi3.hash), JSON.stringify([bkUi2, bkUi3]));
  // ---- named configurations in the Journey UI: the grid shows them, the header has New configuration, and its page creates one and opens it
  {
    await ui.goto(`${UI}/#/app-config?app=checkout`, { waitUntil: 'domcontentloaded' });
    await ui.waitForSelector('table[aria-label="Configurations"]', { timeout: 20000 }).catch(() => {});
    const head = await ui.evaluate(() => {
      const a = [...document.querySelectorAll('a.btn')].find((x) => x.textContent.trim() === 'New configuration');
      return { href: a?.getAttribute('href') ?? '', primary: !!a?.classList.contains('primary'), shipping: [...document.querySelectorAll('table[aria-label="Configurations"] tbody th a')].some((x) => x.textContent === 'shipping') };
    });
    await ui.evaluate(() => [...document.querySelectorAll('a.btn')].find((x) => x.textContent.trim() === 'New configuration')?.click());
    await ui.waitForFunction(() => [...document.querySelectorAll('form label')].some((l) => l.firstChild?.textContent?.trim() === 'Name'), { timeout: 15000 }).catch(() => {});
    const page = await ui.evaluate(() => ({ hash: location.hash, h1: document.querySelector('h1')?.textContent, back: document.querySelector('.new-page a')?.textContent, button: [...document.querySelectorAll('form button')].map((b) => b.textContent.trim()) }));
    const bad = await ui.evaluate(() => { const i = [...document.querySelectorAll('form label')].find((l) => l.firstChild?.textContent?.trim() === 'Name')?.querySelector('input'); i?.focus(); return !!i; });
    await ui.keyboard.type('Bad Name');
    const refused = await ui.evaluate(() => ({ alert: document.querySelector('[role=alert]')?.textContent ?? '', disabled: [...document.querySelectorAll('form button')].find((b) => b.textContent.trim() === 'Create configuration')?.disabled }));
    await ui.evaluate(() => { const i = [...document.querySelectorAll('form label')].find((l) => l.firstChild?.textContent?.trim() === 'Name')?.querySelector('input'); i?.select(); });
    await ui.keyboard.type('ui-made');
    await ui.evaluate(() => [...document.querySelectorAll('form button')].find((b) => b.textContent.trim() === 'Create configuration')?.click());
    await ui.waitForFunction(() => /name=ui-made/.test(location.hash), { timeout: 15000 }).catch(() => {});
    await ui.waitForFunction(() => /ui-made/.test(document.querySelector('h1')?.textContent ?? ''), { timeout: 15000 }).catch(() => {}); // the title names it once its page has loaded
    const opened = await ui.evaluate(() => ({ hash: location.hash, h1: document.querySelector('h1')?.textContent ?? '' }));
    const made = await amSend('GET', '/v1/app-config?app=checkout&name=ui-made', amAdmin);
    check('UI named configurations: the grid lists a named configuration, the header has a New configuration button (primary) to a page of its own, a bad name is refused with the reason, and creating one saves version 1 and opens its page', /\/app-config\/new-config/.test(head.href) && head.primary && head.shipping && /\/app-config\/new-config\?/.test(page.hash) && /New Configuration/i.test(page.h1 ?? '') && /App Configuration/.test(page.back ?? '') && page.button.includes('Create configuration') && bad && /name|letter|lower/i.test(refused.alert) && refused.disabled === true && /name=ui-made/.test(opened.hash) && /ui-made/.test(opened.h1) && made.status === 200 && made.body.active?.version === 1, JSON.stringify([head, page, refused, opened, made.body.active]));
  }
  // the versions tab, and making a draft active from the page
  await ui.goto(`${UI}/#/app-config/view?app=catalog&tab=versions`, { waitUntil: 'domcontentloaded' });
  await ui.waitForSelector('table.results tbody tr', { timeout: 20000 }).catch(() => {});
  const vers = await ui.evaluate(() => [...document.querySelectorAll('table.results tbody tr')].map((r) => r.innerText.replace(/\s+/g, ' ').trim().slice(0, 40)));
  check('UI the Versions tab lists every version with its status, the one saved by the test above included', vers.length === 4 && /^v4 Inactive/.test(vers[0]) && /^v3 Draft/.test(vers[1]) && /^v2 Active/.test(vers[2]) && /^v1 Inactive/.test(vers[3]), JSON.stringify(vers));
  await ui.click('button[aria-label="Actions for version 3"]'); // the "⋯" menu of the row
  await ui.waitForSelector('[role=menuitem]', { timeout: 5000 });
  await ui.evaluate(() => [...document.querySelectorAll('[role=menuitem]')].find((b) => b.textContent === 'Activate')?.click());
  await ui.evaluate(() => [...document.querySelectorAll('[role=alertdialog] button')].find((b) => b.textContent === 'Make active')?.click());
  await wait(1500);
  const nowActive = (await api('/v1/app-config?app=catalog', userTok)).body?.active?.version;
  await amSend('POST', '/v1/app-config/catalog/versions/2/activate', amAdmin); // back to 2 for the next run
  check('UI making a draft active asks first and then the browsers get it (version 3, rolled back after)', nowActive === 3, String(nowActive));

  await ui.goto(`${UI}/#/flags?app=checkout`, { waitUntil: 'domcontentloaded' });
  await ui.waitForSelector('.flags-table tbody tr', { timeout: 20000 }).catch(() => {});
  const amUi = await ui.evaluate(() => ({
    groups: [...document.querySelectorAll('nav[aria-label="Main"] h2, nav[aria-label="Main"] h3, nav[aria-label="Main"] .nav-group')].map((e) => e.textContent.trim()),
    mgmt: [...document.querySelectorAll('nav[aria-label="Main"] a')].map((a) => a.textContent.replace(/soon$/, '')).filter((t) => /Feature Flags|Dynamic Content/.test(t)),
    active: document.querySelector('nav[aria-label="Main"] a[aria-current=page]')?.textContent,
    title: document.querySelector('h1')?.textContent,
    steps: document.querySelectorAll('.rollout-steps button').length,
  }));
  check('UI the left menu has an App Management section with Feature flags and Dynamic content, and the flags page is Feature Flag Management with rollout steps', amUi.title === 'Feature Flag Management' && amUi.active === 'Feature Flags' && amUi.mgmt.join() === 'Feature Flags,Dynamic Content' && amUi.steps >= 8, JSON.stringify(amUi));
  // a gradual rollout: 25%, then back to 100%, through the buttons
  await ui.evaluate(() => document.querySelector('button[aria-label="Roll out Free shipping banner to 25%"]')?.click());
  await ui.waitForFunction(() => document.querySelector('button[aria-label="Roll out Free shipping banner to 25%"]')?.getAttribute('aria-pressed') === 'true', { timeout: 10000 }).catch(() => {});
  const rolled = (await api('/v1/flags?app=checkout', userTok)).body.flags.find((f) => f.key === 'free-shipping-banner');
  const cfgRolled = await (await fetch('http://127.0.0.1:8080/v1/flags', { headers: { 'X-Journey-Key': 'key-checkout' } })).json().catch(() => ({ flags: [] }));
  await wait(3000);
  const cfgRolled2 = await (await fetch('http://127.0.0.1:8080/v1/flags', { headers: { 'X-Journey-Key': 'key-checkout' } })).json();
  await ui.evaluate(() => document.querySelector('button[aria-label="Roll out Free shipping banner to 100%"]')?.click());
  await ui.waitForFunction(() => document.querySelector('button[aria-label="Roll out Free shipping banner to 100%"]')?.getAttribute('aria-pressed') === 'true', { timeout: 10000 }).catch(() => {});
  check('UI a gradual rollout from the buttons is saved, and ingest serves the new rollout without a deployment', rolled.rollout === 25 && cfgRolled2.flags.find((l) => l.flag.key === 'free-shipping-banner').flag.rollout === 25, JSON.stringify([rolled.rollout, cfgRolled2.flags.map((l) => [l.flag.key, l.flag.rollout])]));
  await ui.click('button[aria-label="Actions for Free shipping banner"]'); // the "⋯" menu of the row
  await ui.waitForSelector('[role=menuitem]', { timeout: 5000 });
  await ui.evaluate(() => [...document.querySelectorAll('[role=menuitem]')].find((b) => b.textContent === 'History')?.click());
  await ui.waitForSelector('.history-row .history-list li', { timeout: 10000 }).catch(() => {});
  const hist = await ui.evaluate(() => [...document.querySelectorAll('.history-row .history-list li')].map((l) => l.innerText.replace(/\s+/g, ' ')));
  check('UI the history of a flag lists the rollout changes with who made them', hist.length >= 2 && hist.some((h) => /rollout 25%/.test(h) && /by admin/.test(h)) && hist.every((h) => /by (admin|seed)/.test(h)), JSON.stringify(hist));
  await ui.screenshot({ path: `${SHOTS}/journey-ui-feature-flags.png`, fullPage: true });
  // the kill switch asks first
  await ui.evaluate(() => document.querySelector('input[aria-label="Free shipping banner is on"]')?.click());
  await ui.waitForSelector('[role=alertdialog]', { timeout: 5000 }).catch(() => {});
  const kill = await ui.evaluate(() => ({ dialog: document.querySelector('[role=alertdialog]')?.innerText.replace(/\s+/g, ' '), on: document.querySelector('input[aria-label="Free shipping banner is on"]')?.checked }));
  await ui.evaluate(() => [...document.querySelectorAll('[role=alertdialog] button')].find((b) => b.textContent === 'Keep on')?.click());
  check('UI the kill switch asks before turning a feature off for everyone, and Keep on leaves it on', /Turn off Free shipping banner for everyone\?/.test(kill.dialog) && kill.on === true && (await api('/v1/flags?app=checkout', userTok)).body.flags.find((f) => f.key === 'free-shipping-banner').enabled === true, JSON.stringify(kill));

  await ui.goto(`${UI}/#/content?app=shell`, { waitUntil: 'domcontentloaded' });
  await ui.waitForSelector('.content-row', { timeout: 20000 }).catch(() => {});
  const ctUi = await ui.evaluate(() => ({
    title: document.querySelector('h1')?.textContent,
    active: document.querySelector('nav[aria-label="Main"] a[aria-current=page]')?.textContent,
    rows: [...document.querySelectorAll('.content-row')].map((r) => r.querySelector('.iss-title').textContent + ':' + r.querySelector('.badge[class*=tone-]').textContent).join(),
    tabs: [...document.querySelectorAll('.iss-tabs button')].map((b) => b.innerText.replace(/\s+/g, ' ').trim()).join('|'),
    look: !!document.querySelector('.content-preview.sev-info'),
    controls: !!document.querySelector('.content-row input[role=switch]'),
  }));
  check('UI Dynamic Content Management: the content of an app by type, each item with its status (live, scheduled, expired), its look, and switches for an admin', ctUi.title === 'Dynamic Content Management' && ctUi.active === 'Dynamic Content' && ctUi.rows === 'maintenance:Scheduled,old-promo:Expired,site-banner:Live' && /^All 3\|Banners 3\|Notifications 0/.test(ctUi.tabs) && ctUi.look && ctUi.controls, JSON.stringify(ctUi));
  await ui.screenshot({ path: `${SHOTS}/journey-ui-dynamic-content.png`, fullPage: true });
  // ---- Feedback (NPS)
  const fbNow = Date.now();
  const fbDay = await api(`/v1/feedback?from=${fbNow - 29 * 86400000}&to=${fbNow}&bucket=day`, userTok);
  const fbRel = Object.fromEntries((fbDay.body?.byRelease ?? []).map((r) => [r.release, r]));
  const fb = fbDay.body;
  check('API /v1/feedback gives the totals, a point for every day, the score spread, the deploys in the period and each release with its NPS', fbDay.status === 200 && fb.totals.responses > 100 && fb.series.length >= 30 && fb.scores.length === 11 && fb.scores.reduce((a, b) => a + b, 0) === fb.totals.responses && fb.releases.length >= 1 && Math.abs(fb.totals.nps - ((fb.totals.promoters - fb.totals.detractors) * 100) / fb.totals.responses) < 0.1, JSON.stringify([fb?.totals, fb?.series?.length]));
  check('API /v1/feedback shows 2.4.1 worse than 2.4.0 and 2.4.2 better than 2.4.1 (the seeded story)', !!fbRel['2.4.0'] && !!fbRel['2.4.1'] && !!fbRel['2.4.2'] && fbRel['2.4.1'].nps < fbRel['2.4.0'].nps && fbRel['2.4.2'].nps > fbRel['2.4.1'].nps, JSON.stringify(Object.values(fbRel).map((r) => [r.release, r.nps, r.responses])));
  const fbMonth = await api(`/v1/feedback?from=${fbNow - 120 * 86400000}&to=${fbNow}&bucket=month`, userTok);
  check('API /v1/feedback by month gives a point for every month, each starting on the first (UTC)', fbMonth.status === 200 && fbMonth.body.series.length >= 4 && fbMonth.body.series.every((p) => { const d = new Date(p.at); return d.getUTCDate() === 1 && d.getUTCHours() === 0; }) && fbMonth.body.series.reduce((a, p) => a + p.responses, 0) === fbMonth.body.totals.responses, JSON.stringify(fbMonth.body?.series?.map((p) => [new Date(p.at).toISOString().slice(0, 7), p.responses])));
  check('API /v1/feedback rejects a missing or backwards period, an unknown bucket and a period too long for it', (await api('/v1/feedback', userTok)).status === 400 && (await api(`/v1/feedback?from=${fbNow}&to=${fbNow - 1}`, userTok)).status === 400 && (await api(`/v1/feedback?from=${fbNow - 86400000}&to=${fbNow}&bucket=hour`, userTok)).status === 400 && (await api(`/v1/feedback?from=${fbNow - 120 * 86400000}&to=${fbNow}&bucket=day`, userTok)).status === 400);
  const fbCom = await api(`/v1/feedback/responses?from=${fbNow - 29 * 86400000}&to=${fbNow}`, userTok);
  const fbNone = await api(`/v1/feedback/responses?from=${fbNow - 29 * 86400000}&to=${fbNow}`, jwt('No.Detail', []));
  check('API comments are returned only to someone with detail access (newest first, with the session), and the scores stay open to everyone', fbCom.status === 200 && fbCom.body.canSeeComments === true && fbCom.body.responses.length === 10 && !!fbCom.body.nextCursor && fbCom.body.responses.every((r) => r.comment && r.sessionId && r.score >= 0 && r.score <= 10) && fbCom.body.responses.every((r, i, a) => !i || a[i - 1].at >= r.at) && fbNone.body.canSeeComments === false && fbNone.body.responses.length === 0 && (await api(`/v1/feedback?from=${fbNow - 86400000}&to=${fbNow}`, jwt('No.Detail', []))).status === 200, JSON.stringify([fbCom.body?.responses?.[0], fbNone.body]));
  const fbPage2 = await api(`/v1/feedback/responses?from=${fbNow - 29 * 86400000}&to=${fbNow}&cursor=${encodeURIComponent(fbCom.body.nextCursor)}&limit=10`, userTok);
  const fbSeen = new Set(fbCom.body.responses.map((x) => `${x.sessionId}|${x.at}`));
  check('API comments come ten at a time: the next page continues after the last one shown, without repeating, and a page is at most 50', fbPage2.status === 200 && fbPage2.body.responses.length === 10 && fbPage2.body.responses.every((x) => !fbSeen.has(`${x.sessionId}|${x.at}`)) && fbPage2.body.responses[0].at <= fbCom.body.responses[9].at && (await api(`/v1/feedback/responses?from=${fbNow - 29 * 86400000}&to=${fbNow}&limit=51`, userTok)).status === 400 && (await api(`/v1/feedback/responses?from=${fbNow - 29 * 86400000}&to=${fbNow}&cursor=!!`, userTok)).status === 400, JSON.stringify([fbPage2.status, fbPage2.body?.responses?.length]));
  {
    const one = fbCom.body.responses[0];
    const sd = await api(`/v1/sessions/${one.sessionId}`, userTok);
    const sl = await api(`/v1/sessions?sessionId=${one.sessionId}`, userTok);
    const nd = jwt('No.Detail', []);
    const sdNo = await api(`/v1/sessions/${one.sessionId}`, nd);
    const slNo = await api(`/v1/sessions?sessionId=${one.sessionId}`, nd);
    check('API the session list has the score of the answer (no comment) and the session has the score and the comment, only for someone with detail access to the app', sd.body?.feedback?.score === one.score && sd.body.feedback.comment === one.comment && sl.body?.sessions?.[0]?.feedback?.score === one.score && sl.body.sessions[0].feedback.comment === undefined && sdNo.body?.feedback === undefined && slNo.body?.sessions?.[0]?.feedback === undefined, JSON.stringify([sd.body?.feedback, sl.body?.sessions?.[0]?.feedback, sdNo.status]));
    await ui.goto(`${UI}/#/sessions`, { waitUntil: 'domcontentloaded' });
    await ui.waitForSelector('table.results tbody tr', { timeout: 20000 }).catch(() => {});
    const grid = await ui.evaluate(() => ({ head: [...document.querySelectorAll('table.results th')].map((h) => h.textContent).includes('Feedback'), badges: document.querySelectorAll('table.results td .badge[class*=tone-]').length }));
    check('UI the session grid has a Feedback column', grid.head, JSON.stringify(grid));
  }
  // ingest keeps only a whole score from 0 to 10, and masks emails and long numbers in the comment
  {
    const sid = `fbtest${Date.now()}`;
    const ev = (attrs) => ({ ts: Date.now(), type: 'ui', name: 'feedback.nps', attrs });
    const res = await fetch('http://127.0.0.1:8080/v1/events', { method: 'POST', headers: { Authorization: `Bearer ${jwt('Fb.Tester', ['catalog'])}`, 'X-Journey-Key': 'key-catalog', 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: sid, events: [ev({ score: 11 }), ev({ score: 7.5 }), ev({ score: '9' }), ev({ score: 9, comment: 'Mail me at pat@example.org or call 555 123 4567, member 99887766' })] }) });
    const body = await res.json().catch(() => ({}));
    let masked;
    for (let i = 0; i < 20 && !masked; i++) {
      await wait(1000);
      masked = (await api(`/v1/feedback/responses?from=${fbNow - 60000}&to=${Date.now() + 60000}&app=catalog`, userTok)).body?.responses?.find((r) => r.sessionId === sid);
    }
    const all = await api(`/v1/feedback?from=${fbNow - 60000}&to=${Date.now() + 60000}&app=catalog`, userTok);
    check('ingest drops an NPS answer that is not a whole score from 0 to 10, and masks emails and long numbers in the comment', res.status === 202 && body.accepted === 1 && masked?.score === 9 && masked.comment === 'Mail me at [email] or call [number], member [number]' && !/pat@|555|99887766/.test(JSON.stringify(masked)) && all.body.totals.responses >= 1, JSON.stringify([res.status, body, masked]));
  }
  await ui.goto(`${UI}/#/feedback`, { waitUntil: 'domcontentloaded' });
  await ui.waitForSelector('.fb-chart svg', { timeout: 20000 }).catch(() => {});
  await wait(500);
  const fbUi = await ui.evaluate(() => ({
    title: document.querySelector('h1')?.textContent,
    active: document.querySelector('nav[aria-label="Main"] a[aria-current=page]')?.textContent,
    tiles: [...document.querySelectorAll('.tile span')].map((e) => e.textContent).join('|'),
    markers: document.querySelectorAll('.fb-chart svg .pf-release').length,
    points: document.querySelectorAll('.fb-chart svg .pf-point').length,
    bars: document.querySelectorAll('.fb-chart svg rect.fb-pro').length,
    scores: document.querySelectorAll('.fb-score').length,
    rows: [...document.querySelectorAll('.pf-table tbody tr')].map((r) => r.querySelector('th')?.innerText.trim() + ':' + r.querySelector('td:last-child').innerText.trim()).join(),
    comments: document.querySelectorAll('table[aria-label="Latest comments"] tbody tr').length,
    more: [...document.querySelectorAll('button')].some((b) => b.textContent === 'Load more comments'),
    period: document.querySelector('.tr-trigger[aria-label^="Time range"] span:nth-of-type(1)')?.textContent.trim(),
  }));
  check('UI Feedback: the NPS and answer charts with a dashed line at each release, the score spread, each release against the one before, and the latest comments', fbUi.title === 'Feedback' && fbUi.active === 'Feedback' && /^NPS\|Answers\|Promoters\|Passives\|Detractors\|Average score$/.test(fbUi.tiles) && fbUi.markers >= 2 && fbUi.points >= 20 && fbUi.bars >= 20 && fbUi.scores === 11 && /2\.4\.1:Worse/.test(fbUi.rows) && /2\.4\.2:(Better|Too few answers)/.test(fbUi.rows) && fbUi.comments === 10 && fbUi.more && fbUi.period === 'Past 30 days', JSON.stringify(fbUi));
  await ui.screenshot({ path: `${SHOTS}/journey-ui-feedback.png`, fullPage: true });
  await ui.goto(`${UI}/#/feedback?period=6m`, { waitUntil: 'domcontentloaded' });
  await ui.waitForFunction(() => /by month/.test(document.querySelector('.fb-chart svg')?.getAttribute('aria-label') ?? ''), { timeout: 20000 }).catch(() => {});
  const fbMonthUi = await ui.evaluate(() => ({ chart: document.querySelector('.fb-chart svg')?.getAttribute('aria-label'), byDay: document.querySelector('[aria-label="Group the charts by"] button')?.disabled, ticks: [...document.querySelectorAll('.fb-chart svg .wk-tick')].map((e) => e.textContent).filter((t) => /[A-Z][a-z]{2} \d{4}/.test(t)).length }));
  check('UI Feedback by month for a long period: month labels along the chart, and days are not offered', /by month/.test(fbMonthUi.chart ?? '') && fbMonthUi.byDay === true && fbMonthUi.ticks >= 1, JSON.stringify(fbMonthUi));

  // CSAT, CES and task completion: the numbers over time, by release story, and the tabs of the Feedback page
  {
    const sv = await api(`/v1/feedback/surveys?from=${fbNow - 29 * 86400000}&to=${fbNow}&bucket=day`, userTok);
    const b = sv.body ?? {};
    check('API /v1/feedback/surveys gives CSAT (1 to 5), CES (1 to 7) and task completion with a point for every day, and by task', sv.status === 200 && b.csat?.responses > 50 && b.csat.scores?.length === 5 && b.csat.scores.reduce((n, x) => n + x, 0) === b.csat.responses && b.csat.series?.length === 30 && b.ces?.responses > 50 && b.ces.scores?.length === 7 && b.ces.scores.reduce((n, x) => n + x, 0) === b.ces.responses && b.tasks?.responses > 100 && b.tasks.completed + b.tasks.partial + b.tasks.failed === b.tasks.responses && b.tasks.completionRate > 0 && b.tasks.completionRate < 100 && ['checkout', 'find-product'].every((t) => b.tasks.byTask?.some((x) => x.task === t)) && b.tasks.avgMs > 0, JSON.stringify({ csat: b.csat?.responses, ces: b.ces?.responses, tasks: b.tasks?.responses }));
    const sv7 = await api(`/v1/feedback/surveys?from=${fbNow - 6 * 86400000}&to=${fbNow}&bucket=day`, userTok);
    check('API /v1/feedback/surveys follows the period: fewer answers in 7 days than in 30', sv7.status === 200 && sv7.body.csat.responses > 0 && sv7.body.csat.responses < b.csat.responses && sv7.body.tasks.responses < b.tasks.responses, `${sv7.body?.csat?.responses} < ${b.csat?.responses}`);
    const svCo = await api(`/v1/feedback/surveys?from=${fbNow - 29 * 86400000}&to=${fbNow}&bucket=day&app=checkout`, userTok);
    check('API /v1/feedback/surveys narrowed to one micro app counts only its answers (checkout has CSAT, CES and the checkout task, not find-product)', svCo.status === 200 && svCo.body.csat.responses > 0 && svCo.body.tasks.byTask.every((x) => x.task === 'checkout') && svCo.body.csat.responses <= b.csat.responses, JSON.stringify(svCo.body?.tasks?.byTask?.map((x) => x.task)));
    const bad = [await api(`/v1/feedback/surveys`, userTok), await api(`/v1/feedback/surveys?from=${fbNow}&to=${fbNow - 1}`, userTok), await api(`/v1/feedback/surveys?from=1&to=2`, undefined)];
    check('API /v1/feedback/surveys asks for a period and a signed-in user', bad[0].status === 400 && bad[1].status === 400 && bad[2].status === 401, JSON.stringify(bad.map((x) => x.status)));
    // the seeded story: 2.4.1 was worse and 2.4.2 better, in the checkout task and in satisfaction (by day: compare the days around the deploys)
    const early = await api(`/v1/feedback/surveys?from=${fbNow - 20 * 86400000}&to=${fbNow - 10 * 86400000}&bucket=day`, userTok);
    const bad241 = await api(`/v1/feedback/surveys?from=${fbNow - 8 * 86400000}&to=${fbNow - 4 * 86400000}&bucket=day`, userTok);
    const good242 = await api(`/v1/feedback/surveys?from=${fbNow - 2 * 86400000}&to=${fbNow}&bucket=day`, userTok);
    check('API the seeded story shows in the new numbers: CSAT falls while 2.4.1 ran, and CSAT and the share who found checkout easy recover with 2.4.2', bad241.body.csat.csat < early.body.csat.csat && good242.body.csat.csat > bad241.body.csat.csat && good242.body.ces.easyRate > bad241.body.ces.easyRate, JSON.stringify([early.body.csat.csat, bad241.body.csat.csat, good242.body.csat.csat, early.body.ces.easyRate, bad241.body.ces.easyRate, good242.body.ces.easyRate]));
    // ingest keeps a CSAT score of 1 to 5, a CES score of 1 to 7 and a task with an outcome; anything else is dropped
    const sid = `svtest${Date.now()}`;
    const mk = (name, attrs) => ({ ts: Date.now(), type: 'ui', name, attrs });
    const res = await fetch('http://127.0.0.1:8080/v1/events', { method: 'POST', headers: { Authorization: `Bearer ${jwt('Sv.Tester', ['checkout'])}`, 'X-Journey-Key': 'key-checkout', 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: sid, events: [mk('feedback.csat', { score: 6 }), mk('feedback.csat', { score: 4, subject: 'svtest' }), mk('feedback.ces', { score: 0 }), mk('feedback.ces', { score: 7, task: 'svtest' }), mk('feedback.task', { task: 'svtest', outcome: 'maybe' }), mk('feedback.task', { task: 'svtest', outcome: 'completed', durationMs: 1234 }), mk('feedback.task', { task: 'svtest2', outcome: 'failed', durationMs: -5, comment: 'Mail me at x@y.com' })] }) });
    let got;
    for (let i = 0; i < 20; i++) {
      await wait(1000);
      got = (await api(`/v1/feedback/surveys?from=${fbNow - 60000}&to=${Date.now() + 60000}&bucket=day&app=checkout`, userTok)).body;
      if (got?.tasks?.byTask?.some((x) => x.task === 'svtest2')) break;
    }
    const st = (n) => got?.tasks?.byTask?.find((x) => x.task === n);
    check('ingest drops a CSAT score outside 1 to 5, a CES score outside 1 to 7 and a task with an unknown outcome, and keeps the valid ones', res.status === 202 && got?.csat?.scores?.[3] >= 1 && st('svtest')?.completed === 1 && st('svtest')?.responses === 1 && st('svtest2')?.failed === 1 && st('svtest2')?.avgMs === 0, JSON.stringify({ status: res.status, byTask: got?.tasks?.byTask?.filter((x) => /^svtest/.test(x.task)) }));
  }
  for (const [tab, label] of [['csat', 'CSAT'], ['ces', 'CES'], ['tasks', 'Task completion']]) {
    await ui.goto(`${UI}/#/feedback?tab=${tab}`, { waitUntil: 'domcontentloaded' });
    await ui.waitForSelector('[role=tablist] [aria-selected=true]', { timeout: 20000 }).catch(() => {});
    await ui.waitForFunction(() => document.querySelectorAll('.tile').length >= 3 && !/Loading/.test(document.body.innerText), { timeout: 20000 }).catch(() => {});
    await wait(500);
    const t = await ui.evaluate(() => ({
      selected: document.querySelector('[role=tablist] [aria-selected=true]')?.textContent.trim(),
      tabs: [...document.querySelectorAll('[role=tablist] [role=tab]')].map((x) => x.textContent.trim()).join('|'),
      tiles: [...document.querySelectorAll('.tile')].map((x) => x.innerText.replace(/\s+/g, ' ').trim()).join(' ; '),
      marks: document.querySelectorAll('svg .pf-release').length,
      points: document.querySelectorAll('svg .pf-point').length,
      byTask: [...document.querySelectorAll('table[aria-label="By task"] tbody tr')].length,
      hash: location.hash,
    }));
    check(`UI Feedback ${label} tab: tabs NPS | CSAT | CES | Task completion, the tiles with real numbers, a line over time with the releases marked${tab === 'tasks' ? ', and the By task table' : ''}`, t.selected === label && /^NPS\|CSAT\|CES\|Task completion$/.test(t.tabs) && /\d/.test(t.tiles) && t.marks >= 1 && t.points >= 5 && (tab !== 'tasks' || t.byTask >= 2) && t.hash.includes(`tab=${tab}`), JSON.stringify(t));
    await ui.screenshot({ path: `${SHOTS}/journey-ui-feedback-${tab}.png`, fullPage: true });
  }

  await ui.goto(`${UI}/#/sessions`, { waitUntil: 'domcontentloaded' });
  await ui.waitForSelector('.table-card table.results tbody tr', { timeout: 20000 }).catch(() => {});
  const sessUi1 = await ui.evaluate(() => ({ rows: document.querySelectorAll('.table-card table.results tbody tr').length, more: [...document.querySelectorAll('button')].some((b) => b.textContent === 'Load more sessions'), status: document.querySelector('.load-more [role=status]')?.textContent }));
  await ui.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Load more sessions')?.click());
  await ui.waitForFunction(() => document.querySelectorAll('.table-card table.results tbody tr').length === 20, { timeout: 15000 }).catch(() => {});
  const sessUi2 = await ui.evaluate(() => ({ rows: document.querySelectorAll('.table-card table.results tbody tr').length, unique: new Set([...document.querySelectorAll('.table-card table.results tbody th a')].map((a) => a.textContent)).size }));
  check('UI Sessions loads ten sessions with a Load more button, and ten more on request, none twice', sessUi1.rows === 10 && sessUi1.more && /Showing 10 sessions/.test(sessUi1.status ?? '') && sessUi2.rows === 20 && sessUi2.unique === 20, JSON.stringify([sessUi1, sessUi2]));
  await ui.goto(`${UI}/#/sessions`, { waitUntil: 'domcontentloaded' });
  await ui.waitForSelector('button.filter-menu-btn', { timeout: 20000 });
  await ui.click('button.filter-menu-btn');
  const boxes = await ui.$$eval('#session-filters input[type=checkbox]', (els) => els.map((e) => e.parentElement.textContent.trim().split(' ')[0]));
  await ui.evaluate(() => [...document.querySelectorAll('#session-filters input[type=checkbox]')].find((e) => /^Errors/.test(e.parentElement.textContent.trim())).click());
  await ui.waitForFunction(() => /has=errors/.test(location.hash), { timeout: 10000 }).catch(() => {});
  await ui.evaluate(() => [...document.querySelectorAll('#session-filters input[type=checkbox]')].find((e) => /^Rage clicks/.test(e.parentElement.textContent.trim())).click());
  await ui.waitForFunction(() => /has=errors%2Crage/.test(location.hash), { timeout: 10000 }).catch(() => {});
  await ui.waitForFunction(() => document.querySelector('button.filter-menu-btn')?.textContent.includes('Errors + Rage clicks'), { timeout: 10000 }).catch(() => {});
  await new Promise((r) => setTimeout(r, 2500));
  const sessUi3 = await ui.evaluate(() => {
    const heads = [...document.querySelectorAll('.table-card table.results thead th')].map((t) => t.textContent);
    const ei = heads.indexOf('Errors'), ri = heads.indexOf('Rage clicks');
    const rows = [...document.querySelectorAll('.table-card table.results tbody tr')].map((r) => [...r.children].map((c) => c.textContent));
    return { hash: location.hash, button: document.querySelector('button.filter-menu-btn')?.textContent, rows: rows.length, all: rows.every((c) => Number(c[ei]) > 0 && Number(c[ri]) > 0) };
  });
  check('UI Sessions has one drop-down with Errors, Page clicks, Feedback and Rage clicks check boxes, and ticking two lists only sessions with both', boxes.join('|') === 'Errors|Page|Feedback|Rage' && sessUi3.rows > 0 && sessUi3.all && /has=errors%2Crage/.test(sessUi3.hash) && /Errors \+ Rage clicks/.test(sessUi3.button), JSON.stringify([boxes, sessUi3]));


  // Environments: every micro app runs in several, a page shows one of them (the highest by default), and Journey configuration keeps the order
  {
    const envs = await api('/v1/settings/environments', userTok);
    const ea = envs.body?.apps ?? {};
    check('API /v1/settings/environments lists the environments of each micro app from the highest down: production first, qa only for catalog', envs.status === 200 && envs.body.canEdit === false && ea.checkout?.environments?.slice(0, 3).join() === 'production,staging,dev' && ea.shell?.environments?.slice(0, 3).join() === 'production,staging,dev' && ea.catalog?.environments?.slice(0, 4).join() === 'production,staging,qa,dev', JSON.stringify(ea));
    const tFrom = Date.now() - 29 * 86400000, tTo = Date.now();
    const sess = async (env) => (await api(`/v1/performance?from=${tFrom}&to=${tTo}&bucket=day&app=checkout&env=${env}`, userTok)).body?.totals?.sessions ?? -1;
    const [sAll, sProd, sStg, sDev] = [await sess(''), await sess('checkout:production'), await sess('checkout:staging'), await sess('checkout:dev')];
    check('API one environment of an app narrows every number: production, staging and dev add up to all of them, production is by far the most, and staging is not empty', sProd > sStg && sStg > sDev && sDev > 0 && sProd + sStg + sDev <= sAll && sAll - (sProd + sStg + sDev) < 30 /* sessions the browser tests recorded in `local` */, JSON.stringify([sAll, sProd, sStg, sDev]));
    const arel = async (env) => (await api(`/v1/app-releases?from=${tFrom}&to=${tTo}&env=${env}`, userTok)).body?.apps ?? {};
    const [rProd, rStg] = [await arel('checkout:production'), await arel('checkout:staging')];
    check('API each environment has the versions of its own: staging runs checkout 3.5.x, ahead of production (3.3.0 and 3.4.0)', rProd.checkout?.map((r) => r.release).join() === '3.3.0,3.4.0' && rStg.checkout?.map((r) => r.release).join() === '3.5.0,3.5.1', JSON.stringify([rProd.checkout, rStg.checkout]));
    const ov = async (env) => (await api(`/v1/overview?from=${tTo - 14 * 86400000}&to=${tTo}&bucket=day&env=${env}`, userTok)).body;
    const [oProd, oStg] = [await ov(PROD), await ov('shell:staging,catalog:staging,checkout:staging')];
    check('API the sessions per day of the Overview follow the environments too (they come from Mongo, the totals from ClickHouse)', oProd.buckets.reduce((a, b) => a + b.sessions, 0) === oProd.totals.sessions && oStg.buckets.reduce((a, b) => a + b.sessions, 0) === oStg.totals.sessions && oStg.totals.sessions > 0 && oStg.totals.sessions < oProd.totals.sessions, JSON.stringify([oProd.totals.sessions, oStg.totals.sessions]));
    check('API only admins change the order of the environments (403 for others), and a bad name or a repeat is refused', (await sendAb('PUT', '/v1/settings/environments/checkout', userTok, { environments: ['staging'] })).status === 403 && (await sendAb('PUT', '/v1/settings/environments/checkout', adminTokAb, { environments: ['Prod uction'] })).status === 400 && (await sendAb('PUT', '/v1/settings/environments/checkout', adminTokAb, { environments: ['a', 'a'] })).status === 400);
    const put = await sendAb('PUT', '/v1/settings/environments/checkout', adminTokAb, { environments: ['staging', 'production', 'dev'] });
    const after = await api('/v1/settings/environments', userTok);
    check('API an admin puts staging above production for checkout and everyone then reads that order (the others are untouched)', put.status === 200 && after.body.apps.checkout.environments.slice(0, 3).join() === 'staging,production,dev' && after.body.apps.checkout.saved.join() === 'staging,production,dev' && after.body.apps.shell.environments[0] === 'production');
    await sendAb('PUT', '/v1/settings/environments/checkout', adminTokAb, { environments: ['production', 'staging', 'dev'] }); // put it back

    // the page: the highest environment is shown first, one environment at a time, next to the time range
    await ui.goto(`${UI}/#/performance?app=checkout`, { waitUntil: 'domcontentloaded' });
    await ui.waitForSelector('.tr-trigger[aria-label^="Environment"]', { timeout: 20000 }).catch(() => {});
    await ui.waitForFunction(() => document.querySelector('.kpis .tile strong, .tiles .tile strong, [aria-label="Key numbers"] strong')?.textContent.trim() !== '', { timeout: 20000 }).catch(() => {});
    await ui.waitForFunction(() => document.querySelectorAll('.pf-release text').length > 0 && /[1-9]/.test(document.querySelector('[aria-label="Key numbers"] strong')?.textContent ?? ''), { timeout: 30000 }).catch(() => {});
    const tile = () => ui.evaluate(() => Number(document.querySelector('[aria-label="Key numbers"] strong')?.textContent.replace(/[^0-9]/g, '')));
    const perfProd = await ui.evaluate(() => ({ env: document.querySelector('.tr-trigger[aria-label^="Environment"] span:nth-of-type(1)')?.textContent, before: !!document.querySelector('.tr-trigger[aria-label^="Environment"]')?.parentElement.nextElementSibling?.querySelector('.tr-trigger[aria-label^="Time range"]'), labels: [...document.querySelectorAll('.pf-release:not(.tone-1):not(.tone-2) text')].map((t) => t.textContent) }));
    const sessProd = await tile();
    check('UI Performance shows the highest environment of the app (production) in a drop-down left of the time range, with the versions deployed there', perfProd.env === 'production' && perfProd.before && perfProd.labels.length > 0 && perfProd.labels.every((l) => /^3\.[34]\./.test(l)), JSON.stringify(perfProd));
    await ui.evaluate(() => document.querySelector('.tr-trigger[aria-label^="Environment"]').click());
    await ui.waitForSelector('.env-panel', { timeout: 10000 });
    const opts = await ui.$$eval('.env-panel .tr-quick button', (bs) => bs.map((b) => b.textContent.trim()));
    await ui.evaluate(() => [...document.querySelectorAll('.env-panel .tr-quick button')].find((b) => b.textContent.startsWith('staging')).click());
    await ui.waitForFunction(() => /3\.5\./.test([...document.querySelectorAll('.pf-release text')].map((t) => t.textContent).join()), { timeout: 20000 }).catch(() => {});
    const perfStg = await ui.evaluate(() => ({ env: document.querySelector('.tr-trigger[aria-label^="Environment"] span:nth-of-type(1)')?.textContent, labels: [...document.querySelectorAll('.pf-release text')].map((t) => t.textContent), stored: localStorage.getItem('journey.env') }));
    const sessStg = await tile();
    check('UI Performance lists the environments highest first, and picking staging shows only staging: fewer sessions, its own versions (3.5.x), and the pick is kept', opts.slice(0, 3).join('|') === 'productionhighest|staging|dev' && perfStg.env === 'staging' && sessStg > 0 && sessStg < sessProd && perfStg.labels.length > 0 && perfStg.labels.every((l) => /^3\.5\./.test(l)) && /staging/.test(perfStg.stored ?? ''), JSON.stringify([opts, perfStg, sessProd, sessStg]));
    await ui.screenshot({ path: `${SHOTS}/journey-ui-environment-staging.png`, fullPage: false });
    await ui.goto(`${UI}/#/`, { waitUntil: 'domcontentloaded' });
    await ui.evaluate(() => localStorage.removeItem('journey.env'));

    // all micro apps: one line per app, each in its own environment
    await ui.goto(`${UI}/#/performance`, { waitUntil: 'domcontentloaded' });
    await ui.waitForSelector('.tr-trigger[aria-label^="Environment"]', { timeout: 20000 }).catch(() => {});
    await ui.evaluate(() => document.querySelector('.tr-trigger[aria-label^="Environment"]').click());
    await ui.waitForSelector('.env-each select', { timeout: 10000 }).catch(() => {});
    const each = await ui.$$eval('.env-each label', (ls) => ls.map((l) => l.textContent.replace(/\s+/g, ' ').trim()));
    check('UI with all micro apps the Environment drop-down has one line for each app, every one in its highest environment', each.length === 3 && each.every((t) => /production \(highest\)/.test(t)) && /^shell/.test(each[0]) && /^catalog/.test(each[1]) && /^checkout/.test(each[2]), JSON.stringify(each));

    // Journey configuration: the order of each app's environments, from the highest down
    await ui.goto(`${UI}/#/configuration`, { waitUntil: 'domcontentloaded' });
    await ui.evaluate(() => localStorage.setItem('journey.microapp', 'checkout')); // the section follows the micro app picked in the menu
    await ui.reload({ waitUntil: 'domcontentloaded' });
    await ui.waitForSelector('#cfg-envs ~ ul .env-list, section[aria-labelledby=cfg-envs] .env-list', { timeout: 20000 }).catch(() => {});
    const cfg = await ui.evaluate(() => ({
      apps: [...document.querySelectorAll('section[aria-labelledby=cfg-envs] .cfg-row')].map((r) => r.getAttribute('aria-label')),
      checkout: [...document.querySelectorAll('section[aria-labelledby=cfg-envs] .cfg-row[aria-label="Environments of checkout"] .envo-name')].map((e) => e.textContent),
      top: document.querySelector('section[aria-labelledby=cfg-envs] .cfg-row .badge.tone-good')?.textContent,
    }));
    const menuDo = async (env, item) => { // a row's ⋯ menu: open it (again if the page re-rendered under us or another menu was open), then choose the item
      for (let tries = 0; tries < 5; tries++) {
        await ui.keyboard.press('Escape'); // close a menu left open by the previous step
        await ui.waitForSelector(`button[aria-label="Actions for ${env} of checkout"]`, { timeout: 10000 });
        await ui.evaluate((e) => document.querySelector(`button[aria-label="Actions for ${e} of checkout"]`)?.click(), env);
        const there = await ui.waitForFunction((t) => [...document.querySelectorAll('[role=menuitem]')].some((m) => m.textContent.trim() === t), { timeout: 2500 }, item).then(() => true, () => false);
        if (there) break;
      }
      const clicked = await ui.evaluate((t) => { const m = [...document.querySelectorAll('[role=menuitem]')].find((x) => x.textContent.trim() === t); m?.click(); return !!m; }, item);
      if (!clicked) throw new Error(`menu item "${item}" of ${env} not found: ` + JSON.stringify(await ui.evaluate((e) => ({ items: [...document.querySelectorAll('[role=menuitem]')].map((m) => m.textContent.trim()), expanded: document.querySelector(`button[aria-label="Actions for ${e} of checkout"]`)?.getAttribute('aria-expanded'), page: document.querySelector('section[aria-labelledby=cfg-envs]')?.innerText.slice(0, 400) }), env)));
    };
    await menuDo('staging', 'Move up');
    await ui.waitForFunction(() => /Saved the order for checkout: staging/.test(document.querySelector('section[aria-labelledby=cfg-envs]')?.innerText ?? ''), { timeout: 10000 }).catch(() => {});
    const cfg2 = await ui.evaluate(() => [...document.querySelectorAll('section[aria-labelledby=cfg-envs] .cfg-row[aria-label="Environments of checkout"] .envo-name')].map((e) => e.textContent));
    await menuDo('production', 'Move up');
    await ui.waitForFunction(() => /Saved the order for checkout: production/.test(document.querySelector('section[aria-labelledby=cfg-envs]')?.innerText ?? ''), { timeout: 10000 }).catch(() => {});
    check('UI Journey configuration lists each micro app’s environments from the highest down, marks the one shown first, and a move is saved at once (and can be put back)', cfg.apps.join('|') === 'Environments of checkout' && cfg.checkout.slice(0, 3).join() === 'production,staging,dev' && /Highest/.test(cfg.top ?? '') && cfg2.slice(0, 3).join() === 'staging,production,dev', JSON.stringify([cfg, cfg2]));
    await ui.screenshot({ path: `${SHOTS}/journey-ui-environments-config.png`, fullPage: true });
  }

  // The rrweb module of the Maple Market shell: Journey's rules (Version Rollout, app rrweb, seeded) choose which rrweb records each person's session.
  {
    const DEMO_URL = process.env.DEMO_URL ?? 'http://127.0.0.1:5180';
    const recordedWith = async (name) => {
      const ctx = await browser.createBrowserContext();
      const pg = await ctx.newPage();
      try {
        await pg.goto(`${DEMO_URL}/login`, { waitUntil: 'networkidle0' });
        await pg.type('#username', name);
        await pg.keyboard.press('Enter');
        await pg.waitForFunction(() => !!document.documentElement.dataset.rrweb, { timeout: 15000 }).catch(() => {});
        await wait(1500);
        return await pg.evaluate(() => ({ version: document.documentElement.dataset.rrweb ?? '', recording: !!window.journey?.isRecording() }));
      } finally { await ctx.close(); }
    };
    const [everyone, tester, legacy] = [await recordedWith('maple.guest'), await recordedWith('jane.doe'), await recordedWith('legacy.tester')];
    check('UI Maple Market records with the rrweb Journey names for the person: 2.2.2 for everyone, 2.4.0 for jane.doe, the earlier 2.1.7 for legacy.tester, and every session is being recorded', everyone.version === '2.2.2' && tester.version === '2.4.0' && legacy.version === '2.1.7' && everyone.recording && tester.recording && legacy.recording, JSON.stringify({ everyone, tester, legacy }));
    // production also has a 20% share of everyone else on 2.4.0, picked by a hash of the username: user.d is in it
    const inShare = await (async () => { const ctx = await browser.createBrowserContext(); const pg = await ctx.newPage(); try { await pg.goto(`${DEMO_URL}/login?env=production`, { waitUntil: 'networkidle0' }); await pg.type('#username', 'user.d'); await pg.keyboard.press('Enter'); await pg.waitForFunction(() => !!document.documentElement.dataset.rrweb, { timeout: 15000 }).catch(() => {}); return await pg.evaluate(() => document.documentElement.dataset.rrweb ?? ''); } finally { await ctx.close(); } })();
    check('UI in production a share of everyone else (20%, by a hash of the username) records with rrweb 2.4.0: user.d is in it', inShare === '2.4.0', inShare);
    const rr = await api('/v1/rollouts/rrweb-maple-market/local', adminTokAb);
    check('API the rrweb rules of the local environment: default 2.2.2, two testers on 2.4.0, one on 2.1.7', rr.status === 200 && rr.body.record.active.default.version === '2.2.2' && rr.body.record.active.users['jane.doe'].version === '2.4.0' && rr.body.record.active.users['future.tester'].version === '2.4.0' && rr.body.record.active.users['legacy.tester'].version === '2.1.7', JSON.stringify(rr.body).slice(0, 200));
  }

  check('the Issues, Performance, Feedback, Releases, Flags, Experiment, Layers, release notes, App Management and Application Configuration pages had no page errors', uiErrors.length === 0, uiErrors.join('|'));
} finally { await browser.close(); }
console.log(`\npassed=${pass} failed=${fail}`);
process.exit(fail ? 1 : 0);
