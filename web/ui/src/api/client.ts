import { ENV_PATHS, envParam } from '../lib/envstate';
import type {
  EnvironmentsResponse,
  AppReleasesResponse,
  FeedbackSurveysResponse,
  CaptureSetting,
  CaptureSettings,
  CatalogFields,
  ConfigResponse,
  ConfigTargets,
  ConfigVersion,
  ConfigVersionDetail,
  RolloutChange,
  RolloutResponse,
  RolloutRules,
  CatalogService,
  ContentItem,
  ContentRow,
  HistoryEntry,
  Experiment,
  ExperimentDetail,
  ExperimentRow,
  Flag,
  FlagsResponse,
  Layer,
  LayerRow,
  IssueDetail,
  IssueOccurrence,
  IssueState,
  ErrorCaptureSetting,
  ErrorCaptureSettings,
  IssueSourceSetting,
  IssueSourceSettings,
  IssuesParams,
  IssuesResponse,
  FeedbackCommentsResponse,
  FeedbackResponse,
  PerformanceResponse,
  ReleaseNote,
  ReleasesResponse,
  OverviewPeriod,
  HeatmapParams,
  Heatmap,
  PageDetail,
  PageSessionsParams,
  PageSessionsResponse,
  PagesParams,
  PagesResponse,
  ReplayChunkRef,
  RrwebEvent,
  SearchParams,
  SearchResult,
  SessionDetail,
  TimelineParams,
  TimelineResponse,
} from './types';

/** `&service=…` for a backend's configuration, nothing for the micro app's own. */
const serviceQuery = (service: string): string => (service ? `&service=${encodeURIComponent(service)}` : '');
/** `environment=…` for the calls of Feature Flags, Dynamic Content and Application Configuration (production is the environment when none is named). */
const envQuery = (env?: string): string => (env ? `environment=${encodeURIComponent(env)}` : '');
/** `?service=…&channel=…&environment=…` for the application configuration calls (stable is the channel when none is named). */
const scopeQuery = (service: string, channel: string, env = '', name = ''): string => [...(service ? [`service=${encodeURIComponent(service)}`] : []), ...(name && name !== 'default' ? [`name=${encodeURIComponent(name)}`] : []), ...(channel && channel !== 'stable' ? [`channel=${encodeURIComponent(channel)}`] : []), ...(env ? [envQuery(env)] : [])].join('&');
const withQuery = (path: string, q: string): string => (q ? `${path}${path.includes('?') ? '&' : '?'}${q}` : path);

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface QueryApiOptions {
  baseUrl: string;
  getToken: () => string | undefined;
  onUnauthorized?: () => void;
  fetchImpl?: typeof fetch;
}

export class QueryApi {
  private readonly base: string;

  constructor(private readonly o: QueryApiOptions) {
    this.base = o.baseUrl.replace(/\/+$/, '');
  }

  private async get<T>(path: string, signal?: AbortSignal): Promise<T> {
    const token = this.o.getToken();
    const env = envParam();
    if (env && ENV_PATHS.test(path)) path += `${path.includes('?') ? '&' : '?'}env=${encodeURIComponent(env)}`; // one environment of each micro app
    const res = await (this.o.fetchImpl ?? fetch)(path.startsWith('http') ? path : `${this.base}${path}`, {
      headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      signal,
    });
    if (res.status === 401) {
      this.o.onUnauthorized?.();
      throw new ApiError(401, 'Your session has expired. Please sign in again.');
    }
    if (res.status === 403) throw new ApiError(403, 'You do not have access to this data.');
    if (res.status === 404) throw new ApiError(404, 'Not found.');
    if (!res.ok) throw new ApiError(res.status, `Request failed (${res.status}).`);
    return (await res.json()) as T;
  }

  /** A write. Unlike reads, it shows the server's own message for a refused edit (too long, not an admin). */
  private async send<T>(path: string, method: 'PUT' | 'POST' | 'DELETE', body: unknown, signal?: AbortSignal): Promise<T> {
    const token = this.o.getToken();
    const res = await (this.o.fetchImpl ?? fetch)(`${this.base}${path}`, {
      method,
      headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal,
    });
    if (res.status === 401) {
      this.o.onUnauthorized?.();
      throw new ApiError(401, 'Your session has expired. Please sign in again.');
    }
    if (!res.ok) {
      const msg = ((await res.json().catch(() => ({}))) as { error?: string }).error;
      throw new ApiError(res.status, res.status === 403 ? 'Only admins can change this.' : msg ?? `Request failed (${res.status}).`);
    }
    return (res.status === 204 ? undefined : await res.json()) as T;
  }

