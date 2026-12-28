import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { AuthProvider, useAuth } from './auth';
import { DeployBadge } from './components/DeployBadge';
import { SettingsPage } from './pages/SettingsPage';
import { CatalogEditPage, CatalogPage } from './pages/CatalogPage';
import { ConfigurationPage } from './pages/ConfigurationPage';
import { LoginPage } from './pages/LoginPage';
import { ComingSoonPage } from './pages/ComingSoonPage';
import { ExperimentDetailPage, ExperimentEditPage } from './pages/ExperimentDetailPage';
import { ExperimentsPage } from './pages/ExperimentsPage';
import { AppConfigPage, AppConfigViewPage } from './pages/AppConfigPage';
import { ContentEditPage, ContentPage } from './pages/ContentPage';
import { FlagEditPage, FlagsPage } from './pages/FlagsPage';
import { LayerEditPage, LayersPage } from './pages/LayersPage';
import { NewItemPage } from './pages/NewItemPage';
import { HeatmapsPage } from './pages/HeatmapsPage';
import { IssueDetailPage } from './pages/IssueDetailPage';
import { IssuesPage } from './pages/IssuesPage';
import { OverviewPage } from './pages/OverviewPage';
import { PageDetailPage } from './pages/PageDetailPage';
import { RecorderNewPage, RolloutEditPage, RolloutPage } from './pages/RolloutPage';
import { PagesPage } from './pages/PagesPage';
import { FeedbackPage } from './pages/FeedbackPage';
import { PerformancePage } from './pages/PerformancePage';
import { ReleaseDetailPage } from './pages/ReleaseDetailPage';
import { ReleasesPage } from './pages/ReleasesPage';
import { SessionsPage } from './pages/SessionsPage';
import { ReleaseNotesProvider } from './components/ReleaseNotes';
import { Sidebar } from './components/Sidebar';
import { SessionPage } from './pages/SessionPage';
import { isMicroApp, MicroAppProvider, useMicroAppState } from './lib/microapp';
import { EnvProvider, useEnvironments } from './lib/environments';
import { DETAIL_PARENT, menuPath, navigate, useRoute } from './lib/route';
import { ThemeToggle } from './components/ThemeToggle';

/** Shows the page once the environments are known, and loads it again when the environment shown changes. */
function EnvGate({ children }: { children: ReactNode }) {
  const { loaded, param } = useEnvironments();
  if (!loaded) return <p className="muted pad" role="status">Loading…</p>;
  return <Fragment key={param}>{children}</Fragment>;
}

