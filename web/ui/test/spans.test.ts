import { describe, expect, it } from 'vitest';
import type { TimelineEvent } from '../src/api/types';
import { hasNesting, nestSpans } from '../src/lib/spans';

const sp = (name: string, ts: number, spanId: string, parent?: string): TimelineEvent => ({
  ts, type: 'trace', app: 'checkout', name, spanId, ...(parent ? { attrs: { parentSpanId: parent } } : {}),
});
const shape = (rows: ReturnType<typeof nestSpans>) => rows.map((r) => `${'-'.repeat(r.depth)}${r.event.name}`);

describe('nestSpans', () => {
  const server = sp('POST /api/checkout', 1, 's');
  const inv = sp('inventory.reserve', 2, 'i', 's');
  const db = sp('db.query stock', 3, 'd', 'i');
  const pay = sp('payments.authorize', 5, 'p', 's');
  const http = sp('POST demo-pay', 6, 'h', 'p');

  it('puts each child under its parent, in start order, with depth', () => {
    // given out of order
    expect(shape(nestSpans([http, db, pay, server, inv]))).toEqual(['POST /api/checkout', '-inventory.reserve', '--db.query stock', '-payments.authorize', '--POST demo-pay']);
  });

  it('counts children and hides the descendants of a collapsed span', () => {
    const rows = nestSpans([server, inv, db, pay, http], new Set(['i']));
    expect(shape(rows)).toEqual(['POST /api/checkout', '-inventory.reserve', '-payments.authorize', '--POST demo-pay']);
    expect(rows[1]).toMatchObject({ children: 1, collapsed: true });
    expect(rows[0]).toMatchObject({ children: 2, collapsed: false });
  });

  it('treats a span whose parent is elsewhere (browser, another service, filtered out) as a root', () => {
    const rows = nestSpans([sp('GET /a', 1, 'a', 'browser-span'), sp('GET /b', 2, 'b')]);
    expect(rows.map((r) => r.depth)).toEqual([0, 0]);
  });

  it('is flat for events without detail (no span ids or parents)', () => {
    const bare: TimelineEvent[] = [{ ts: 2, type: 'trace', app: 'x', name: 'b' }, { ts: 1, type: 'trace', app: 'x', name: 'a' }];
    expect(shape(nestSpans(bare))).toEqual(['a', 'b']);
    expect(hasNesting(bare)).toBe(false);
  });

  it('never loops or loses spans on bad data', () => {
    const a = sp('a', 1, 'a', 'b');
    const b = sp('b', 2, 'b', 'a');
    const self = sp('self', 3, 'c', 'c');
    expect(nestSpans([a, b, self])).toHaveLength(3);
  });

  it('keeps log events (no span id) as roots in time order among the spans', () => {
    const log: TimelineEvent = { ts: 4, type: 'log', app: 'checkout', name: 'backend.log' };
    expect(shape(nestSpans([server, inv, log]))).toEqual(['POST /api/checkout', '-inventory.reserve', 'backend.log']);
  });

  it('knows when there is any nesting', () => {
    expect(hasNesting([server, inv])).toBe(true);
    expect(hasNesting([server, sp('x', 2, 'x', 'unknown')])).toBe(false);
  });
});