  /** One page in depth: its sessions, where the time goes, and how it does by browser, device and OS. */
  async getPageDetail(p: { app: string; route: string; from?: number; to?: number }, signal?: AbortSignal): Promise<PageDetail> {
    const q = new URLSearchParams({ app: p.app, route: p.route });
    if (p.from !== undefined) q.set('from', String(p.from));
    if (p.to !== undefined) q.set('to', String(p.to));
    return this.get<PageDetail>(`/v1/pages/detail?${q}`, signal);
  }

  /** The issues (errors grouped into numbered, open or closed items) with occurrences in the period, for the apps the caller may see in detail. */
  async getIssues(p: IssuesParams = {}, signal?: AbortSignal): Promise<IssuesResponse> {
    const q = new URLSearchParams();
    if (p.state) q.set('state', p.state);
    if (p.source) q.set('source', p.source);
    if (p.app) q.set('app', p.app);
    if (p.q) q.set('q', p.q);
    if (p.sort) q.set('sort', p.sort);
    if (p.from !== undefined) q.set('from', String(p.from));
    if (p.to !== undefined) q.set('to', String(p.to));
    return this.get<IssuesResponse>(`/v1/issues?${q}`, signal);
  }

  /** One issue: how often it happened, the latest occurrences and the releases it happened in. */
  async getIssue(number: number, p: { from?: number; to?: number } = {}, signal?: AbortSignal): Promise<IssueDetail> {
    const q = new URLSearchParams();
    if (p.from !== undefined) q.set('from', String(p.from));
    if (p.to !== undefined) q.set('to', String(p.to));
    return this.get<IssueDetail>(`/v1/issues/${number}?${q}`, signal);
  }

  /** More of an issue's latest events, newest first: `limit` (10 by default, at most 50) from `offset`. */
  async getIssueEvents(number: number, p: { from?: number; to?: number; limit?: number; offset?: number } = {}, signal?: AbortSignal): Promise<{ events: IssueOccurrence[]; more: boolean; offset: number }> {
    const q = new URLSearchParams();
    if (p.from !== undefined) q.set('from', String(p.from));
    if (p.to !== undefined) q.set('to', String(p.to));
    if (p.limit !== undefined) q.set('limit', String(p.limit));
    if (p.offset) q.set('offset', String(p.offset));
    return this.get(`/v1/issues/${number}/events?${q}`, signal);
  }

  /** Close, ignore or reopen an issue. */
  async setIssueState(number: number, state: IssueState, signal?: AbortSignal): Promise<{ number: number; state: IssueState; closedAt?: number; closedBy?: string; ignoredAt?: number; ignoredBy?: string }> {
    return this.send(`/v1/issues/${number}/state`, 'PUT', { state }, signal);
  }

  /** Which kinds of error are captured at all, for each app suite. */
  async getErrorCapture(signal?: AbortSignal): Promise<ErrorCaptureSettings> {
    return this.get<ErrorCaptureSettings>('/v1/settings/errors', signal);
  }

  /** Stop or restart capturing kinds of error for a suite (admins only); the kinds not named stay as they are. */
  async setErrorCapture(suite: string, change: Partial<Pick<ErrorCaptureSetting, 'javascript' | 'api' | 'backend'>>, signal?: AbortSignal): Promise<ErrorCaptureSetting> {
    return this.send<ErrorCaptureSetting>(`/v1/settings/errors/${encodeURIComponent(suite)}`, 'PUT', change, signal);
  }

  /** Which kinds of error become issues, for each app suite. */
  async getIssueSettings(signal?: AbortSignal): Promise<IssueSourceSettings> {
    return this.get<IssueSourceSettings>('/v1/settings/issues', signal);
  }

  /** Switch kinds of error on or off as issues for a suite (admins only); the kinds not named stay as they are. */
  async setIssueSettings(suite: string, change: Partial<Pick<IssueSourceSetting, 'javascript' | 'api' | 'backend'>>, signal?: AbortSignal): Promise<IssueSourceSetting> {
    return this.send<IssueSourceSetting>(`/v1/settings/issues/${encodeURIComponent(suite)}`, 'PUT', change, signal);
  }

