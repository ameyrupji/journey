// Demo data for Version rollout (App Management > Version rollout), built on the real versions of Maple Market (web/apps): catalog 1.0.0, 1.1.0
// (recommendations) and 1.2.0 (sort by price), checkout 1.0.0 (classic) and 2.0.0 (experiments and tools). It goes through the real query API, as
// admins, so the rules, the approvals, the history and the audit trail are what an operator would have made.
//
//   node seed-rollout.mjs            add the demo data (does nothing if it is already there)
//   node seed-rollout.mjs --reset    wipe every rollout rule, every channel configuration and their audit rows from the local stores first, then add the demo data from scratch,
//                                    so there is one clean history (use this, not a second plain run, to get it back)
//   node seed-rollout.mjs --maple-checkout   also (or only, when the rest is already there) make Maple Market's checkout follow the production rules
//   SEED=1 ./stack.sh                runs it after the traffic seed
//
// What it makes (try it in Maple Market at http://127.0.0.1:5180, sign in as one of the names below):
//   catalog, production  two people must approve a change. A story: 1.0.0 for everyone, then 1.1.0 with jane.doe on 1.2.0 (preview), then a long list of
//                        testers that was rolled back, then jane.doe, raj.new and priya.shah. Adding sam.lee is WAITING for a second approver.
//                        (The percentage share of everyone else is not used: the page does not offer it, see SHARE_IN_EDITOR in RolloutPage.tsx.)
//   catalog, staging     everyone on 1.2.0 in the preview channel.
//   catalog, local       the environment the Maple demo reports: jane.doe and raj.new run catalog 1.2.0 on preview (the "Sort by" control, a cart
//                        limit of 12, a header X-Release: preview on their API calls); everyone else runs 1.1.0 on stable (no sort, a limit of 10).
//   checkout, production one approval is enough: everyone is on 1.0.0 (the classic checkout), and jane.doe and future.tester get 2.0.0
//                        (experiments and tools: the order button follows the place-order-button flag, and a "Try the tools" panel).
//   recorder (rrweb-maple-market), production and local   which rrweb records sessions (web/modules): everyone on 2.2.2, jane.doe and future.tester on 2.4.0,
//                        legacy.tester on 2.1.7, and in production also a 20% share of everyone else on 2.4.0. Managed under Journey Configuration > Recorder.
//   checkout, local      only with --maple-checkout (below): the same rules, in the environment the Maple demo reports, so Maple Market shows them.
//                        Not part of the default seed: the seeded browser test needs checkout 2.0.0 for its demo users.
// The preview channel of catalog and the canary channel of checkout are Application Configuration documents (in production and in local) copied from stable with a `journey`
// section (request headers, and the API base URL of that environment).
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const QUERY = process.env.QUERY_URL ?? 'http://127.0.0.1:8081';
const SECRET = process.env.JWT_HS256_SECRET ?? 'dev-secret';
const RESET = process.argv.includes('--reset');
const MAPLE_CHECKOUT = process.argv.includes('--maple-checkout');

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const admin = (user) => {
  const h = b64({ alg: 'HS256', typ: 'JWT' });
  const p = b64({ sub: user, preferred_username: user, exp: Math.floor(Date.now() / 1000) + 3600, journey_admin: true });
  return `${h}.${p}.${crypto.createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url')}`;
};
const ADA = admin('ada.platform'); // proposes
const GRACE = admin('grace.release'); // approves

// The audit trail is stamped to the second, so each write waits a little: otherwise the steps of the story would tie and be listed in any order.
const pause = () => new Promise((r) => setTimeout(r, 1100));

