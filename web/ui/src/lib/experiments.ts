import type { Analysis, Arm, Experiment, ExperimentStatus, Flag } from '../api/types';

export const GOAL_PRESETS: Array<{ event: string; direction: 'up' | 'down'; label: string }> = [
  { event: 'conversion', direction: 'up', label: 'Conversion (an order placed)' },
  { event: 'cart.add', direction: 'up', label: 'Add to cart' },
  { event: 'checkout.submit', direction: 'up', label: 'Checkout submitted' },
  { event: 'click.rage', direction: 'down', label: 'Rage click (fewer is better)' },
  { event: 'js.error', direction: 'down', label: 'JavaScript error (fewer is better)' },
];
export const goalLabel = (e: { event: string; direction: 'up' | 'down' }): string => GOAL_PRESETS.find((g) => g.event === e.event)?.label.replace(/ \(.*\)$/, '') ?? e.event;

export const STATUS_TEXT: Record<ExperimentStatus, string> = { draft: 'Draft', running: 'Running', ended: 'Ended' };
export const STATUS_TONE: Record<ExperimentStatus, string> = { draft: 'tone-muted', running: 'tone-good', ended: 'tone-warn' };

/** A short id made from a name: lower case, words joined by dashes. */
export function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);
}
export const KEY_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/** A fraction as a signed percentage: 0.395 is "+39.5%", -0.06 is "−6%". */
export function signed(f: number, digits = 1): string {
  const v = Math.round(f * 100 * 10 ** digits) / 10 ** digits;
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v)}%`;
}
export const percent = (f: number, digits = 1): string => `${Math.round(f * 100 * 10 ** digits) / 10 ** digits}%`;

/** A probability for a table: "98.9%", but never "100%" or "0%" for something that is only very likely or very unlikely. */
export function probability(p: number): string {
  if (p >= 0.9995) return '>99.9%';
  if (p <= 0.0005) return '<0.1%';
  return percent(p);
}

export type Verdict = { tone: 'good' | 'bad' | 'flat' | 'wait'; headline: string; detail: string };

/** What to tell the reader of an experiment: a winner, a loser, no difference yet, or too early. */
export function verdict(a: Analysis | undefined, e: Experiment): Verdict {
  if (!a) return { tone: 'wait', headline: 'Not started', detail: 'Start the experiment to begin counting sessions.' };
  if (a.srm) {
    return { tone: 'bad', headline: 'The split looks wrong', detail: 'Sessions are not divided between variants the way the weights say they should be, so these results cannot be trusted. Check that every variant is assigned and tracked the same way.' };
  }
  const total = a.arms.reduce((n, x) => n + x.sessions, 0);
  if (!a.enoughData) {
    return { tone: 'wait', headline: 'Too early to call', detail: total === 0 ? 'No session has been exposed yet.' : `Every variant needs at least 100 sessions before a winner is called. So far ${total.toLocaleString('en-US')} ${total === 1 ? 'session has' : 'sessions have'} been exposed.` };
  }
  if (a.winner) {
    const arm = a.arms.find((x) => x.key === a.winner)!;
    if (a.winner === a.baseline) return { tone: 'flat', headline: `${a.baseline} (the baseline) is the best`, detail: `No variant beat it: ${probability(arm.bestProb)} probability that it is the best.` };
    return { tone: 'good', headline: `${a.winner} is the winner`, detail: `${probability(arm.bestProb)} probability to be the best, and a modeled ${signed(arm.improvement)} change in ${goalLabel(e.goal).toLowerCase()} against ${a.baseline}${e.goal.direction === 'down' ? ' (fewer is better)' : ''}.` };
  }
  const top = [...a.arms].sort((x, y) => y.bestProb - x.bestProb)[0]!;
  return { tone: 'flat', headline: 'No clear winner yet', detail: `${top.key} is the most likely to be best at ${probability(top.bestProb)}; a winner needs 95%. Keep it running to collect more sessions, or end it if the difference does not matter.` };
}

/** Whether a change in the goal is good news, bad news or neither, given the goal's direction. */
export function armTone(arm: Arm, direction: 'up' | 'down'): 'good' | 'bad' | 'flat' {
  if (arm.improvement === 0 || (arm.low < 0 && arm.high > 0)) return 'flat'; // the interval covers 0: nothing proved
  return (arm.improvement > 0) === (direction === 'up') ? 'good' : 'bad';
}

/** The cumulative goal rate of each variant day by day, from the daily counts: what Optimize drew as the conversion rate over time. */
export function cumulative(daily: Array<{ day: number; arms: Array<{ key: string; sessions: number; goals: number }> }>, keys: string[]): Array<{ day: number; rates: Record<string, number | undefined> }> {
  const n: Record<string, number> = {};
  const x: Record<string, number> = {};
  return daily.map((d) => {
    for (const a of d.arms) {
      n[a.key] = (n[a.key] ?? 0) + a.sessions;
      x[a.key] = (x[a.key] ?? 0) + a.goals;
    }
    return { day: d.day, rates: Object.fromEntries(keys.map((k) => [k, n[k] ? x[k]! / n[k]! : undefined])) };
  });
}

/** Variant weights as shares: 50 and 30 and 20 are 50%, 30% and 20%. */
export function shares(f: Pick<Flag, 'variants'>): Array<{ key: string; share: number }> {
  const total = f.variants.reduce((s, v) => s + v.weight, 0);
  return f.variants.map((v) => ({ key: v.key, share: total > 0 ? v.weight / total : 0 }));
}

/** What is wrong with a flag as typed in the form, or ''. The server checks it again. */
export function flagProblem(f: Flag, creating: boolean): string {
  if (creating && !KEY_RE.test(f.key)) return 'The key is lower case letters, digits, - and _ (for example place-order-button).';
  if (!f.name.trim()) return 'Give the flag a name.';
  if (!(f.rollout >= 0 && f.rollout <= 100)) return 'The rollout is a percentage from 0 to 100.';
  if (f.variants.length < 2) return 'A flag has at least two variants.';
  const keys = f.variants.map((v) => v.key);
  if (keys.some((k) => !KEY_RE.test(k))) return 'Every variant key is lower case letters, digits, - and _.';
  if (new Set(keys).size !== keys.length) return 'Two variants have the same key.';
  if (f.variants.some((v) => !(v.weight >= 0))) return 'A weight cannot be negative.';
  if (f.variants.reduce((s, v) => s + v.weight, 0) <= 0) return 'At least one variant needs a weight above 0.';
  if (!keys.includes(f.default)) return 'The default must be one of the variants.';
  return '';
}

/** The rollout steps offered as buttons: a small share first, then more as it proves itself. */
export const ROLLOUT_STEPS = [5, 25, 50, 100] as const;

/** A line of the change history of a flag, from the audit trail's `flag=key enabled=true rollout=25 default=a variants=a:50,b:50`. */
export function describeFlagChange(action: string, detail: string): string {
  if (action === 'flag.delete') return 'Deleted the flag';
  const kv = Object.fromEntries(detail.split(' ').map((p) => p.split('=') as [string, string]).filter((p) => p.length === 2 && p[1] !== undefined));
  const parts = [kv.enabled === 'true' ? 'On' : kv.enabled === 'false' ? 'Off' : ''];
  if (kv.enabled === 'true' && kv.rollout) parts.push(`rollout ${kv.rollout}%`);
  if (kv.variants) parts.push(`variants ${kv.variants.replace(/,/g, ', ').replace(/:/g, ' ')}`);
  return parts.filter(Boolean).join(', ') || 'Saved';
}
