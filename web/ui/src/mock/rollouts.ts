import type { HistoryEntry, Release, RolloutRecord, RolloutRules, RolloutVersion } from '../api/types';
import { CHANNEL_RE, MAX_NOTE, MAX_USERS, USER_RE, VERSION_RE, describeChange, narrows, sameRules, versionsOf } from '../lib/rollout';
import type { Res } from './experiments';

/** An in-memory version of the version rollout API (docs/contracts.md), with the same rules: a change that gives more people a new release waits for approval, one that narrows (and a rollback) is at once, the policy says how many people, every step is audited, and it is all for admins. */
const HOUR = 3600 * 1000;
const bad = (error: string, status = 400): Res => ({ status, body: { error } });
const ENV = /^[a-z0-9][a-z0-9-]{0,31}$/;
const APP = /^[a-z0-9][a-z0-9_-]{0,62}$/;

const records = new Map<string, RolloutRecord>();
const history = new Map<string, HistoryEntry[]>();
const key = (app: string, env: string) => `${app}|${env}`;
const MAX_VERSIONS = 30;

const green = (version: string): Release => ({ version, channel: 'green' });

function log(app: string, env: string, at: number, actor: string, action: string, detail: string): void {
  history.set(key(app, env), [{ at, actor, action, detail: `env=${env} ${detail}` }, ...(history.get(key(app, env)) ?? [])]);
}

function fresh(): void {
  const now = Date.now();
  records.clear();
  history.clear();
  // catalog in production: the new catalog (1.2.0 on the green backend) for two named people, one earlier step to go back to, and a proposal waiting
  const before: RolloutRules = { default: { version: '1.1.0', channel: 'stable' }, users: { 'jane.doe': green('1.2.0') } };
  const active: RolloutRules = { default: { version: '1.1.0', channel: 'stable' }, users: { 'jane.doe': green('1.2.0'), 'raj.new': green('1.2.0') } };
  const pending: RolloutRules = { ...active, users: { ...active.users, 'priya.shah': green('1.2.0') } };
  const v = (version: number, rules: RolloutRules, at: number, by: string, via: RolloutVersion['via'], extra: Partial<RolloutVersion> = {}): RolloutVersion => ({ version, rules, at, by, via, ...extra });
  const tester = (n: string): Release => green(n);
  const longer: RolloutRules = { ...before, users: { ...before.users, 'beta.one': tester('1.2.0'), 'beta.two': tester('1.2.0'), 'beta.three': tester('1.2.0') } };
  const versions: RolloutVersion[] = [
    v(5, active, now - 2 * 24 * HOUR, 'ada', 'approved', { note: 'Green is fixed: raj joins the testers', proposedBy: 'ada', approvedBy: ['bo'] }),
    v(4, before, now - 2.4 * 24 * HOUR, 'bo', 'rolled back'),
    v(3, longer, now - 2.6 * 24 * HOUR, 'ada', 'approved', { note: 'Try a longer list of testers on green', proposedBy: 'ada', approvedBy: ['bo'] }),
    v(2, before, now - 3 * 24 * HOUR, 'ada', 'approved', { note: 'Recommendations for everyone; jane.doe tries the new sort order on green', proposedBy: 'ada', approvedBy: ['bo'] }),
    v(1, { default: { version: '1.0.0', channel: 'stable' } }, now - 6 * 24 * HOUR, 'ada', 'approved', { note: 'Everyone on the first release', proposedBy: 'ada', approvedBy: ['bo'] }),
  ];
  records.set(key('catalog', 'production'), {
    app: 'catalog', env: 'production', active, activeAt: now - 2 * 24 * HOUR, activeBy: 'ada', previous: before, version: 5, versions,
    pending: { rules: pending, by: 'bo', at: now - 3 * HOUR, note: 'Priya joins the testers, now the green backend has held for two days', approvals: [] },
    required: 2, rev: 6,
  });
  log('catalog', 'production', now - 3 * 24 * HOUR, 'ada', 'rollout.propose', 'default=1.1.0@stable users(1)=jane.doe:1.2.0@green');
  log('catalog', 'production', now - 3 * 24 * HOUR + 600_000, 'bo', 'rollout.approve', 'approved by bo, proposed by ada: 1 of 2 people');
  log('catalog', 'production', now - 3 * 24 * HOUR + 900_000, 'ada', 'rollout.policy', 'people needed to approve a change: 1 -> 2');
  log('catalog', 'production', now - 2 * 24 * HOUR, 'ada', 'rollout.activate', 'approved by bo, proposed by ada: default=1.1.0@stable users(2)=jane.doe:1.2.0@green,raj.new:1.2.0@green');
  log('catalog', 'production', now - 3 * HOUR, 'bo', 'rollout.propose', 'default=1.1.0@stable users(3)=jane.doe:1.2.0@green,raj.new:1.2.0@green,priya.shah:1.2.0@green note=Priya joins the testers');
}
fresh();
export function resetMockRollouts(): void {
  fresh();
}

