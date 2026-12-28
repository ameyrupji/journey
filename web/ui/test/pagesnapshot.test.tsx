import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const replayerCalls: string[] = [];
vi.mock('rrweb', () => ({
  Replayer: class {
    wrapper = (() => {
      const w = document.createElement('div');
      const f = document.createElement('iframe');
      f.setAttribute('width', '1000');
      f.setAttribute('height', '600');
      w.appendChild(f);
      return w;
    })();
    constructor(public events: Array<{ timestamp: number }>, public opts: { root: HTMLElement }) {
      opts.root.appendChild(this.wrapper);
      replayerCalls.push('new');
    }
    getMetaData() {
      const first = this.events[0]!.timestamp;
      const last = this.events[this.events.length - 1]!.timestamp;
      return { startTime: first, endTime: last, totalTime: last - first };
    }
    pause(t?: number) {
      replayerCalls.push(`pause:${t}`);
    }
    destroy() {
      replayerCalls.push('destroy');
    }
  },
}));
vi.mock('rrweb/dist/style.css', () => ({}));

import { AuthProvider } from '../src/auth';
import { fitSnapshot, SNAPSHOT_SESSIONS } from '../src/lib/snapshot';
import { createMockFetch } from '../src/mock/handler';
import { HeatmapsPage } from '../src/pages/HeatmapsPage';
import { admin } from './helpers';

describe('fitSnapshot', () => {
  it('shrinks the page to the stage and gives the stage the page’s own shape', () => {
    expect(fitSnapshot(500, 1000, 3000)).toEqual({ scale: 0.5, aspect: 3 });
    expect(fitSnapshot(0, 1000, 3000)).toEqual({ scale: 0, aspect: 3 }); // not laid out yet: no scale, but the shape is known
    expect(fitSnapshot(500, 0, 3000)).toEqual({ scale: 0, aspect: 0 }); // no page width: nothing to say
  });
  it('keeps very short and very long pages within limits', () => {
    expect(fitSnapshot(500, 1000, 100).aspect).toBe(0.4);
    expect(fitSnapshot(500, 1000, 50_000).aspect).toBe(12);
  });
  it('tries a few sessions, not all of them', () => {
    expect(SNAPSHOT_SESSIONS).toBe(3);
  });
});

const noRecordings = (): typeof fetch => {
  const inner = createMockFetch(0);
  return ((input: RequestInfo | URL, init?: RequestInit) =>
    /\/replay\?app=/.test(String(input)) ? Promise.resolve(new Response(JSON.stringify({ chunks: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })) : inner(input, init)) as typeof fetch;
};

describe('the page behind the heat map', () => {
  beforeEach(() => {
    sessionStorage.setItem('journey.ui.token', admin());
    replayerCalls.length = 0;
  });
  const renderMap = (f: typeof fetch) =>
    render(
      <AuthProvider fetchImpl={f}>
        <HeatmapsPage params={new URLSearchParams()} />
      </AuthProvider>,
    );

  it('replays one of the page’s sessions behind the map, and says where the picture came from and that it is masked', async () => {
    renderMap(createMockFetch(0));
    expect(await screen.findByText(/from a recording of session/, undefined, { timeout: 4000 })).toHaveTextContent(/text and inputs masked/);
    expect(replayerCalls).toContain('new');
    expect(replayerCalls.some((c) => c.startsWith('pause:'))).toBe(true); // stopped at a moment the page was on screen
    expect(document.querySelector('.hm-snap')).not.toBeNull();
  });

  it('sizes the map from a frame as wide as the map, so the shape is the page’s own and spots placed by percent stay on their elements', async () => {
    renderMap(createMockFetch(0));
    await screen.findByRole('group', { name: /map of/ });
    const stage = document.querySelector('.hm-stage')!;
    expect(stage.parentElement).toHaveClass('hm-frame'); // percentage padding is worked out from the parent's width, so the parent must be the map's width
    expect((stage as HTMLElement).style.paddingBottom).toMatch(/%$/);
  });

  it('can be turned off, which leaves the blank page and stops the replay', async () => {
    const user = userEvent.setup();
    renderMap(createMockFetch(0));
    await screen.findByText(/from a recording of session/, undefined, { timeout: 4000 });
    await user.click(screen.getByRole('checkbox', { name: 'Show the page behind the map' }));
    expect(screen.getByText(/Spots are placed on a blank page\./)).toBeInTheDocument();
    expect(document.querySelector('.hm-snap')).toBeNull();
    await waitFor(() => expect(replayerCalls).toContain('destroy'));
  });

  it('falls back to the blank page, and says so, when none of the sessions has a recording', async () => {
    renderMap(noRecordings());
    expect(await screen.findByText(/No recording of this page was available/, undefined, { timeout: 4000 })).toBeInTheDocument();
    expect(replayerCalls).not.toContain('new'); // nothing to replay
    expect(document.querySelectorAll('.hm-cell').length).toBeGreaterThan(0); // the map itself still shows
  });
});
