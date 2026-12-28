/** Counts the fetch calls in flight, so a client-side page change can be timed until its data has arrived. */
export class FetchTracker {
  private pending = 0;
  private total = 0;
  private waiters: Array<() => void> = [];

  /** How many calls have been started in all, so a caller can tell whether one began after a moment in time. */
  get started(): number {
    return this.total;
  }

  start(): void {
    this.pending++;
    this.total++;
  }

  end(): void {
    this.pending = Math.max(0, this.pending - 1);
    if (this.pending === 0) {
      const w = this.waiters;
      this.waiters = [];
      for (const f of w) f();
    }
  }

  /** Calls `cb` once no fetch is in flight (at once if none is), or after `maxMs` whichever comes first. */
  whenIdle(cb: () => void, maxMs: number): void {
    if (this.pending === 0) return cb();
    let done = false;
    const fire = () => {
      if (done) return;
      done = true;
      cb();
    };
    this.waiters.push(fire);
    setTimeout(fire, maxMs);
  }
}

const nextFrame = (cb: () => void) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => cb()) : setTimeout(cb, 16));

/**
 * How long a client-side page change took: from the route change until the new view has been drawn (two frames) and the
 * calls it started have finished. Like the full-load time for a page that was opened directly, this is what Journey reports
 * as a page's load time for single-page apps.
 */
export function measureRouteLoad(tracker: FetchTracker, done: (durationMs: number) => void, maxWaitMs = 10_000): void {
  const start = performance.now();
  nextFrame(() =>
    nextFrame(() =>
      tracker.whenIdle(() => nextFrame(() => done(Math.round(performance.now() - start))), maxWaitMs),
    ),
  );
}
