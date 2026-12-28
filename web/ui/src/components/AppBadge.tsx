import { appColorIndex } from '../lib/format';

export function AppBadge({ app }: { app: string }) {
  return <span className={`badge app-${appColorIndex(app)}`}>{app}</span>;
}
