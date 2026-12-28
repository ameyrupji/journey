/**
 * Sample data for the GitHub part of a release page. Nothing is fetched: this is a preview of what pulling a release's changes from a
 * repository could look like, so the page can be shown and talked about before the integration exists.
 */
export interface DemoChange {
  number: number;
  title: string;
  author: string;
  label: 'feature' | 'fix' | 'performance' | 'chore';
}

const POOL: DemoChange[] = [
  { number: 412, title: 'Show "Price on request" when a product has no price', author: 'maria-k', label: 'fix' },
  { number: 409, title: 'Cache the product list for 30 seconds', author: 'dev-singh', label: 'performance' },
  { number: 405, title: 'Add the Complete purchase button to checkout', author: 'jlee', label: 'feature' },
  { number: 401, title: 'Guard against an empty cart on the confirmation page', author: 'maria-k', label: 'fix' },
  { number: 398, title: 'Load recommendations after the first paint', author: 'dev-singh', label: 'performance' },
  { number: 396, title: 'Bump the Spring Boot patch version', author: 'dependabot', label: 'chore' },
  { number: 390, title: 'Show the order id on the confirmation page', author: 'jlee', label: 'feature' },
];

const hash = (s: string) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);

/** A repeatable list of 4 to 6 "merged pull requests" for a release, so the same release always shows the same sample. */
export function sampleChanges(release: string): DemoChange[] {
  const h = hash(release);
  const n = 4 + (h % 3);
  const start = h % POOL.length;
  return Array.from({ length: n }, (_, i) => POOL[(start + i) % POOL.length]!);
}

export const LABEL_TEXT: Record<DemoChange['label'], string> = { feature: 'Feature', fix: 'Fix', performance: 'Performance', chore: 'Chore' };
const HEADING: Record<DemoChange['label'], string> = { feature: 'Features', fix: 'Fixes', performance: 'Performance', chore: 'Chores' };

/** The changes written as release notes, grouped like a GitHub release: a heading per kind, a line per pull request. */
export function asNotes(release: string, repo: string, changes: DemoChange[]): string {
  const groups = (['feature', 'fix', 'performance', 'chore'] as const).map((l) => [l, changes.filter((c) => c.label === l)] as const).filter(([, list]) => list.length > 0);
  const body = groups.map(([l, list]) => `${HEADING[l]}\n${list.map((c) => `- ${c.title} (#${c.number}, @${c.author})`).join('\n')}`).join('\n\n');
  return `${release}\n\n${body}\n\nAll changes: github.com/${repo}/pulls?q=is%3Apr+is%3Amerged`;
}

export const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+$/;

/** The repository setting of the GitHub preview. It is kept in this browser only (localStorage): the integration is not built, and nothing is sent anywhere. */
export interface GithubSettings {
  repo: string;
}
const KEY = 'journey.preview.github';

export function loadGithub(): GithubSettings | undefined {
  try {
    const raw = localStorage.getItem(KEY);
    const v = raw ? (JSON.parse(raw) as Partial<GithubSettings>) : undefined;
    return v?.repo && REPO_RE.test(v.repo) ? { repo: v.repo } : undefined; // anything else stored (an earlier version also kept a tag pattern) is ignored
  } catch {
    return undefined;
  }
}
export function saveGithub(s: GithubSettings | undefined): void {
  try {
    if (s) localStorage.setItem(KEY, JSON.stringify(s));
    else localStorage.removeItem(KEY);
  } catch {
    /* storage blocked: the preview just forgets it */
  }
}

