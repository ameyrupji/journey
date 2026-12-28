import { useEffect, useState, type ReactNode } from 'react';
import { ApiError } from '../api/client';
import { useAuth } from '../auth';
import { contentId } from '../lib/content';
import { useMicroApp } from '../lib/microapp';
import { LIST_PATH, navigate, type CreateKind } from '../lib/route';
import { ServiceForm } from './CatalogPage';
import { BLANK as BLANK_CONTENT, ContentForm } from './ContentPage';
import { ExperimentForm } from './ExperimentsPage';
import { BLANK as BLANK_FLAG, FlagForm } from './FlagsPage';
import { LayerForm } from './LayersPage';
import { channelParam } from '../components/ChannelBar';
import { NewConfigurationForm, VersionEditor } from './AppConfigPage';
import { RolloutEditor } from './RolloutPage';
import { nameParam } from '../lib/appconfig';
import { useEnvironments } from '../lib/environments';

const TITLE: Record<CreateKind, { title: string; list: string; what: string }> = {
  flag: { title: 'New Flag', list: 'Feature Flags', what: 'flags' },
  content: { title: 'New Content', list: 'Dynamic Content', what: 'content' },
  layer: { title: 'New Layer', list: 'Layers', what: 'layers' },
  experiment: { title: 'New Experiment', list: 'Experiments', what: 'experiments' },
  appconfig: { title: 'New Configuration Version', list: 'App Configuration', what: 'the configuration' },
  configuration: { title: 'New Configuration', list: 'App Configuration', what: 'configurations' },
  rollout: { title: 'Propose a Change', list: 'Version Rollout', what: 'who gets which version of an app' },
  service: { title: 'Add a Service', list: 'API Catalog', what: 'the catalog' },
};
/** Kinds that belong to one micro app, which is the one picked in the left menu. */
const PER_APP: CreateKind[] = ['flag', 'content', 'layer', 'appconfig', 'configuration', 'rollout'];
const ENV_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

const back = (kind: CreateKind, query = '') => navigate(`${LIST_PATH[kind]}${query}`);

/** The first or next version of a configuration: loads the version it starts from, then opens the editor. */
function NewVersion({ app, service, channel, base, env, name }: { app: string; service: string; channel: string; base: number; env: string; name: string }) {
  const { api } = useAuth();
  const [doc, setDoc] = useState<Record<string, unknown> | undefined>(base ? undefined : {});
  const [error, setError] = useState('');
  useEffect(() => {
    if (!base) {
      setDoc({});
      return;
    }
    const ac = new AbortController();
    setDoc(undefined);
    setError('');
    api
      .getAppConfigVersion(app, service, base, undefined, ac.signal, channel, env, name)
      .then((d) => setDoc(d.doc))
      .catch((e: unknown) => {
        if ((e as Error).name !== 'AbortError') setError(e instanceof ApiError ? e.message : 'Could not load the version.');
      });
    return () => ac.abort();
  }, [api, app, service, channel, base, env, name]);
  if (error) return <p role="alert" className="error">{error}</p>;
  if (!doc) return <p className="muted">Loading…</p>;
  const svc = `${`&env=${encodeURIComponent(env)}`}${service ? `&service=${encodeURIComponent(service)}` : ''}${name ? `&name=${encodeURIComponent(name)}` : ''}${channel !== 'stable' ? `&channel=${encodeURIComponent(channel)}` : ''}`;
  return (
    <VersionEditor
      key={`${service}-${name}-${channel}-${base}`}
      name={name}
      app={app}
      service={service}
      channel={channel}
      env={env}
      base={base}
      baseDoc={doc}
      onCancel={() => navigate(`/app-config/view?app=${encodeURIComponent(app)}${svc}`)}
      onSaved={(v, activated) => navigate(`/app-config/view?app=${encodeURIComponent(app)}${svc}&v=${v.version}&saved=${v.version}&active=${activated ? 1 : 0}`)}
    />
  );
}

/**
 * The page that creates one new item. Every "New …" button in the left menu opens one of these, so no list page holds a form for a
 * new item. It saves, then goes back to the list with a note, or to the new item when it has a page of its own.
 */
