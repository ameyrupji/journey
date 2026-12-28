import type { Release, RolloutProposal, RolloutRecord, RolloutRules, RolloutVersion } from '../api/types';

/** Version rollout: who gets which release of a micro app (a version, and the channel whose configuration goes with it). The rules are evaluated on the server (services/internal/rollout); this is what the page needs to show and compare them. */

export const CHANNEL_RE = /^[a-z][a-z0-9-]{0,30}$/;
export const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,39}$/;
export const USER_RE = /^[\w.@-]{1,64}$/;
export const MAX_NOTE = 300;
export const MAX_USERS = 500;

/** The channel a release is in ("" is stable). */
export const channelOf = (r: Release | undefined): string => r?.channel || 'stable';

/** "1.2.0 · green"; the version is "newest" when the rule leaves it to the app. */
export const releaseText = (r: Release | undefined): string => `${r?.version || 'newest'} · ${channelOf(r)}`;

export const sameRelease = (a: Release | undefined, b: Release | undefined): boolean => (a?.version ?? '') === (b?.version ?? '') && channelOf(a) === channelOf(b);

/** Lower case, trimmed, no empty names, once each. */
export function parseNames(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/[\s,;]+/)) {
    const n = raw.trim().toLowerCase();
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}

/** The first thing wrong with a name, or ''. */
export const nameProblem = (n: string): string => (USER_RE.test(n) ? '' : `“${n}” is not a username (letters, digits and . _ - @)`);

export const releaseProblem = (r: Release, what: string): string => {
  if (r.version && !VERSION_RE.test(r.version)) return `${what}: “${r.version}” is not a version (letters, digits and . + _ -, at most 40)`;
  if (channelOf(r) !== 'stable' && !CHANNEL_RE.test(channelOf(r))) return `${what}: “${r.channel}” is not a channel name`;
  return '';
};

/** True when moving from `old` to `next` only takes people back towards what they have now (the same rule as the server): such a change takes effect at once. */
export function narrows(old: RolloutRules, next: RolloutRules): boolean {
  if (!sameRelease(old.default, next.default)) return false;
  for (const [name, rel] of Object.entries(next.users ?? {})) {
    const o = old.users?.[name];
    if (!o || !sameRelease(o, rel)) return false;
  }
  if (next.percent && next.percent.value > 0) {
    if (!old.percent || !sameRelease(old.percent, next.percent) || next.percent.value > old.percent.value) return false;
  }
  return true;
}

export const sameRules = (a: RolloutRules, b: RolloutRules): boolean => {
  const norm = (r: RolloutRules) => ({
    d: releaseText(r.default),
    u: Object.entries(r.users ?? {}).map(([n, x]) => `${n}=${releaseText(x)}`).sort(),
    p: r.percent && r.percent.value > 0 ? `${r.percent.value}%${releaseText(r.percent)}` : '',
  });
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
};

/** What a change does, line by line: the default, each named user added, moved or removed, and the percentage. */
export function describeChange(old: RolloutRules, next: RolloutRules): string[] {
  const out: string[] = [];
  if (!sameRelease(old.default, next.default)) out.push(`Everyone else gets ${releaseText(next.default)} (was ${releaseText(old.default)})`);
  const ou = old.users ?? {};
  const nu = next.users ?? {};
  const added = Object.keys(nu).filter((n) => !ou[n]);
  const moved = Object.keys(nu).filter((n) => ou[n] && !sameRelease(ou[n], nu[n]));
  const removed = Object.keys(ou).filter((n) => !nu[n]);
  const group = (names: string[]) => (names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', '));
  if (added.length) {
    const byRelease = new Map<string, string[]>();
    for (const n of added) byRelease.set(releaseText(nu[n]), [...(byRelease.get(releaseText(nu[n])) ?? []), n]);
    for (const [rel, names] of byRelease) out.push(`${names.length === 1 ? names[0] : `${names.length} users (${group(names)})`} get${names.length === 1 ? 's' : ''} ${rel}`);
  }
  for (const n of moved) out.push(`${n} now gets ${releaseText(nu[n])} (was ${releaseText(ou[n])})`);
  if (removed.length) out.push(`${removed.length === 1 ? removed[0] : `${removed.length} users (${group(removed)})`} no longer named: ${removed.length === 1 ? 'follows' : 'follow'} the default`);
  const op = old.percent && old.percent.value > 0 ? old.percent : undefined;
  const np = next.percent && next.percent.value > 0 ? next.percent : undefined;
  if (np && (!op || op.value !== np.value || !sameRelease(op, np))) out.push(`${np.value}% of everyone else get ${releaseText(np)}${op ? ` (was ${op.value}%${sameRelease(op, np) ? '' : ` of ${releaseText(op)}`})` : ''}`);
  if (!np && op) out.push(`No percentage any more (was ${op.value}% of ${releaseText(op)})`);
  return out;
}

