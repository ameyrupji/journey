import type { PageDim } from '../api/types';
import { MIN_SAMPLES, pct } from './pages';

export const apiFailPct = (d: Pick<PageDim, 'apiCalls' | 'apiErrors'>) => pct(d.apiErrors, d.apiCalls);

/** A group's share of all the sessions in the table. */
export const shareOf = (d: PageDim, all: PageDim[]) => pct(d.sessions, all.reduce((n, x) => n + x.sessions, 0));

/**
 * One line about how the slowest group compares with the fastest at p95 load time, for groups with enough loads to trust.
 * Nothing when there is nothing fair to compare.
 */
export function slowestGroup(dims: PageDim[] | undefined, noun: string): string | undefined {
  const usable = (dims ?? []).filter((d) => d.load.n >= MIN_SAMPLES && d.name !== 'Unknown');
  if (usable.length < 2) return undefined;
  const sorted = [...usable].sort((a, b) => a.load.p95 - b.load.p95);
  const fast = sorted[0]!;
  const slow = sorted[sorted.length - 1]!;
  if (fast.load.p95 <= 0 || slow.load.p95 / fast.load.p95 < 1.2) return `No ${noun} is much slower than another.`;
  return `${slow.name} is the slowest ${noun}: its p95 load is ${(slow.load.p95 / fast.load.p95).toFixed(1)}× ${fast.name}'s.`;
}