  /** The releases that ran in [from, to), how many sessions were on each over time, and the sessions still on an older release after the latest went out. */
  async getReleases(p: { from: number; to: number; bucket: 'hour' | 'day'; app?: string }, signal?: AbortSignal): Promise<ReleasesResponse> {
    const q = new URLSearchParams({ from: String(p.from), to: String(p.to), bucket: p.bucket });
    if (p.app) q.set('app', p.app);
    return this.get<ReleasesResponse>(`/v1/releases?${q}`, signal);
  }

  /** The release notes of every release that has some, and whether the caller may edit them. */
  async getReleaseNotes(signal?: AbortSignal): Promise<{ notes: ReleaseNote[]; canEdit: boolean }> {
    return this.get('/v1/release-notes', signal);
  }

  /** Set the notes of a release (admins only); empty text removes them. */
  async putReleaseNotes(release: string, notes: string, signal?: AbortSignal): Promise<ReleaseNote> {
    return this.send<ReleaseNote>(`/v1/release-notes/${encodeURIComponent(release)}`, 'PUT', { notes }, signal);
  }

  /** The versions each micro app deployed in [from, to), up to 400 days. */
  /** The environments of each micro app, highest (production) first. */
  async getEnvironments(signal?: AbortSignal): Promise<EnvironmentsResponse> {
    return this.get<EnvironmentsResponse>('/v1/settings/environments', signal);
  }

  /** Saves the order of an app's environments, highest first (admins). Answers like `getEnvironments`. */
  async putEnvironments(app: string, environments: string[]): Promise<EnvironmentsResponse> {
    return this.send<EnvironmentsResponse>(`/v1/settings/environments/${encodeURIComponent(app)}`, 'PUT', { environments });
  }

  async getAppReleases(p: { from: number; to: number }, signal?: AbortSignal): Promise<AppReleasesResponse> {
    return this.get<AppReleasesResponse>(`/v1/app-releases?from=${p.from}&to=${p.to}`, signal);
  }

  /** Page and API speed and error numbers for [from, to) over time, and for each release that ran in it. */
  async getPerformance(p: { from: number; to: number; bucket: 'hour' | 'day'; app?: string }, signal?: AbortSignal): Promise<PerformanceResponse> {
    const q = new URLSearchParams({ from: String(p.from), to: String(p.to), bucket: p.bucket });
    if (p.app) q.set('app', p.app);
    return this.get<PerformanceResponse>(`/v1/performance?${q}`, signal);
  }

  /** NPS answers for [from, to) by day or month, by score, and for each release that had answers in it. */
  async getFeedback(p: { from: number; to: number; bucket: 'day' | 'month'; app?: string }, signal?: AbortSignal): Promise<FeedbackResponse> {
    const q = new URLSearchParams({ from: String(p.from), to: String(p.to), bucket: p.bucket });
    if (p.app) q.set('app', p.app);
    return this.get<FeedbackResponse>(`/v1/feedback?${q}`, signal);
  }

  /** CSAT, CES and task completion for [from, to) by day or month (numbers only, open to every signed-in user). */
  async getFeedbackSurveys(p: { from: number; to: number; bucket: 'day' | 'month'; app?: string }, signal?: AbortSignal): Promise<FeedbackSurveysResponse> {
    const q = new URLSearchParams({ from: String(p.from), to: String(p.to), bucket: p.bucket });
    if (p.app) q.set('app', p.app);
    return this.get<FeedbackSurveysResponse>(`/v1/feedback/surveys?${q}`, signal);
  }

  /** The newest answers that have a comment: only of the apps the user has detail access to. */
  async getFeedbackComments(p: { from: number; to: number; app?: string; limit?: number; cursor?: string }, signal?: AbortSignal): Promise<FeedbackCommentsResponse> {
    const q = new URLSearchParams({ from: String(p.from), to: String(p.to) });
    if (p.app) q.set('app', p.app);
    if (p.limit) q.set('limit', String(p.limit));
    if (p.cursor) q.set('cursor', p.cursor);
    return this.get<FeedbackCommentsResponse>(`/v1/feedback/responses?${q}`, signal);
  }

