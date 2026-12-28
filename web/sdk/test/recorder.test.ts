import { beforeEach, describe, expect, it, vi } from 'vitest';

const stop = vi.fn();
const recordMock = vi.fn(() => stop);
vi.mock('rrweb', () => ({ record: (...a: unknown[]) => recordMock(...(a as [])) }));

import { Recorder, buildRecordOptions } from '../src/recorder';

beforeEach(() => {
  recordMock.mockClear();
  stop.mockClear();
});

describe('buildRecordOptions (privacy defaults)', () => {
  it('masks all inputs and all text', () => {
    const o = buildRecordOptions({ maskAllInputs: true, maskTextSelector: '*' }, () => {});
    expect(o.maskAllInputs).toBe(true);
    expect(o.maskTextSelector).toBe('*');
    expect(o.recordCanvas).toBe(false);
  });
  it('passes blockSelector only when given', () => {
    expect('blockSelector' in buildRecordOptions({ maskAllInputs: true, maskTextSelector: '*' }, () => {})).toBe(false);
    expect(buildRecordOptions({ maskAllInputs: true, maskTextSelector: '*', blockSelector: '.phi' }, () => {}).blockSelector).toBe('.phi');
  });
});

describe('Recorder', () => {
  it('starts once and stops', () => {
    const r = new Recorder({ maskAllInputs: true, maskTextSelector: '*' }, () => {});
    r.start();
    r.start();
    expect(recordMock).toHaveBeenCalledTimes(1);
    expect(r.active).toBe(true);
    r.stop();
    expect(stop).toHaveBeenCalled();
    expect(r.active).toBe(false);
  });

  it('records with the build the loader returns, and with the bundled rrweb when the loader fails or returns nothing', async () => {
    const mine = vi.fn(() => stop);
    const a = new Recorder({ maskAllInputs: true, maskTextSelector: '*' }, () => {}, async () => mine as never);
    a.start();
    expect(a.active).toBe(true); // starting counts as active
    await vi.waitFor(() => expect(mine).toHaveBeenCalledTimes(1));
    expect(recordMock).not.toHaveBeenCalled();
    a.stop();
    const b = new Recorder({ maskAllInputs: true, maskTextSelector: '*' }, () => {}, async () => { throw new Error('not built'); });
    b.start();
    await vi.waitFor(() => expect(recordMock).toHaveBeenCalledTimes(1));
    const c = new Recorder({ maskAllInputs: true, maskTextSelector: '*' }, () => {}, async () => undefined);
    c.start();
    await vi.waitFor(() => expect(recordMock).toHaveBeenCalledTimes(2));
  });
  it('does not start when it was stopped while the build was loading', async () => {
    let give!: (f: never) => void;
    const late = vi.fn(() => stop);
    const r = new Recorder({ maskAllInputs: true, maskTextSelector: '*' }, () => {}, () => new Promise((res) => { give = res as never; }));
    r.start();
    r.stop();
    give(late as never);
    await new Promise((res) => setTimeout(res, 0));
    expect(late).not.toHaveBeenCalled();
    expect(recordMock).not.toHaveBeenCalled();
    expect(r.active).toBe(false);
  });
});