async function call(tok, method, path, body, okCodes = [200]) {
  const r = await fetch(`${QUERY}${path}`, { method, headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  if (method !== 'GET') await pause();
  if (!okCodes.includes(r.status)) throw new Error(`${method} ${path} -> ${r.status} ${text}`);
  return text ? JSON.parse(text) : {};
}

const rel = (version, channel = 'stable') => ({ version, channel });
const rollout = (app, env) => `/v1/rollouts/${app}/${env}`;
// Running --maple-checkout again meets rules that are already in force, and nothing waiting to approve: that is fine, anything else is not.
const soft = (p) => p.catch((e) => (/already in force|no change waiting|there are no earlier rules/.test(e.message) ? {} : Promise.reject(e)));
const propose = (tok, app, env, rules, note) => soft(call(tok, 'PUT', rollout(app, env), { rules, note }, [200]));
const approve = (tok, app, env) => soft(call(tok, 'POST', `${rollout(app, env)}/approve`));

// The checkout rules: everyone on the classic 1.0.0; two testers on 2.0.0.
const checkoutRules = { default: rel('1.0.0'), users: { 'jane.doe': rel('2.0.0'), 'future.tester': rel('2.0.0') } };
async function seedCheckout(env) {
  await propose(ADA, 'checkout', env, checkoutRules, 'Everyone on the classic checkout; jane.doe and future.tester try 2.0.0 (experiments and tools)');
  await approve(ADA, 'checkout', env);
}

// The recorder (rrweb) of Maple Market (web/modules), under Journey Configuration > Recorder: which rrweb records a session. Stored as the rollout app
// rrweb-maple-market. In local (what the Maple demo reports): everyone on the current 2.2.2; jane.doe and future.tester try the latest 2.4.0; legacy.tester
// stays on the earlier 2.1.7. In production: the same, and also a 20% share of everyone else on 2.4.0 (chosen by a hash of the username).
// One approval is enough.
const RECORDER = 'rrweb-maple-market';
const recorderUsers = { 'jane.doe': rel('2.4.0'), 'future.tester': rel('2.4.0'), 'legacy.tester': rel('2.1.7') };
const recorderRules = { local: { default: rel('2.2.2'), users: recorderUsers }, production: { default: rel('2.2.2'), users: recorderUsers, percent: { value: 20, ...rel('2.4.0') } } };
async function seedRrweb(env) {
  await propose(ADA, RECORDER, env, recorderRules[env], env === 'production' ? 'Everyone on rrweb 2.2.2; 20% of the rest and two testers try 2.4.0; legacy.tester stays on 2.1.7' : 'Everyone on rrweb 2.2.2; jane.doe and future.tester try 2.4.0; legacy.tester stays on the earlier 2.1.7');
  await approve(ADA, RECORDER, env);
}

// ---- start over: the rules are in Mongo and their audit rows in ClickHouse, both local containers of the stack
if (RESET) {
  try {
    // the rules, and every channel document of Application Configuration (a scope with an @: catalog@preview), so old channel names do not stay in the dropdowns
    execFileSync('docker', ['exec', 'local-mongo-1', 'mongosh', '--quiet', 'journey', '--eval', 'db.rollout_rules.deleteMany({}); db.app_config_versions.deleteMany({ app: /@/ }); db.app_config_active.deleteMany({ _id: /@/ })'], { stdio: 'pipe' });
    execFileSync('docker', ['exec', 'local-clickhouse-1', 'clickhouse-client', '-u', 'journey', '--password', 'journey', '-q', "ALTER TABLE journey.audit DELETE WHERE action LIKE 'rollout.%' OR (action IN ('config.version', 'config.activate') AND app LIKE '%@%') SETTINGS mutations_sync = 2"], { stdio: 'pipe' });
    console.log('Wiped the rollout rules, the channel configurations and their audit rows.');
  } catch (e) {
    console.error(`Could not wipe them (${e.message.split('\n')[0]}). --reset needs the local stack (containers local-mongo-1 and local-clickhouse-1).`);
    process.exit(1);
  }
}

// ---- is it already there?
try {
  const now = await call(ADA, 'GET', rollout('catalog', 'production'));
  if (now.record?.activeAt > 0) {
    await seedRrweb('production');
    await seedRrweb('local');
    if (MAPLE_CHECKOUT) {
      await seedCheckout('production');
      await seedCheckout('local');
      console.log("Maple Market's checkout now follows the rules: everyone on 1.0.0, jane.doe and future.tester on 2.0.0.");
    } else {
      console.log('Version rollout demo data is already there (use --reset to start it over from scratch, --maple-checkout for the checkout rules in the local environment).');
    }
    process.exit(0);
  }
} catch (e) {
  console.error(`Cannot reach the query API at ${QUERY} (${e.message}). Start the stack first.`);
  process.exit(1);
}

// ---- channels: Application Configuration documents of the preview and canary backends. Configuration is kept per environment (Journey's own
// environments: production, local ...) and nothing is inherited, so each channel document is made in production and in local, from that
// environment's stable document: production is what the Journey pages show first, local is where the Maple Market demo runs and asks for it.
const CONFIG_ENVIRONMENTS = ['production', 'local'];
async function channelDoc(app, channel, change, note) {
  for (const env of CONFIG_ENVIRONMENTS) {
    const cur = await call(ADA, 'GET', `/v1/app-config?app=${app}&environment=${env}`);
    const doc = JSON.parse(JSON.stringify(cur.active?.config ?? { cart: { maxItems: 10 } }));
    change(doc);
    // 409 "no changes": the channel already has this document (a second run)
    await call(ADA, 'POST', `/v1/app-config/${app}/versions?channel=${channel}&environment=${env}`, { doc, note, activate: true }, [200, 409]);
  }
}
await channelDoc(
  'catalog',
  'preview',
  (d) => {
    d.cart = { ...(d.cart ?? {}), maxItems: 12 }; // visible in Maple Market: the cart limit
    d.journey = { requestHeaders: { 'X-Release': 'preview' }, apiBaseUrl: 'https://preview.api.maple.example.com' };
  },
  'Copied from stable for the preview backend: its API, the X-Release: preview header, and a higher cart limit to see the difference',
);
await channelDoc(
  'checkout',
  'canary',
  (d) => {
    d.journey = { requestHeaders: { 'X-Release': 'canary' }, apiBaseUrl: 'https://canary.api.maple.example.com' };
  },
  'Copied from stable for the canary backend',
);

// ---- catalog, production: the two-person rule, and a history with a rollback
await call(ADA, 'PUT', `${rollout('catalog', 'production')}/policy`, { required: 2 });
const step = async (rules, note) => {
  await propose(ADA, 'catalog', 'production', rules, note);
  await approve(GRACE, 'catalog', 'production');
};
const base = { default: rel('1.1.0'), users: { 'jane.doe': rel('1.2.0', 'preview') } };
await step({ default: rel('1.0.0') }, 'Everyone on the first release');
await step(base, 'Recommendations for everyone; jane.doe tries the new sort order on the preview environment');
await step({ ...base, users: { ...base.users, 'beta.one': rel('1.2.0', 'preview'), 'beta.two': rel('1.2.0', 'preview'), 'beta.three': rel('1.2.0', 'preview') } }, 'Try a longer list of testers on preview');
await soft(call(GRACE, 'POST', `${rollout('catalog', 'production')}/rollback`)); // preview was slow: back to the step before
await step(
  { default: rel('1.1.0'), users: { 'jane.doe': rel('1.2.0', 'preview'), 'raj.new': rel('1.2.0', 'preview'), 'priya.shah': rel('1.2.0', 'preview') } },
  'Preview is fixed: three named testers',
);
await propose(
  ADA,
  'catalog',
  'production',
  { default: rel('1.1.0'), users: { 'jane.doe': rel('1.2.0', 'preview'), 'raj.new': rel('1.2.0', 'preview'), 'priya.shah': rel('1.2.0', 'preview'), 'sam.lee': rel('1.2.0', 'preview') } },
  'Looks healthy after two days: one more tester (waiting for a second person)',
); // left waiting for approval

// ---- catalog, staging and local (one approval is enough: the same person may approve)
await propose(ADA, 'catalog', 'staging', { default: rel('1.2.0', 'preview') }, 'Staging runs the next release on preview');
await approve(ADA, 'catalog', 'staging');
await propose(ADA, 'catalog', 'local', { default: rel('1.1.0'), users: { 'jane.doe': rel('1.2.0', 'preview'), 'raj.new': rel('1.2.0', 'preview') } }, 'Everyone on 1.1.0; two testers on the new catalog (1.2.0, sort by price) on preview, for the Maple Market demo');
await approve(ADA, 'catalog', 'local');

// ---- checkout, production (and local with --maple-checkout)
await seedCheckout('production');
if (MAPLE_CHECKOUT) await seedCheckout('local');

// ---- rrweb, in production and in local (the environment the Maple demo reports)
await seedRrweb('production');
await seedRrweb('local');

console.log('Version rollout demo data is in: catalog (production waiting for a second approver, staging, local), checkout (production), rrweb (production, local), and the preview and canary channels.');
console.log('Journey UI > App Management > Version rollout. In Maple Market (http://127.0.0.1:5180) sign in as jane.doe or raj.new for catalog 1.2.0 on preview (sort control, cart limit 12); any other name gets 1.1.0.');
