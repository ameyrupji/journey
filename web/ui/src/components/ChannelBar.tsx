import { useEffect, useState } from 'react';
import { ApiError } from '../api/client';
import { useAuth } from '../auth';
import { CHANNEL_RE } from '../lib/rollout';
import { navigate } from '../lib/route';

/** The channel a page is about: `?channel=preview` in the address, and stable when there is none. */
export const channelParam = (params: URLSearchParams): string => {
  const c = params.get('channel') ?? '';
  return c && c !== 'stable' && CHANNEL_RE.test(c) ? c : 'stable';
};

/** Adds or drops `channel` on a query (stable is left out, so the address of a stable page does not change). */
export const withChannel = (query: string, channel: string): string => {
  const q = new URLSearchParams(query);
  if (channel && channel !== 'stable') q.set('channel', channel);
  else q.delete('channel');
  return q.toString();
};

/** What is wrong with a name for a new channel, or ''. */
export const channelProblem = (name: string, existing: string[]): string => {
  if (!name) return '';
  if (name === 'stable') return 'Stable is the channel everyone is on already.';
  if (!CHANNEL_RE.test(name)) return 'A channel name is a short lower case word, such as preview or canary (letters, digits and dashes, starting with a letter).';
  if (existing.includes(name)) return `There is a channel called ${name} already.`;
  return '';
};

/**
 * The channel of the application configuration shown. A channel is an audience track (stable, preview, canary …) with a configuration of its own: other backend URLs,
 * other request headers. Everything on the page is about the channel picked here. Admins can start a new one: it begins as a copy of the stable configuration
 * (saved as a draft, so nobody gets it until it is made active in that channel). A channel belongs to one environment: the one the page is in.
 */
export function ChannelBar({ app, channel, env = '', basePath, params, name: cfg = '' }: { app: string; channel: string; env?: string; basePath: string; params: URLSearchParams; name?: string }) {
  const { api, claims } = useAuth();
  const admin = !!claims?.journey_admin;
  const [channels, setChannels] = useState<string[]>(['stable']);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const ac = new AbortController();
    api.getAppConfigChannels(app, ac.signal, env).then(setChannels).catch(() => {});
    return () => ac.abort();
  }, [api, app, env]);
  const options = channels.includes(channel) ? channels : [...channels, channel];
  const go = (c: string, extra: Record<string, string> = {}) => {
    const next = new URLSearchParams(params);
    for (const k of ['v', 'saved', 'active', 'tab']) next.delete(k);
    for (const [k, v] of Object.entries(extra)) next.set(k, v);
    navigate(`${basePath}?${withChannel(next.toString(), c)}`);
  };
  const problem = channelProblem(name.trim(), channels);
  const create = async () => {
    const c = name.trim();
    setBusy(true);
    setError('');
    try {
      const stable = await api.getAppConfig(app, '', undefined, '', env, cfg);
      if (!stable.active) {
        setError('Stable has no active configuration yet to copy: make a version of it active first.');
        return;
      }
      await api.saveAppConfigVersion(app, '', { doc: stable.active.config, note: 'Copied from stable', base: 0 }, undefined, c, env, cfg);
      setChannels((cur) => [...cur, c]);
      setAdding(false);
      setName('');
      go(c, { created: c });
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not create the channel.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="chan-bar">
      <label>Channel{' '}
        <select value={channel} onChange={(e) => go(e.target.value)} aria-label="Channel">
          {options.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
      </label>
      {admin && !adding && <button type="button" className="ghost" onClick={() => setAdding(true)}>New channel</button>}
      {!adding && <span className="muted small">{channel === 'stable' ? 'The configuration everyone gets unless a rollout rule says otherwise.' : `A configuration of its own, for the people a rollout rule sends to ${channel}. Until it has an active version they get the stable one.`}</span>}
      {admin && adding && (
        <form className="chan-new" aria-label="New channel" onSubmit={(e) => { e.preventDefault(); if (!problem && name.trim()) void create(); }}>
          <label>Name <input value={name} onChange={(e) => setName(e.target.value.toLowerCase())} maxLength={31} placeholder="preview" aria-label="Channel name" aria-invalid={!!problem} autoComplete="off" /></label>
          <button type="submit" disabled={busy || !name.trim() || !!problem}>{busy ? 'Creating…' : 'Create from stable'}</button>
          <button type="button" className="ghost" onClick={() => { setAdding(false); setName(''); setError(''); }}>Cancel</button>
          <span className="muted small">Starts as a copy of the stable configuration, saved as a draft.</span>
          {(problem || error) && <span className="error small" role="alert">{problem || error}</span>}
        </form>
      )}
    </div>
  );
}