export function NewItemPage({ kind, params }: { kind: CreateKind; params: URLSearchParams }) {
  const { claims } = useAuth();
  const app = useMicroApp(params, true);
  const t = TITLE[kind];
  const { selected } = useEnvironments();
  const asked = params.get('env') ?? '';
  const env = ENV_RE.test(asked) ? asked : ENV_RE.test(selected(app)) ? selected(app) : 'production';
  const admin = !!claims?.journey_admin;
  const q = (s: string) => encodeURIComponent(s);
  const inEnv = `?app=${q(app)}&env=${q(env)}`; // where Back and Cancel return to: the list of the same app and environment
  let body: ReactNode;
  if (!admin) {
    body = <p className="notice small" role="status"><span aria-hidden="true">🔒</span> Only admins can create or change {t.what}.</p>;
  } else if (kind === 'flag') {
    body = <FlagForm initial={BLANK_FLAG(app)} creating env={env} onCancel={() => back('flag', inEnv)} onSaved={(f) => back('flag', `${inEnv}&saved=${q(f.name)}`)} />;
  } else if (kind === 'content') {
    body = <ContentForm initial={BLANK_CONTENT(app)} creating env={env} onCancel={() => back('content', inEnv)} onSaved={(i) => back('content', `${inEnv}&saved=${q(contentId(i.key, i.locale))}`)} />;
  } else if (kind === 'layer') {
    body = <LayerForm app={app} onCancel={() => back('layer')} onCreated={(l) => back('layer', `?saved=${q(l.name)}`)} />;
  } else if (kind === 'experiment') {
    body = <ExperimentForm onCancel={() => back('experiment')} onSaved={(e) => navigate(`/experiments/${e.id}`)} />;
  } else if (kind === 'rollout') {
    body = <RolloutEditor app={app} env={env} />;
  } else if (kind === 'configuration') {
    body = <NewConfigurationForm app={app} channel={channelParam(params)} env={env} />;
  } else if (kind === 'appconfig') {
    body = <NewVersion name={nameParam(params)} app={app} service={params.get('service') ?? ''} channel={channelParam(params)} env={env} base={Number(params.get('base')) || 0} />;
  } else {
    body = <ServiceForm initialService={params.get('service') ?? ''} onCancel={() => back('service')} onSaved={() => back('service')} />;
  }
  return (
    <div className="new-page">
      <p className="small"><a href={kind === 'rollout' ? `#/rollouts?app=${encodeURIComponent(app)}` : kind === 'configuration' ? `#/app-config?app=${encodeURIComponent(app)}&env=${encodeURIComponent(env)}${channelParam(params) !== 'stable' ? `&channel=${encodeURIComponent(channelParam(params))}` : ''}` : kind === 'appconfig' ? `#/app-config/view?app=${encodeURIComponent(app)}&env=${encodeURIComponent(env)}${nameParam(params) ? `&name=${encodeURIComponent(nameParam(params))}` : ''}${params.get('service') ? `&service=${encodeURIComponent(params.get('service')!)}` : ''}${channelParam(params) !== 'stable' ? `&channel=${encodeURIComponent(channelParam(params))}` : ''}` : kind === 'flag' || kind === 'content' ? `#${LIST_PATH[kind]}${inEnv}` : `#${LIST_PATH[kind]}`}>← {t.list}</a></p>
      <div className="catalog-head">
        <div>
          <h1>{t.title}</h1>
          {PER_APP.includes(kind) && <p className="muted small">In the micro app <b>{app}</b>{(kind === 'flag' || kind === 'content' || kind === 'appconfig' || kind === 'configuration') && <>, in the <b>{env}</b> environment</>}{kind === 'rollout' && <>, in the <b>{env}</b> environment: who gets which version, and which channel its configuration comes from. It starts from the rules in force</>}{kind === 'configuration' && <>{channelParam(params) !== 'stable' ? <>, in the <b>{channelParam(params)}</b> channel</> : null}</>}{kind === 'appconfig' && <>{nameParam(params) ? <>, for the configuration <b>{nameParam(params)}</b></> : null}{params.get('service') ? <>, for the backend <b>{params.get('service')}</b></> : null}{channelParam(params) !== 'stable' ? <>, in the <b>{channelParam(params)}</b> channel</> : null}, starting from {Number(params.get('base')) ? <>version {Number(params.get('base'))}</> : 'nothing'}</>}. Change it in the app list in the left menu.</p>}
        </div>
      </div>
      {body}
    </div>
  );
}
