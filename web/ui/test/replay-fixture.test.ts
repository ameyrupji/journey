import { describe, expect, it } from 'vitest';
import { makeReplayEvents } from '../src/mock/fixtures';

// The real Replayer needs a browser (sandboxed iframe), which jsdom lacks, so check the structure rrweb expects.
describe('mock replay fixture structure', () => {
  const events = makeReplayEvents('claims', 1_000_000);
  type N = { type: number; id: number; childNodes?: N[] };
  const ids: number[] = [];
  const walk = (n: N) => {
    ids.push(n.id);
    n.childNodes?.forEach(walk);
  };
  const snapshot = events.find((e) => e.type === 2)!;
  walk((snapshot.data as { node: N }).node);

  it('starts with Meta then FullSnapshot and is time ordered', () => {
    expect(events[0]!.type).toBe(4);
    expect(events[1]!.type).toBe(2);
    for (let i = 1; i < events.length; i++) expect(events[i]!.timestamp).toBeGreaterThanOrEqual(events[i - 1]!.timestamp);
    expect(events[events.length - 1]!.timestamp - events[0]!.timestamp).toBeGreaterThan(20_000);
  });
  it('has unique node ids and incremental events only reference existing nodes', () => {
    expect(new Set(ids).size).toBe(ids.length);
    for (const e of events.filter((x) => x.type === 3)) {
      const d = e.data as { source: number; id?: number; positions?: Array<{ id: number }> };
      if (d.id !== undefined) expect(ids).toContain(d.id);
      d.positions?.forEach((p) => expect(ids).toContain(p.id));
    }
  });
});
