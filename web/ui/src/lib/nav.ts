export interface NavItem {
  id: string;
  label: string;
  path: string;
  /** What the page will show, for the items that are not built yet. */
  blurb?: string;
  /** False for pages that are only a placeholder so far. */
  live: boolean;
  children?: NavItem[];
}
export interface NavGroup {
  label: string;
  items: NavItem[];
}

const soon = (id: string, label: string, blurb: string, children?: NavItem[]): NavItem => ({ id, label, path: `/${id}`, blurb, live: false, children });

/** The left menu. `live` pages are built; the rest open a short "coming soon" page that says what they will hold. Built pages come first in each group (the first places are the ones people read), the ones not built yet last. */
export const NAV: NavGroup[] = [
  {
    label: 'Monitor',
    items: [
      { id: 'issues', label: 'Issues', path: '/issues', live: true },
      { id: 'performance', label: 'Performance', path: '/performance', live: true },
      { id: 'feedback', label: 'Feedback', path: '/feedback', live: true },
      { id: 'releases', label: 'Releases', path: '/releases', live: true },
      soon('search', 'Search', 'One search box across sessions, issues and releases. Until then, search sessions under Sessions.'),
      soon('alerts', 'Alerts', 'Rules that notify a team when errors, latency or unmapped services cross a limit.'),
    ],
  },
  {
    label: 'Analytics',
    items: [
      { id: 'overview', label: 'Overview', path: '/', live: true },
      { id: 'pages', label: 'Pages', path: '/pages', live: true },
      { id: 'heatmaps', label: 'Heat Maps', path: '/heatmaps', live: true },
      {
        id: 'sessions',
        label: 'Sessions',
        path: '/sessions',
        live: true,
      },
      soon('flows', 'Flows', 'How users move through pages, and where they leave.'),
    ],
  },
  {
    label: 'Experiment',
    items: [
      { id: 'experiments', label: 'Experiment', path: '/experiments', live: true },
      { id: 'layers', label: 'Layers', path: '/layers', live: true },
    ],
  },
  {
    label: 'App Management',
    items: [
      { id: 'flags', label: 'Feature Flags', path: '/flags', live: true },
      { id: 'content', label: 'Dynamic Content', path: '/content', live: true },
      { id: 'appconfig', label: 'App Configuration', path: '/app-config', live: true },
      { id: 'rollouts', label: 'Version Rollout', path: '/rollouts', live: true },
    ],
  },
  {
    label: 'Administration',
    items: [
      { id: 'catalog', label: 'API Catalog', path: '/catalog', live: true },
      { id: 'configuration', label: 'Journey Configuration', path: '/configuration', live: true },
    ],
  },
];

const flat = (items: NavItem[]): NavItem[] => items.flatMap((i) => [i, ...flat(i.children ?? [])]);
export const NAV_ITEMS: NavItem[] = NAV.flatMap((g) => flat(g.items));
export const navItemFor = (id: string) => NAV_ITEMS.find((i) => i.id === id);
/** Paths that open a placeholder page. */
export const SOON_IDS = NAV_ITEMS.filter((i) => !i.live).map((i) => i.id);
