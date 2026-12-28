import { useAuth } from '../auth';
import { ThemeToggle } from '../components/ThemeToggle';
import { Avatar, displayName } from '../components/UserMenu';

/** What the signed-in user can see and do. Read only: access comes from the sign-in token. */
export function SettingsPage() {
  const { claims } = useAuth();
  const apps = claims?.journey_admin ? ['all apps'] : (claims?.journey_apps ?? []);
  return (
    <div className="settings-page">
      <h1>Settings</h1>
      <section className="panel" aria-label="Profile">
        <div className="settings-profile">
          <Avatar claims={claims} />
          <div>
            <b>{displayName(claims) || 'Signed in'}</b>
            <p className="muted small">{claims?.journey_admin ? 'Admin: can edit the API catalog and see every app\'s detail.' : 'Can read the API catalog.'}</p>
          </div>
        </div>
        <dl className="settings-list">
          <div><dt>Detail access</dt><dd>{apps.length ? apps.join(', ') : 'none (skeleton only)'}</dd></div>
          <div><dt>Session expires</dt><dd>{claims?.exp ? new Date(claims.exp * 1000).toLocaleString() : 'unknown'}</dd></div>
          <div><dt>Theme</dt><dd><ThemeToggle /></dd></div>
        </dl>
      </section>
    </div>
  );
}
