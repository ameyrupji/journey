import { useEffect, useState } from 'react';
import { SOON_IDS } from './nav';

/** What a "New …" page creates. Each has its own page, so a list never carries a form for a new item. */
export type CreateKind = 'flag' | 'content' | 'layer' | 'experiment' | 'appconfig' | 'configuration' | 'rollout' | 'service';
/** The page of a kind of item, and the list it belongs to. */
export const CREATE_PATH: Record<CreateKind, string> = { flag: '/flags/new', content: '/content/new', layer: '/layers/new', experiment: '/experiments/new', appconfig: '/app-config/new', configuration: '/app-config/new-config', rollout: '/rollouts/new', service: '/catalog/new' };
export const LIST_PATH: Record<CreateKind, string> = { flag: '/flags', content: '/content', layer: '/layers', experiment: '/experiments', appconfig: '/app-config', configuration: '/app-config', rollout: '/rollouts', service: '/catalog' };

export type Route =
  | { name: 'overview'; params: URLSearchParams }
  | { name: 'sessions'; params: URLSearchParams }
  | { name: 'session'; id: string }
  | { name: 'login' }
  | { name: 'catalog'; params: URLSearchParams }
  | { name: 'catalogEdit'; params: URLSearchParams }
  | { name: 'pages'; params: URLSearchParams }
  | { name: 'pageDetail'; params: URLSearchParams }
  | { name: 'heatmaps'; params: URLSearchParams }
  | { name: 'issues'; params: URLSearchParams }
  | { name: 'issueDetail'; number: number; params: URLSearchParams }
  | { name: 'performance'; params: URLSearchParams }
  | { name: 'feedback'; params: URLSearchParams }
  | { name: 'releases'; params: URLSearchParams }
  | { name: 'releaseDetail'; release: string; params: URLSearchParams }
  | { name: 'flags'; params: URLSearchParams }
  | { name: 'flagEdit'; params: URLSearchParams }
  | { name: 'experiments'; params: URLSearchParams }
  | { name: 'experimentDetail'; id: string; params: URLSearchParams }
  | { name: 'experimentEdit'; params: URLSearchParams }
  | { name: 'layers'; params: URLSearchParams }
  | { name: 'layerEdit'; params: URLSearchParams }
  | { name: 'content'; params: URLSearchParams }
  | { name: 'contentEdit'; params: URLSearchParams }
  | { name: 'appconfig'; params: URLSearchParams }
  | { name: 'appconfigView'; params: URLSearchParams }
  | { name: 'rollouts'; params: URLSearchParams }
  | { name: 'rolloutEdit'; params: URLSearchParams }
  | { name: 'recorder'; params: URLSearchParams }
  | { name: 'recorderEdit'; params: URLSearchParams }
  | { name: 'recorderNew'; params: URLSearchParams }
  | { name: 'create'; kind: CreateKind; params: URLSearchParams }
  | { name: 'configuration' }
  | { name: 'settings' }
  | { name: 'soon'; id: string };

