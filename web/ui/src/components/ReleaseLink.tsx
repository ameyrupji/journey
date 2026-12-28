import { releasePath } from '../lib/route';

/** A release name that links to the page of the release. Every grid that lists releases uses it. */
export function ReleaseLink({ release, bold = false }: { release: string; bold?: boolean }) {
  const a = <a href={`#${releasePath(release)}`} title={`Open release ${release}`}>{release}</a>;
  return bold ? <b>{a}</b> : a;
}
