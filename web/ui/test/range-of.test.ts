import { describe, expect, it } from 'vitest';
import { rangeOf } from '../src/lib/lanes';
import type { TimelineEvent } from '../src/api/types';

const ev = (o: Partial<TimelineEvent>): TimelineEvent => ({ eventId: 'e', ts: 0, type: 'click', app: 'shell', name: 'x', severity: 'info', ...o }) as TimelineEvent;

describe('rangeOf', () => {
  it('ends where the last event or span ends', () => {
    expect(rangeOf([ev({ ts: 1000 }), ev({ ts: 5000, type: 'trace', durationMs: 4000 })])).toEqual({ start: 1000, end: 9000 });
  });

  it('does not stretch to a metric value: an LCP of 39 minutes must not squeeze the events to the left of the timeline', () => {
    expect(rangeOf([ev({ ts: 1000 }), ev({ ts: 19_000 }), ev({ ts: 5000, type: 'metric', name: 'web.lcp', durationMs: 2_354_900 })])).toEqual({ start: 1000, end: 19_000 });
  });
});