export function parseHash(hash: string): Route {
  const raw = hash.replace(/^#/, '') || '/';
  const [path = '/', query = ''] = raw.split('?');
  const m = /^\/sessions\/([^/]+)$/.exec(path);
  if (m?.[1]) return { name: 'session', id: decodeURIComponent(m[1]) };
  const issue = /^\/issues\/(\d+)$/.exec(path);
  if (issue?.[1]) return { name: 'issueDetail', number: Number(issue[1]), params: new URLSearchParams(query) };
  if (path === '/issues') return { name: 'issues', params: new URLSearchParams(query) };
  const made = (Object.entries(CREATE_PATH) as Array<[CreateKind, string]>).find(([, p]) => p === path);
  if (made) return { name: 'create', kind: made[0], params: new URLSearchParams(query) };
  // Changing an existing item has a page of its own, like creating one (the experiment's comes before the pattern that would read "edit" as an id).
  if (path === '/flags/edit') return { name: 'flagEdit', params: new URLSearchParams(query) };
  if (path === '/content/edit') return { name: 'contentEdit', params: new URLSearchParams(query) };
  if (path === '/experiments/edit') return { name: 'experimentEdit', params: new URLSearchParams(query) };
  if (path === '/catalog/edit') return { name: 'catalogEdit', params: new URLSearchParams(query) };
  const exp = /^\/experiments\/([a-z0-9][a-z0-9_-]*)$/.exec(path);
  if (exp?.[1]) return { name: 'experimentDetail', id: exp[1], params: new URLSearchParams(query) };
  if (path === '/experiments') return { name: 'experiments', params: new URLSearchParams(query) };
  if (path === '/flags') return { name: 'flags', params: new URLSearchParams(query) };
  if (path === '/app-config') return { name: 'appconfig', params: new URLSearchParams(query) };
  if (path === '/app-config/view') return { name: 'appconfigView', params: new URLSearchParams(query) }; // one configuration of the micro app: its document, versions and audit log
  if (path === '/rollouts') return { name: 'rollouts', params: new URLSearchParams(query) };
  // The recorder (rrweb) rollout, under Journey Configuration: the same pages as Version Rollout, for the recorder of an app.
  if (path === '/configuration/recorder') return { name: 'recorder', params: new URLSearchParams(query) };
  if (path === '/configuration/recorder/edit') return { name: 'recorderEdit', params: new URLSearchParams(query) };
  if (path === '/configuration/recorder/new') return { name: 'recorderNew', params: new URLSearchParams(query) };
  if (path === '/rollouts/edit') return { name: 'rolloutEdit', params: new URLSearchParams(query) }; // changing one rule (everyone else, or a named user), on a page of its own
  if (path === '/content') return { name: 'content', params: new URLSearchParams(query) };
  if (path === '/layers') return { name: 'layers', params: new URLSearchParams(query) };
  if (path === '/layers/edit') return { name: 'layerEdit', params: new URLSearchParams(query) }; // changing one layer, on a page of its own like creating one
  const rel = /^\/releases\/([^/]+)$/.exec(path);
  if (rel?.[1]) return { name: 'releaseDetail', release: decodeURIComponent(rel[1]), params: new URLSearchParams(query) };
  if (path === '/releases') return { name: 'releases', params: new URLSearchParams(query) };
  if (path === '/performance') return { name: 'performance', params: new URLSearchParams(query) };
  if (path === '/feedback') return { name: 'feedback', params: new URLSearchParams(query) };
  if (path === '/login') return { name: 'login' };
  if (path === '/settings') return { name: 'settings' };
  if (path === '/catalog') return { name: 'catalog', params: new URLSearchParams(query) };
  if (path === '/configuration') return { name: 'configuration' };
  if (path === '/heatmaps') return { name: 'heatmaps', params: new URLSearchParams(query) };
  if (path === '/pages/detail') return { name: 'pageDetail', params: new URLSearchParams(query) };
  if (path === '/pages') return { name: 'pages', params: new URLSearchParams(query) };
  if (path === '/sessions') return { name: 'sessions', params: new URLSearchParams(query) };
  const soon = /^\/([a-z-]+)$/.exec(path)?.[1];
  if (soon && SOON_IDS.includes(soon)) return { name: 'soon', id: soon };
  return { name: 'overview', params: new URLSearchParams(query) };
}

/** The list a detail page opens from: where the person goes back to when the micro app or the environment changes under it. */
export const DETAIL_PARENT: Partial<Record<Route['name'], string>> = {
  session: '/sessions',
  issueDetail: '/issues',
  releaseDetail: '/releases',
  experimentDetail: '/experiments',
  appconfigView: '/app-config',
  pageDetail: '/pages',
  layerEdit: '/layers', // another micro app has no such layer
  rolloutEdit: '/rollouts',
  experimentEdit: '/experiments',
  flagEdit: '/flags', // …or flag
  contentEdit: '/content', // …or content item
};

/** The menu path a route belongs to (a session opens under Sessions). Empty for pages with no menu entry. */
export function menuPath(route: Route): string {
  switch (route.name) {
    case 'overview': return '/';
    case 'sessions':
    case 'session': return '/sessions';
    case 'issues':
    case 'issueDetail': return '/issues'; // an issue opens under Issues
    case 'performance': return '/performance';
    case 'feedback': return '/feedback';
    case 'releases':
    case 'releaseDetail': return '/releases'; // a release opens under Releases
    case 'flags':
    case 'flagEdit': return '/flags'; // editing a flag opens under Feature flags
    case 'experiments':
    case 'experimentDetail':
    case 'experimentEdit': return '/experiments'; // an experiment, and its edit page, open under Experiment
    case 'layers':
    case 'layerEdit': return '/layers'; // editing a layer opens under Layers
    case 'content':
    case 'contentEdit': return '/content';
    case 'appconfig':
    case 'appconfigView': return '/app-config'; // one configuration opens under App configuration
    case 'rollouts':
    case 'rolloutEdit': return '/rollouts'; // editing a rule opens under Version Rollout
    case 'catalog':
    case 'catalogEdit': return '/catalog';
    case 'heatmaps': return '/heatmaps';
    case 'configuration':
    case 'recorder':
    case 'recorderEdit':
    case 'recorderNew': return '/configuration'; // the recorder's rollout opens under Journey Configuration
    case 'pages':
    case 'pageDetail': return '/pages'; // a page opens under Pages
    case 'create': return LIST_PATH[route.kind]; // a new item opens under the list it will join
    case 'soon': return `/${route.id}`;
    default: return '';
  }
}

/** The address of a release's page; `editing` opens it with the notes editor already open. */
export const releasePath = (release: string, editing = false): string => `/releases/${encodeURIComponent(release)}${editing ? '?edit=1' : ''}`;

export function navigate(path: string): void {
  window.location.hash = path;
}

export function useRoute(): Route {
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));
  useEffect(() => {
    const on = () => setRoute(parseHash(window.location.hash));
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return route;
}