/** How far a waiting change has got: the approvals that count and how many are needed. With one person needed, anyone's yes counts (the proposer's too); with more, only other people's. */
export function approvalsOf(rec: Pick<RolloutRecord, 'required'>, p: RolloutProposal): { have: number; need: number; people: string } {
  const need = Math.max(1, rec.required) === 1 ? 1 : rec.required - 1;
  const have = rec.required <= 1 ? p.approvals.length : p.approvals.filter((a) => a.by !== p.by).length;
  return { have, need, people: rec.required <= 1 ? '1 person' : `${rec.required} people, you included` };
}

/** The versions named anywhere in the rules, for the version suggestions. */
export function versionsIn(...rules: Array<RolloutRules | undefined>): string[] {
  const set = new Set<string>();
  for (const r of rules) {
    if (!r) continue;
    if (r.default.version) set.add(r.default.version);
    if (r.percent?.version) set.add(r.percent.version);
    for (const u of Object.values(r.users ?? {})) if (u.version) set.add(u.version);
  }
  return [...set].sort();
}

/** The line the audit trail shows for a step, without the environment it starts with. */
export function historyText(action: string, detail: string): string {
  const d = detail.replace(/^env=\S+\s?/, '');
  const verb: Record<string, string> = {
    'rollout.propose': 'proposed',
    'rollout.approve': 'approved',
    'rollout.activate': 'put in force',
    'rollout.reject': 'rejected',
    'rollout.rollback': 'rolled back',
    'rollout.policy': 'changed the approvals needed',
  };
  return `${verb[action] ?? action}: ${d}`;
}

/**
 * Every set of rules that has been in force, newest first, with the one in force first. A record from before versions were kept (or one with none yet)
 * has no list: what is in force, and the rules before it, stand in so the Versions tab is never empty when something is in force.
 */
export function versionsOf(rec: Pick<RolloutRecord, 'active' | 'activeAt' | 'activeBy' | 'previous' | 'versions' | 'version' | 'rev'>): RolloutVersion[] {
  if (rec.versions && rec.versions.length > 0) return rec.versions;
  if (rec.rev === 0 && rec.activeAt === 0) return [];
  const n = rec.version && rec.version > 0 ? rec.version : rec.previous ? 2 : 1;
  const out: RolloutVersion[] = [{ version: n, rules: rec.active, at: rec.activeAt, by: rec.activeBy, via: 'approved' }];
  if (rec.previous && n > 1) out.push({ version: n - 1, rules: rec.previous, at: 0, by: '', via: 'approved' });
  return out;
}

/** The number of the version in force: the first of the list. */
export const activeVersion = (vs: RolloutVersion[]): number => vs[0]?.version ?? 0;

/** One line of what a set of rules says: "default 1.1.0 · stable, 3 named users". */
export function rulesSummary(r: RolloutRules): string {
  const n = Object.keys(r.users ?? {}).length;
  const parts = [`default ${releaseText(r.default)}`];
  if (n > 0) parts.push(`${n} named ${n === 1 ? 'user' : 'users'}`);
  if (r.percent && r.percent.value > 0) parts.push(`${r.percent.value}% share`);
  return parts.join(', ');
}

/** How a set of rules came to be in force: who proposed and approved it, or that it was narrowed or rolled back, and what it put back. */
export function viaText(v: RolloutVersion): string {
  const again = v.again ? `Put back v${v.again}: ` : '';
  if (v.via === 'narrowed') return `${again}narrowed by ${v.by}, in force at once`;
  if (v.via === 'rolled back') return `Rolled back by ${v.by}${v.again ? ` to v${v.again}` : ''}`;
  const proposer = v.proposedBy || v.by;
  const approvers = v.approvedBy ?? [];
  return `${again}${again ? 'proposed' : 'Proposed'} by ${proposer || 'someone'}${approvers.length ? `, approved by ${approvers.join(', ')}` : ''}`;
}
