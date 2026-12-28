import type { EnvironmentsResponse } from '../api/types';

const NAME = /^[a-z0-9][a-z0-9._-]{0,31}$/;

/** What an admin saved, per micro app (empty until someone saves). */
const SAVED = new Map<string, string[]>();
/** Where each micro app runs in the demo data. */
const SEEN: Record<string, string[]> = { shell: ['production', 'staging', 'dev'], catalog: ['production', 'staging', 'qa', 'dev'], checkout: ['production', 'staging', 'dev'] };

export function mockEnvironments(canEdit: boolean): EnvironmentsResponse {
  const apps: EnvironmentsResponse['apps'] = {};
  for (const [app, seen] of Object.entries(SEEN)) {
    const saved = SAVED.get(app) ?? [];
    apps[app] = { saved, seen, environments: [...saved, ...seen.filter((e) => !saved.includes(e))] };
  }
  return { apps, canEdit };
}

/** Saves the order for an app; undefined when a name is not valid or listed twice. */
export function setMockEnvironments(app: string, list: unknown, canEdit: boolean): EnvironmentsResponse | undefined {
  if (!Array.isArray(list) || list.some((e) => typeof e !== 'string' || !NAME.test(e)) || new Set(list).size !== list.length) return undefined;
  SAVED.set(app, list as string[]);
  return mockEnvironments(canEdit);
}

export const resetMockEnvironments = () => SAVED.clear();
