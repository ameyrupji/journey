import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { TimelineEvent } from '../src/api/types';
import { EventList } from '../src/components/EventList';

const mk = (i: number, app: string, extra: Partial<TimelineEvent> = {}): TimelineEvent => ({
  ts: 1_000_000 + i * 1000,
  type: 'trace',
  app,
  name: 'http.request',
  attrs: { path: `/api/${i}`, method: 'GET', status: 200 },
  traceId: `trace${i}`,
  durationMs: 40,
  ...extra,
});

const events = [mk(0, 'claims'), mk(1, 'billing'), mk(2, 'claims', { type: 'error', name: 'js.error', severity: 'error' })];
const base = { originTs: 1_000_000, sessionId: 'sess-12345678', followSelection: false, empty: 'nothing here' };

describe('EventList', () => {
  it('shows a lock and accessible text for rows without detail access', () => {
    render(<EventList {...base} events={events} detailApps={['claims']} onSelect={() => {}} />);
    const options = screen.getAllByRole('option');
    expect(options).toHaveLength(3);
    expect(options[1]).toHaveClass('locked');
    expect(options[1]).toHaveAccessibleName(/Detail restricted/);
    expect(within(options[0]!).getByText(/GET \/api\/0/)).toBeInTheDocument();
    expect(within(options[1]!).queryByText(/\/api\/1/)).not.toBeInTheDocument(); // detail stays hidden
  });

  it('selects on Enter and Space, including locked rows (they still seek the replay)', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(<EventList {...base} events={events} detailApps={['claims']} onSelect={onSelect} />);
    const options = screen.getAllByRole('option');
    options[0]!.focus();
    await user.keyboard('{Enter}');
    expect(onSelect).toHaveBeenLastCalledWith(events[0]);
    options[1]!.focus();
    await user.keyboard(' ');
    expect(onSelect).toHaveBeenLastCalledWith(events[1]);
  });

  it('marks the selected row and labels errors', () => {
    render(<EventList {...base} events={events} detailApps={['*']} selected={events[2]} onSelect={() => {}} />);
    const options = screen.getAllByRole('option');
    expect(options[2]).toHaveAttribute('aria-selected', 'true');
    expect(options[2]).toHaveClass('is-selected');
    expect(within(options[2]!).getByText('ERROR')).toBeInTheDocument();
  });

  it('virtualizes long lists', () => {
    const many = Array.from({ length: 5000 }, (_, i) => mk(i, 'claims'));
    render(<EventList {...base} events={many} detailApps={['*']} onSelect={() => {}} />);
    expect(screen.getAllByRole('option').length).toBeLessThan(100);
  });

  it('explains an empty list', () => {
    render(<EventList {...base} events={[]} detailApps={[]} onSelect={() => {}} />);
    expect(screen.getByText('nothing here')).toBeInTheDocument();
  });
});