  /** The feature flags of a micro app, with the sessions shown each variant in the period. */
  async getFlags(p: { app: string; from?: number; to?: number; environment?: string }, signal?: AbortSignal): Promise<FlagsResponse> {
    const q = new URLSearchParams({ app: p.app });
    if (p.environment) q.set('environment', p.environment);
    if (p.from !== undefined) q.set('from', String(p.from));
    if (p.to !== undefined) q.set('to', String(p.to));
    return this.get<FlagsResponse>(`/v1/flags?${q}`, signal);
  }

  /** Create or change a flag (admins only). */
  async putFlag(f: Flag, signal?: AbortSignal, environment?: string): Promise<Flag> {
    const { app, key, ...body } = f;
    return this.send<Flag>(withQuery(`/v1/flags/${encodeURIComponent(app)}/${encodeURIComponent(key)}`, envQuery(environment)), 'PUT', body, signal);
  }

  async deleteFlag(app: string, key: string, signal?: AbortSignal, environment?: string): Promise<void> {
    await this.send(withQuery(`/v1/flags/${encodeURIComponent(app)}/${encodeURIComponent(key)}`, envQuery(environment)), 'DELETE', undefined, signal);
  }

  async getLayers(app: string, signal?: AbortSignal): Promise<{ layers: LayerRow[]; canEdit: boolean }> {
    return this.get(`/v1/layers?app=${encodeURIComponent(app)}`, signal);
  }

  async putLayer(l: Layer, signal?: AbortSignal): Promise<Layer> {
    const { app, id, ...body } = l;
    return this.send<Layer>(`/v1/layers/${encodeURIComponent(app)}/${encodeURIComponent(id)}`, 'PUT', body, signal);
  }

  async deleteLayer(app: string, id: string, signal?: AbortSignal): Promise<void> {
    await this.send(`/v1/layers/${encodeURIComponent(app)}/${encodeURIComponent(id)}`, 'DELETE', undefined, signal);
  }

  /** The experiments of an app (every app when none is given), newest first. */
  async getExperiments(app?: string, signal?: AbortSignal): Promise<{ experiments: ExperimentRow[]; canEdit: boolean }> {
    return this.get(`/v1/experiments${app ? `?app=${encodeURIComponent(app)}` : ''}`, signal);
  }

  async getExperiment(id: string, signal?: AbortSignal): Promise<ExperimentDetail> {
    return this.get(`/v1/experiments/${encodeURIComponent(id)}`, signal);
  }

  /** Create or change an experiment (admins only). A draft can change fully; a started one only its name and hypothesis. */
  async putExperiment(e: Partial<Experiment> & { id: string }, signal?: AbortSignal): Promise<Experiment> {
    const { id, ...body } = e;
    return this.send<Experiment>(`/v1/experiments/${encodeURIComponent(id)}`, 'PUT', body, signal);
  }

  /** Start a draft, or end a running experiment. `at` (epoch ms, in the past) says when it really began or ended. */
  async setExperimentRunning(id: string, action: 'start' | 'end', at?: number, signal?: AbortSignal): Promise<Experiment> {
    return this.send<Experiment>(`/v1/experiments/${encodeURIComponent(id)}/${action}`, 'POST', at ? { at } : undefined, signal);
  }

  async deleteExperiment(id: string, signal?: AbortSignal): Promise<void> {
    await this.send(`/v1/experiments/${encodeURIComponent(id)}`, 'DELETE', undefined, signal);
  }

  /** The dynamic content of a micro app, with where each item is in its life (live, scheduled, expired or off). */
  async getContent(app: string, signal?: AbortSignal, environment?: string): Promise<{ items: ContentRow[]; canEdit: boolean; now: number }> {
    return this.get(withQuery(`/v1/content?app=${encodeURIComponent(app)}`, envQuery(environment)), signal);
  }

  /** Create or change a content item (admins only); it is live in apps within about a minute. */
  async putContent(item: ContentItem, signal?: AbortSignal, environment?: string): Promise<ContentItem> {
    const id = item.locale ? `${item.key}@${item.locale}` : item.key;
    const { app, ...body } = item;
    return this.send<ContentItem>(withQuery(`/v1/content/${encodeURIComponent(app)}/${encodeURIComponent(id)}`, envQuery(environment)), 'PUT', body, signal);
  }

