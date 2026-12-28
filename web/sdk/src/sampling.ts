import { readSampleDecision, writeSampleDecision } from './session';

/**
 * Decides whether a session's replay is recorded. Non-sampled sessions record nothing until the
 * first error, which upgrades the session (recording starts with a fresh full snapshot), so error
 * sessions are always kept. Events (the timeline) are always sent regardless.
 */
export class ReplaySampler {
  readonly sampled: boolean;
  private upgraded = false;

  constructor(rate: number, storage?: Storage, rng: () => number = Math.random) {
    const stored = storage === undefined ? readSampleDecision() : readSampleDecision(storage);
    if (stored !== undefined) {
      this.sampled = stored;
    } else {
      const r = Number.isFinite(rate) ? Math.min(1, Math.max(0, rate)) : 1;
      this.sampled = r >= 1 || rng() < r;
      if (storage === undefined) writeSampleDecision(this.sampled);
      else writeSampleDecision(this.sampled, storage);
    }
  }

  get shouldRecord(): boolean {
    return this.sampled || this.upgraded;
  }

  /** Returns true when this call turned recording on. */
  upgradeOnError(): boolean {
    if (this.shouldRecord) return false;
    this.upgraded = true;
    return true;
  }
}
