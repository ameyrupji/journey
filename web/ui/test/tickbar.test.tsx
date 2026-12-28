import { fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TimelineEvent } from '../src/api/types';
import { TickBar } from '../src/components/TickBar';

const nav: TimelineEvent = { ts: 500, type: 'nav', app: 'shell', name: 'route_change', severity: 'info', attrs: { route: '/checkout' } };
const err: TimelineEvent = { ts: 900, type: 'error', app: 'shell', name: 'js.error', severity: 'error' };
const range = { start: 0, end: 1000 };

afterEach(() => vi.restoreAllMocks());

describe('TickBar markers', () => {
  const setup = () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, width: 1000, top: 0, height: 10, right: 1000, bottom: 10, x: 0, y: 0, toJSON: () => ({}) });
    const onPick = vi.fn();
    const { container } = render(<TickBar events={[nav, err]} rage={[]} range={range} onSeek={() => {}} onPick={onPick} />);
    return { onPick, input: container.querySelector('input')! };
  };
  it('a click on a marker selects its event', () => {
    const { onPick, input } = setup();
    fireEvent.click(input, { clientX: 503 });
    expect(onPick).toHaveBeenCalledWith(nav);
    fireEvent.click(input, { clientX: 897 });
    expect(onPick).toHaveBeenLastCalledWith(err);
  });
  it('a click away from every marker only seeks', () => {
    const { onPick, input } = setup();
    fireEvent.click(input, { clientX: 700 });
    expect(onPick).not.toHaveBeenCalled();
  });
});