  async deleteContent(app: string, id: string, signal?: AbortSignal, environment?: string): Promise<void> {
    await this.send(withQuery(`/v1/content/${encodeURIComponent(app)}/${encodeURIComponent(id)}`, envQuery(environment)), 'DELETE', undefined, signal);
  }

  /** The changes made to a flag (admins only). */
  async getFlagHistory(app: string, key: string, signal?: AbortSignal, environment?: string): Promise<HistoryEntry[]> {
    return (await this.get<{ history: HistoryEntry[] }>(withQuery(`/v1/flags/${encodeURIComponent(app)}/${encodeURIComponent(key)}/history`, envQuery(environment)), signal)).history;
  }

  /** The changes made to a content item (admins only). */
  async getContentHistory(app: string, id: string, signal?: AbortSignal, environment?: string): Promise<HistoryEntry[]> {
    return (await this.get<{ history: HistoryEntry[] }>(withQuery(`/v1/content/${encodeURIComponent(app)}/${encodeURIComponent(id)}/history`, envQuery(environment)), signal)).history;
  }

  /**
   * The application configuration of a micro app: the active version (any signed-in user) and, for admins, every version. With `service`, the
   * configuration of one of its backend services instead (admins only), which has its own versions.
   */
  async getAppConfig(app: string, service = '', signal?: AbortSignal, channel = '', environment = '', name = ''): Promise<ConfigResponse> {
    return this.get(withQuery(`/v1/app-config?app=${encodeURIComponent(app)}`, scopeQuery(service, channel, environment, name)), signal);
  }

  /** What a micro app has a configuration for (admins only): its browser document and each backend, with the active and newest version of each, in a channel. */
  async getAppConfigTargets(app: string, signal?: AbortSignal, channel = '', environment = ''): Promise<ConfigTargets> {
    return this.get(withQuery(`/v1/app-config/targets?app=${encodeURIComponent(app)}`, scopeQuery('', channel, environment)), signal);
  }

  /** The names of the configurations an app has a version of in a channel and environment, `default` first (any signed-in user). */
  async getAppConfigNames(app: string, signal?: AbortSignal, channel = '', environment = ''): Promise<string[]> {
    return (await this.get<{ names: string[] }>(withQuery(`/v1/app-config/names?app=${encodeURIComponent(app)}`, scopeQuery('', channel, environment)), signal)).names;
  }

  /** The channels a micro app has a configuration in, stable first. */
  async getAppConfigChannels(app: string, signal?: AbortSignal, environment = ''): Promise<string[]> {
    return (await this.get<{ channels: string[] }>(withQuery(`/v1/app-config/channels?app=${encodeURIComponent(app)}`, envQuery(environment)), signal)).channels;
  }

  /** One version with its document, what it changed, and where every element came from (admins only). `against` also compares it with another version. */
  async getAppConfigVersion(app: string, service: string, version: number, against?: number, signal?: AbortSignal, channel = '', environment = '', name = ''): Promise<ConfigVersionDetail> {
    const q = [scopeQuery(service, channel, environment, name), ...(against ? [`against=${against}`] : [])].filter(Boolean).join('&');
    return this.get(withQuery(`/v1/app-config/${encodeURIComponent(app)}/versions/${version}`, q), signal);
  }

  /** Save an edit as a new version (admins only). It is a draft, and nothing reads it, unless `activate` is true. In a channel, the first version creates the channel. */
  async saveAppConfigVersion(app: string, service: string, body: { doc: unknown; note?: string; base?: number; activate?: boolean }, signal?: AbortSignal, channel = '', environment = '', name = ''): Promise<ConfigVersion> {
    return this.send<ConfigVersion>(withQuery(`/v1/app-config/${encodeURIComponent(app)}/versions`, scopeQuery(service, channel, environment, name)), 'POST', body, signal);
  }

  /** Make a version the active one (admins only): it is what browsers (or the backend) get within about a minute. Also how to roll back. */
  async activateAppConfigVersion(app: string, service: string, version: number, signal?: AbortSignal, channel = '', environment = '', name = ''): Promise<{ app: string; active: number; previous: number }> {
    return this.send(withQuery(`/v1/app-config/${encodeURIComponent(app)}/versions/${version}/activate`, scopeQuery(service, channel, environment, name)), 'POST', undefined, signal);
  }

