import { DEPLOY_INFO, DEPLOY_LABEL } from '../config';

/** "AWS" (and where) on a copy that was published to AWS; nothing on the dev server. */
export function DeployBadge({ className = '' }: { className?: string }) {
  if (!DEPLOY_LABEL) return null;
  const [where, ...rest] = DEPLOY_LABEL.split(' · ');
  return (
    <span className={`deploy-badge ${className}`.trim()} title={DEPLOY_INFO || DEPLOY_LABEL} data-testid="deploy-badge">
      <strong>{where}</strong>
      {rest.length > 0 && <span> {rest.join(' · ')}</span>}
    </span>
  );
}