const empty = (app: string, env: string): RolloutRecord => ({ app, env, active: { default: { channel: 'stable' } }, activeAt: 0, activeBy: '', version: 0, versions: [], required: 1, rev: 0 });

/** The rules as the server keeps them: names in lower case, channels written out, a zero percentage gone. Returns a message when something is not valid. */
function normalize(r: RolloutRules): RolloutRules | string {
  const rel = (x: Release | undefined, what: string): Release | string => {
    const out: Release = { channel: x?.channel || 'stable', ...(x?.version ? { version: x.version } : {}) };
    if (out.version && !VERSION_RE.test(out.version)) return `${what}: "${out.version}" is not a version (letters, digits and . + _ -, at most 40)`;
    if (out.channel !== 'stable' && !CHANNEL_RE.test(out.channel)) return `${what}: "${out.channel}" is not a channel name (a lower case word such as preview)`;
    return out;
  };
  const d = rel(r.default, 'the default release');
  if (typeof d === 'string') return d;
  const next: RolloutRules = { default: d };
  const names = Object.entries(r.users ?? {});
  if (names.length > MAX_USERS) return `at most ${MAX_USERS} named users`;
  for (const [name, x] of names) {
    const n = name.trim().toLowerCase();
    if (!USER_RE.test(n)) return `"${name}" is not a username (letters, digits and . _ - @)`;
    const u = rel(x, `user ${n}`);
    if (typeof u === 'string') return u;
    next.users = { ...(next.users ?? {}), [n]: u };
  }
  if (r.percent) {
    if (!Number.isInteger(r.percent.value) || r.percent.value < 0 || r.percent.value > 100) return 'the percentage is a whole number from 0 to 100';
    const p = rel(r.percent, 'the percentage');
    if (typeof p === 'string') return p;
    if (r.percent.value > 0) next.percent = { value: r.percent.value, ...p };
  }
  return next;
}

const text = (r: RolloutRules): string => describeChange({ default: { channel: 'stable' } }, r).join('; ') || 'no one named';