  /** The versions saved and the activations of an app (or of one of its backends), from the audit trail (admins only). */
  async getAppConfigAudit(app: string, service = '', signal?: AbortSignal, channel = '', environment = '', name = ''): Promise<HistoryEntry[]> {
    return (await this.get<{ history: HistoryEntry[] }>(withQuery(`/v1/app-config/${encodeURIComponent(app)}/audit`, scopeQuery(service, channel, environment, name)), signal)).history;
  }

  // ---- Version rollout (admins only: the rules name people)

  /** The rules in force for an app in an environment, the change waiting for approval and what to go back to. */
  async getRollout(app: string, env: string, signal?: AbortSignal): Promise<RolloutResponse> {
    return this.get(`/v1/rollouts/${encodeURIComponent(app)}/${encodeURIComponent(env)}`, signal);
  }

  /** Propose new rules. A change that only narrows what people get takes effect at once; any other waits for approval. */
  async proposeRollout(app: string, env: string, body: { rules: RolloutRules; note?: string }, signal?: AbortSignal): Promise<RolloutChange> {
    return this.send(`/v1/rollouts/${encodeURIComponent(app)}/${encodeURIComponent(env)}`, 'PUT', body, signal);
  }

  async approveRollout(app: string, env: string, signal?: AbortSignal): Promise<RolloutChange> {
    return this.send(`/v1/rollouts/${encodeURIComponent(app)}/${encodeURIComponent(env)}/approve`, 'POST', undefined, signal);
  }

  async rejectRollout(app: string, env: string, signal?: AbortSignal): Promise<RolloutChange> {
    return this.send(`/v1/rollouts/${encodeURIComponent(app)}/${encodeURIComponent(env)}/reject`, 'POST', undefined, signal);
  }

  /** Put back the rules from before the last change, at once. */
  async rollbackRollout(app: string, env: string, signal?: AbortSignal): Promise<RolloutChange> {
    return this.send(`/v1/rollouts/${encodeURIComponent(app)}/${encodeURIComponent(env)}/rollback`, 'POST', undefined, signal);
  }

  /** Put the rules of an earlier version back: a proposal like any other (at once when it only narrows, otherwise it waits for approval). */
  async useRolloutVersion(app: string, env: string, version: number, note?: string, signal?: AbortSignal): Promise<RolloutChange> {
    return this.send(`/v1/rollouts/${encodeURIComponent(app)}/${encodeURIComponent(env)}/versions/${version}/use`, 'POST', note ? { note } : {}, signal);
  }

  /** How many different people a change needs (1 to 3). */
  async setRolloutPolicy(app: string, env: string, required: number, signal?: AbortSignal): Promise<RolloutChange> {
    return this.send(`/v1/rollouts/${encodeURIComponent(app)}/${encodeURIComponent(env)}/policy`, 'PUT', { required }, signal);
  }

  /** The changes to an app's rules in an environment, newest first, from the audit trail. */
  async getRolloutHistory(app: string, env: string, signal?: AbortSignal): Promise<HistoryEntry[]> {
    return (await this.get<{ history: HistoryEntry[] }>(`/v1/rollouts/${encodeURIComponent(app)}/${encodeURIComponent(env)}/history`, signal)).history;
  }

  /** The Journey capture switch for each app suite. */
  async getCaptureSettings(signal?: AbortSignal): Promise<CaptureSettings> {
    return this.get<CaptureSettings>('/v1/settings/capture', signal);
  }

  /** Switch Journey capture on or off for an app suite (admins only). Ingest applies it within about 15 seconds. */
  async setCapture(suite: string, enabled: boolean, signal?: AbortSignal): Promise<CaptureSetting> {
    return this.send<CaptureSetting>(`/v1/settings/capture/${encodeURIComponent(suite)}`, 'PUT', { enabled }, signal);
  }

  /** Where people click on a page, how far they scroll and which elements get the clicks. Needs access to the page's app. */
  async getHeatmap(p: HeatmapParams, signal?: AbortSignal): Promise<Heatmap> {
    const q = new URLSearchParams({ app: p.app, route: p.route });
    if (p.from !== undefined) q.set('from', String(p.from));
    if (p.to !== undefined) q.set('to', String(p.to));
    if (p.kind) q.set('kind', p.kind);
    if (p.device) q.set('device', p.device);
    if (p.browser) q.set('browser', p.browser);
    return this.get<Heatmap>(`/v1/heatmap?${q}`, signal);
  }

