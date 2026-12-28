import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { SessionDetail, TimelineEvent } from '../src/api/types';
import { buildRows } from '../src/components/ApiWaterfall';
import { NetworkDrawer } from '../src/components/NetworkDrawer';
import { netDetail, prettyBody } from '../src/lib/netdetail';

const client: TimelineEvent = {
  ts: 1000, type: 'trace', app: 'claims', name: 'http.request', severity: 'error', traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), durationMs: 2200,
  attrs: {
    method: 'POST', path: '/api/transfers', status: 500, statusText: 'Internal Server Error',
    requestHeaders: { 'content-type': 'application/json' }, responseHeaders: { 'x-request-id': 'r9', 'content-type': 'application/json' },
    timing: { dnsMs: 3, waitMs: 2000, downloadMs: 4 },
    requestBody: '{"amount":250,"password":"[redacted]"}', responseBody: '{"error":"balance_check_failed","status":500}',
  },
};
const server: TimelineEvent = { ts: 1010, type: 'trace', app: 'claims', name: 'POST /api/transfers', severity: 'error', traceId: client.traceId, durationMs: 2000, attrs: { 'span.kind': 'server', 'http.method': 'POST', 'http.route': '/api/transfers', 'http.status_code': 500 } };
const session = (detailApps: string[]) => ({ sessionId: 's-1', detailApps, username: 'u' }) as unknown as SessionDetail;

describe('netDetail', () => {
  it('reads headers, bodies and timing from the browser call and adds the server span', () => {
    const d = netDetail(client, server);
    expect(d).toMatchObject({ method: 'POST', path: '/api/transfers', status: 500, statusText: 'Internal Server Error', hasExtras: true });
    expect(d.responseHeaders).toEqual([['content-type', 'application/json'], ['x-request-id', 'r9']]);
    expect(d.payload).toContain('"amount": 250');
    expect(d.timing.map((t) => t.label)).toEqual(['DNS lookup', 'Waiting (server think time)', 'Download', 'Total in the browser', 'Server span', 'Network and queueing (browser − server)']);
    expect(d.timing.at(-1)!.ms).toBe(200);
  });
  it('says there are no extras for a call recorded by an older SDK', () => {
    const old: TimelineEvent = { ...client, attrs: { method: 'GET', path: '/x', status: 200 } };
    expect(netDetail(old).hasExtras).toBe(false);
  });
  it('leaves text that is not JSON as it is', () => {
    expect(prettyBody('plain')).toBe('plain');
    expect(prettyBody('')).toBeUndefined();
  });
});

describe('NetworkDrawer', () => {
  const row = buildRows([client, server])[0]!;
  it('shows Headers, Payload, Response and Timing tabs, and closes', async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<NetworkDrawer row={row} session={session(['claims'])} events={[client, server]} trace={[server]} onOpenBackend={() => {}} onClose={onClose} />);
    expect(screen.getByText('x-request-id')).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Payload' }));
    expect(screen.getByLabelText('Body')).toHaveTextContent('"amount": 250');
    await user.click(screen.getByRole('tab', { name: 'Response' }));
    expect(screen.getByLabelText('Body')).toHaveTextContent('balance_check_failed');
    await user.click(screen.getByRole('tab', { name: 'Timing' }));
    expect(screen.getByText('Waiting (server think time)')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Close network call' }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });
  it('hides the detail from a viewer without access to the app', () => {
    render(<NetworkDrawer row={row} session={session([])} events={[client, server]} trace={[server]} onOpenBackend={() => {}} onClose={() => {}} />);
    expect(screen.getByText(/needs access to that app/)).toBeInTheDocument();
    expect(screen.queryByText('x-request-id')).not.toBeInTheDocument();
  });
  it('links a failed call to its backend span, and lists the spans of the trace', async () => {
    const open = vi.fn();
    const child: TimelineEvent = { ts: 1020, type: 'trace', app: 'claims', name: 'db.query balance', severity: 'error', traceId: client.traceId, spanId: 'c'.repeat(16), durationMs: 1900, attrs: {} };
    const user = userEvent.setup();
    render(<NetworkDrawer row={row} session={session(['claims'])} events={[client, server, child]} trace={[server, child]} onOpenBackend={open} onClose={() => {}} />);
    await user.click(screen.getByRole('button', { name: /Why did it fail\? Go to the backend span/ }));
    expect(open).toHaveBeenLastCalledWith(server);
    await user.click(screen.getByRole('tab', { name: 'Backend' }));
    await user.click(within(screen.getByRole('list', { name: 'Backend spans in this trace' })).getByRole('button', { name: /db\.query balance/ }));
    expect(open).toHaveBeenLastCalledWith(child);
  });
  it('says so when no backend span joined the call', () => {
    const lone = buildRows([client])[0]!;
    render(<NetworkDrawer row={lone} session={session(['claims'])} events={[client]} trace={[]} onOpenBackend={() => {}} onClose={() => {}} />);
    expect(screen.getByText(/No backend span joined this call/)).toBeInTheDocument();
  });
});

import { serviceInfo } from '../src/lib/serviceinfo';

describe('serviceInfo', () => {
  it('lists where a request ran, and nothing for a span without the facts', () => {
    const e: TimelineEvent = { ts: 1, type: 'trace', app: 'claims', name: 'POST /x', attrs: {
      'service.version': '2.4.1', 'deployment.environment.name': 'staging', 'container.name': 'maple-checkout', 'container.image.name': 'ghcr.io/maple/api',
      'container.image.tag': '2.4.1', 'host.name': 'node-7', 'host.arch': 'aarch64', 'process.runtime.name': 'OpenJDK', 'process.runtime.version': '21', 'vcs.revision': 'abc123',
    } };
    expect(Object.fromEntries(serviceInfo(e))).toEqual({
      Release: '2.4.1', Environment: 'staging', Container: 'maple-checkout', Image: 'ghcr.io/maple/api:2.4.1', Host: 'node-7 · aarch64', Runtime: 'OpenJDK 21', Revision: 'abc123',
    });
    expect(serviceInfo({ ts: 1, type: 'trace', app: 'claims', name: 'db.query', attrs: { 'span.kind': 'internal' } })).toEqual([]);
    expect(serviceInfo({ ts: 1, type: 'trace', app: 'claims', name: 'x' })).toEqual([]);
  });
});