function Shell() {
  const { token, claims, logout } = useAuth();
  const route = useRoute();
  const { app: microApp, setApp: setMicroApp } = useMicroAppState();
  const { param: envParam } = useEnvironments();
  // A detail page (a session, an issue, a release ...) belongs to the micro app and environment that were shown: when either changes
  // the person is moved back to the list it opened from, which now shows the new choice.
  const seenEnv = useRef(envParam);
  useEffect(() => {
    const before = seenEnv.current;
    seenEnv.current = envParam;
    const parent = DETAIL_PARENT[route.name];
    if (before && before !== envParam && parent) navigate(parent);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [envParam]);
  // A link that names a micro app (for example from an experiment to its flag) also moves the choice in the menu.
  // (Heat Maps is the exception: there `app` only says which page is open, and picking a page must not move the menu.)
  const linked = 'params' in route && route.name !== 'heatmaps' ? route.params.get('app') : null;
  useEffect(() => {
    if (isMicroApp(linked)) setMicroApp(linked);
  }, [linked, setMicroApp]);
  // Picking one in the menu replaces the app in the address, and drops the parts that belong to the previous app (version, tab, flag).
  const pickMicroApp = (a: string) => {
    const parent = DETAIL_PARENT[route.name];
    if (parent && a !== microApp) {
      setMicroApp(a);
      navigate(parent); // a detail page belongs to the micro app that was shown: the list of the new one is the place to go on
      return;
    }
    setMicroApp(a);
    const [path = '', query = ''] = window.location.hash.slice(1).split('?');
    const q = new URLSearchParams(query);
    if (path === '/pages/detail') {
      navigate('/pages'); // one page of the micro app that was shown: the list of the new one is the place to go on
      return;
    }
    if (q.has('app') || q.has('service')) {
      const drop = ['app', 'v', 'tab', 'flag', 'service']; // a backend, a version and a flag belong to the micro app that was shown
      if (path === '/heatmaps') drop.push('route', 'device', 'browser'); // the page picked belongs to the micro app that was shown
      for (const k of drop) q.delete(k);
      navigate(q.size ? `${path}?${q}` : path);
    }
  };

  useEffect(() => {
    if (!token && route.name !== 'login') navigate('/login');
    if (token && route.name === 'login') navigate('/');
  }, [token, route.name]);

  return (
    <ReleaseNotesProvider>
      <a href="#main" className="skip" onClick={(e) => { e.preventDefault(); document.getElementById('main')?.focus(); }}>
        Skip to main content
      </a>
      {!token && <div className="login-theme"><ThemeToggle /></div>}
      {!token && <DeployBadge className="deploy-fixed" />}
      <div className={`app-body${token ? ' with-menu' : ''}`}>
      {token && (
        <Sidebar
          current={menuPath(route)}
          claims={claims}
          microApp={microApp}
          onMicroApp={pickMicroApp}
          onSignOut={logout}
        />
      )}
      <main id="main" tabIndex={-1}>
        <EnvGate>
        {!token || route.name === 'login' ? (
          <LoginPage />
        ) : route.name === 'settings' ? (
          <SettingsPage />
        ) : route.name === 'catalogEdit' ? (
          <CatalogEditPage params={route.params} />
        ) : route.name === 'catalog' ? (
          <CatalogPage params={route.params} />
        ) : route.name === 'session' ? (
          <SessionPage id={route.id} />
        ) : route.name === 'configuration' ? (
          <ConfigurationPage />
        ) : route.name === 'issueDetail' ? (
          <IssueDetailPage key={route.number} number={route.number} params={route.params} />
        ) : route.name === 'issues' ? (
          <IssuesPage params={route.params} />
        ) : route.name === 'create' ? (
          <NewItemPage key={route.kind} kind={route.kind} params={route.params} />
        ) : route.name === 'flagEdit' ? (
          <FlagEditPage params={route.params} />
        ) : route.name === 'flags' ? (
          <FlagsPage params={route.params} />
        ) : route.name === 'experimentDetail' ? (
          <ExperimentDetailPage key={route.id} id={route.id} params={route.params} />
        ) : route.name === 'experimentEdit' ? (
          <ExperimentEditPage params={route.params} />
        ) : route.name === 'experiments' ? (
          <ExperimentsPage params={route.params} />
        ) : route.name === 'appconfig' ? (
          <AppConfigPage params={route.params} />
        ) : route.name === 'appconfigView' ? (
          <AppConfigViewPage params={route.params} />
        ) : route.name === 'recorder' ? (
          <RolloutPage params={route.params} recorder />
        ) : route.name === 'recorderEdit' ? (
          <RolloutEditPage params={route.params} recorder />
        ) : route.name === 'recorderNew' ? (
          <RecorderNewPage params={route.params} />
        ) : route.name === 'rolloutEdit' ? (
          <RolloutEditPage params={route.params} />
        ) : route.name === 'rollouts' ? (
          <RolloutPage params={route.params} />
        ) : route.name === 'contentEdit' ? (
          <ContentEditPage params={route.params} />
        ) : route.name === 'content' ? (
          <ContentPage params={route.params} />
        ) : route.name === 'layers' ? (
          <LayersPage params={route.params} />
        ) : route.name === 'layerEdit' ? (
          <LayerEditPage params={route.params} />
        ) : route.name === 'releaseDetail' ? (
          <ReleaseDetailPage key={route.release} release={route.release} params={route.params} />
        ) : route.name === 'releases' ? (
          <ReleasesPage params={route.params} />
        ) : route.name === 'performance' ? (
          <PerformancePage params={route.params} />
        ) : route.name === 'feedback' ? (
          <FeedbackPage params={route.params} />
        ) : route.name === 'heatmaps' ? (
          <HeatmapsPage params={route.params} />
        ) : route.name === 'pageDetail' ? (
          <PageDetailPage params={route.params} />
        ) : route.name === 'pages' ? (
          <PagesPage params={route.params} />
        ) : route.name === 'soon' ? (
          <ComingSoonPage id={route.id} />
        ) : route.name === 'sessions' ? (
          <SessionsPage params={route.params} />
        ) : (
          <OverviewPage params={route.params} />
        )}
        </EnvGate>
      </main>
      </div>
    </ReleaseNotesProvider>
  );
}

export function App({ fetchImpl }: { fetchImpl?: typeof fetch }) {
  return (
    <AuthProvider fetchImpl={fetchImpl}>
      <MicroAppProvider>
        <EnvProvider>
          <Shell />
        </EnvProvider>
      </MicroAppProvider>
    </AuthProvider>
  );
}