  /** The next sessions of a page: ten at a time, those with errors first. */
  async getPageSessions(p: PageSessionsParams, signal?: AbortSignal): Promise<PageSessionsResponse> {
    const q = new URLSearchParams({ app: p.app, route: p.route });
    if (p.from !== undefined) q.set('from', String(p.from));
    if (p.to !== undefined) q.set('to', String(p.to));
    if (p.limit !== undefined) q.set('limit', String(p.limit));
    if (p.offset) q.set('offset', String(p.offset));
    if (p.errorsOnly) q.set('errors', '1');
    return this.get<PageSessionsResponse>(`/v1/pages/sessions?${q}`, signal);
  }

  /** Totals and sessions per hour or per day for [from, to) (epoch ms; at most 72 hours by the hour, or 31 days by the day), for comparing one period with another. */
  async getOverview(p: { from: number; to: number; bucket?: 'hour' | 'day' }, signal?: AbortSignal): Promise<OverviewPeriod> {
    return this.get<OverviewPeriod>(`/v1/overview?from=${p.from}&to=${p.to}${p.bucket ? `&bucket=${p.bucket}` : ''}`, signal);
  }

  /** Page analytics (views, sessions, time on page, bounce and exit rate, load time percentiles, vitals, errors) per app and page. */
  async getPages(p: PagesParams, signal?: AbortSignal): Promise<PagesResponse> {
    const q = new URLSearchParams();
    if (p.app) q.set('app', p.app);
    if (p.from !== undefined) q.set('from', String(p.from));
    if (p.to !== undefined) q.set('to', String(p.to));
    return this.get<PagesResponse>(`/v1/pages?${q}`, signal);
  }

  async searchSessions(p: SearchParams, signal?: AbortSignal): Promise<SearchResult> {
    const q = new URLSearchParams();
    if (p.username) q.set('username', p.username);
    if (p.sessionId) q.set('sessionId', p.sessionId);
    if (p.from !== undefined) q.set('from', String(p.from));
    if (p.to !== undefined) q.set('to', String(p.to));
    q.set('limit', String(p.limit ?? 50));
    if (p.cursor) q.set('cursor', p.cursor);
    if (p.has?.length) q.set('has', p.has.join(','));
    return this.get<SearchResult>(`/v1/sessions?${q}`, signal);
  }

  getSession(id: string, signal?: AbortSignal): Promise<SessionDetail> {
    return this.get(`/v1/sessions/${encodeURIComponent(id)}`, signal);
  }

  getTimeline(id: string, p: TimelineParams = {}, signal?: AbortSignal): Promise<TimelineResponse> {
    const q = new URLSearchParams();
    if (p.cursor) q.set('cursor', p.cursor);
    q.set('limit', String(p.limit ?? 200));
    if (p.types?.length) q.set('types', p.types.join(','));
    if (p.app) q.set('app', p.app);
    return this.get(`/v1/sessions/${encodeURIComponent(id)}/timeline?${q}`, signal);
  }

  /** Set the hand-edited fields for a service (admins only). Empty fields are not overrides. Returns the effective entry. */
  async putOverride(service: string, fields: CatalogFields, signal?: AbortSignal): Promise<CatalogService> {
    return this.send<CatalogService>(`/v1/catalog/services/${encodeURIComponent(service)}/override`, 'PUT', fields, signal);
  }

  /** Remove the hand edits so the service falls back to the imported row (admins only). */
  async deleteOverride(service: string, signal?: AbortSignal): Promise<void> {
    await this.send(`/v1/catalog/services/${encodeURIComponent(service)}/override`, 'DELETE', undefined, signal);
  }

  async getCatalog(signal?: AbortSignal): Promise<CatalogService[]> {
    return (await this.get<{ services: CatalogService[] }>('/v1/catalog/services', signal)).services;
  }

  async listReplay(id: string, app: string, signal?: AbortSignal): Promise<ReplayChunkRef[]> {
    const q = new URLSearchParams({ app });
    return (await this.get<{ chunks: ReplayChunkRef[] }>(`/v1/sessions/${encodeURIComponent(id)}/replay?${q}`, signal)).chunks;
  }

  getReplayChunk(chunk: ReplayChunkRef, signal?: AbortSignal): Promise<RrwebEvent[]> {
    return this.get(chunk.url, signal);
  }
}