export function handleRollouts(method: string, path: string, q: URLSearchParams, rawBody: string | undefined, admin: boolean, sub: string): Res | undefined {
  if (!path.startsWith('/v1/rollouts')) return undefined;
  if (!admin) return bad('only admins can see or change who gets which version of an app', 403);
  if (path === '/v1/rollouts' && method === 'GET') {
    const app = q.get('app') ?? '';
    if (!APP.test(app)) return bad('app is required, a short lower case name such as catalog');
    const rows = [...records.values()].filter((r) => r.app === app).map((r) => ({ env: r.env, users: Object.keys(r.active.users ?? {}).length, percent: r.active.percent?.value ?? 0, waiting: !!r.pending })).sort((a, b) => a.env.localeCompare(b.env));
    return { status: 200, body: { app, environments: rows } };
  }
  const m = /^\/v1\/rollouts\/([^/]+)\/([^/]+)(?:\/(approve|reject|rollback|policy|history|versions\/(\d+)\/use))?$/.exec(path);
  if (!m) return undefined;
  const [app, env, what0] = [decodeURIComponent(m[1]!), decodeURIComponent(m[2]!), m[3]];
  const what = what0?.startsWith('versions/') ? 'use' : what0;
  if (!APP.test(app)) return bad('the app is a short lower case name such as catalog');
  if (!ENV.test(env)) return bad('the environment is a short lower case name such as production');
  const rec = structuredClone(records.get(key(app, env)) ?? empty(app, env));
  const need = Math.max(1, rec.required);
  const now = Date.now();
  const save = (r: RolloutRecord): void => {
    r.rev = rec.rev + 1;
    records.set(key(app, env), r);
  };
  /** Rules come into force: a new version is kept (newest first, at most 30) and the one before becomes what Rollback puts back. */
  const activate = (r: RolloutRecord, rules: RolloutRules, by: string, via: RolloutVersion['via'], extra: Partial<RolloutVersion> = {}): void => {
    const vs = versionsOf(r);
    const n = (r.version ?? 0) + 1;
    r.previous = r.active;
    r.active = rules;
    r.activeBy = by;
    r.activeAt = now;
    r.pending = undefined;
    r.version = n;
    r.versions = [{ version: n, rules, at: now, by, via, ...extra }, ...vs].slice(0, MAX_VERSIONS);
  };
  if (method === 'GET' && !what) return { status: 200, body: { app, env, you: sub, record: rec } };
  if (method === 'GET' && what === 'history') return { status: 200, body: { history: history.get(key(app, env)) ?? [] } };
  if (what === 'policy' && method === 'PUT') {
    let b: { required?: number };
    try {
      b = JSON.parse(rawBody || '{}');
    } catch {
      b = {};
    }
    if (!b.required || !Number.isInteger(b.required) || b.required < 1 || b.required > 3) return bad('the body is {"required": 1}, how many different people a change needs: 1 to 3');
    log(app, env, now, sub, 'rollout.policy', `people needed to approve a change: ${need} -> ${b.required}`);
    rec.required = b.required;
    save(rec);
    return { status: 200, body: { app, env, record: records.get(key(app, env)), activated: false } };
  }
  if (what === 'approve' && method === 'POST') {
    const p = rec.pending;
    if (!p) return bad('there is no change waiting for approval', 409);
    if (p.approvals.some((a) => a.by === sub)) return bad('you have already approved this change', 409);
    p.approvals.push({ by: sub, at: now });
    const others = p.approvals.filter((a) => a.by !== p.by).length;
    if (need > 1 && others < need - 1) {
      log(app, env, now, sub, 'rollout.approve', `approved by ${sub}, proposed by ${p.by}: ${p.approvals.length} of ${need} people`);
      save(rec);
      return { status: 200, body: { app, env, record: records.get(key(app, env)), activated: false } };
    }
    log(app, env, now, sub, 'rollout.activate', `approved by ${sub}, proposed by ${p.by}: ${text(p.rules)}`);
    activate(rec, p.rules, p.by, 'approved', { ...(p.note ? { note: p.note } : {}), proposedBy: p.by, approvedBy: p.approvals.map((a) => a.by), ...(p.again ? { again: p.again } : {}) });
    save(rec);
    return { status: 200, body: { app, env, record: records.get(key(app, env)), activated: true } };
  }
  if (what === 'reject' && method === 'POST') {
    const p = rec.pending;
    if (!p) return bad('there is no change waiting for approval', 409);
    log(app, env, now, sub, 'rollout.reject', `rejected by ${sub}, proposed by ${p.by}: ${text(p.rules)}`);
    rec.pending = undefined;
    save(rec);
    return { status: 200, body: { app, env, record: records.get(key(app, env)), activated: false } };
  }
  if (what === 'rollback' && method === 'POST') {
    if (!rec.previous) return bad('there are no earlier rules to go back to', 409);
    const back = rec.previous;
    activate(rec, back, sub, 'rolled back'); // the rules from before the rollback become what a second rollback puts back
    log(app, env, now, sub, 'rollout.rollback', `back to: ${text(rec.active)}`);
    save(rec);
    return { status: 200, body: { app, env, record: records.get(key(app, env)), activated: true } };
  }
  /** A proposal: rules that only narrow are in force at once, any other wait for approval. `again` is the version being put back, if any. */
  const proposal = (rules: RolloutRules, noteText: string | undefined, again?: number): Res => {
    if (narrows(rec.active, rules)) {
      log(app, env, now, sub, 'rollout.activate', `${again ? `again (version ${again}): ` : ''}narrowed, in force at once: ${text(rules)}`);
      activate(rec, rules, sub, 'narrowed', { ...(noteText ? { note: noteText } : {}), ...(again ? { again } : {}) });
      save(rec);
      return { status: 200, body: { app, env, record: records.get(key(app, env)), activated: true } };
    }
    log(app, env, now, sub, 'rollout.propose', `${again ? `again (version ${again}): ` : ''}${text(rules)}${noteText ? ` note=${noteText}` : ''}`);
    rec.pending = { rules, by: sub, at: now, ...(noteText ? { note: noteText } : {}), ...(again ? { again } : {}), approvals: [] };
    save(rec);
    return { status: 200, body: { app, env, record: records.get(key(app, env)), activated: false } };
  };
  if (what === 'use' && method === 'POST') {
    const n = Number(what0?.split('/')[1]);
    const target = versionsOf(rec).find((x) => x.version === n);
    if (!target) return bad(`there is no version ${n} of these rules`, 404);
    if (sameRules(rec.active, target.rules) && !rec.pending) return bad('these are the rules already in force');
    let b: { note?: string } = {};
    try {
      b = JSON.parse(rawBody || '{}');
    } catch {
      b = {};
    }
    return proposal(target.rules, b.note || `Back to version ${n}`, n);
  }
  if (!what && method === 'PUT') {
    let b: { rules?: RolloutRules; note?: string };
    try {
      b = JSON.parse(rawBody || '{}');
    } catch {
      return bad('the body is {"rules": {...}, "note": "why"}');
    }
    if (!b.rules) return bad('the body is {"rules": {...}, "note": "why"}');
    if ((b.note ?? '').length > MAX_NOTE) return bad('the note is at most 300 characters');
    const rules = normalize(b.rules);
    if (typeof rules === 'string') return bad(rules);
    if (sameRules(rec.active, rules) && !rec.pending) return bad('these are the rules already in force');
    return proposal(rules, b.note);
  }
  return undefined;
}

