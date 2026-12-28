// Mirrors docs/contracts.md (Query API).
export type EventType = 'nav' | 'ui' | 'trace' | 'metric' | 'error' | 'log';
export type Severity = 'info' | 'warn' | 'error';

export const EVENT_TYPES: EventType[] = ['nav', 'ui', 'trace', 'metric', 'error', 'log'];

/** Per-session analytics from skeleton fields only (counts and durations), visible to every authenticated user. */
export interface SessionStats {
  apiCalls: number;
  apiErrors: number;
  apiP95Ms: number;
  jsErrors: number;
  lcpMs?: number;
  conversions: number;
  /** Clicks and rage-click bursts, counted from click times only. Absent from older APIs. */
  clicks?: number;
  rageClicks?: number;
}

export interface SearchAggregates {
  apiCalls: number;
  apiErrors: number;
  apiP95Ms: number;
}

export interface SearchResult {
  sessions: SessionSummary[];
  aggregates?: SearchAggregates;
  /** Present when there may be more sessions: pass it back as `cursor` for the next page. */
  nextCursor?: string;
}

export interface SessionSummary {
  sessionId: string;
  userHash: string;
  startedAt: number;
  endedAt: number;
  apps: string[];
  errorCount: number;
  eventCount: number;
  hasReplay: boolean;
  /** Micro apps visited, in order. */
  path?: string[];
  stats?: SessionStats;
  /** The NPS answer the session gave, only for an app the caller has detail access to. The comment is only on the session page. */
  feedback?: SessionFeedback;
}

export interface SessionFeedback {
  /** 0 to 10: 9 and 10 promoters, 7 and 8 passives, 0 to 6 detractors. */
  score: number;
  comment?: string;
  at: number;
  app: string;
}

export interface JourneyStep {
  ts: number;
  app: string;
  route: string;
}

export interface SessionDetail extends SessionSummary {
  steps: JourneyStep[];
  /** Apps the caller may open in detail ("*" means all). */
  detailApps: string[];
  /** Only present when the caller has detail access to at least one app in the session. */
  username?: string;
}

export interface TimelineEvent {
  ts: number;
  type: EventType;
  app: string;
  name: string;
  severity?: Severity;
  durationMs?: number;
  /** Skeleton field for nav events lives in attrs.route; other attrs, traceId and spanId are detail. */
  attrs?: Record<string, unknown>;
  traceId?: string;
  spanId?: string;
}

export interface TimelineResponse {
  events: TimelineEvent[];
  nextCursor?: string;
}

export interface ReplayChunkRef {
  seq: number;
  ts: number;
  url: string;
}

/** An rrweb event. Kept loose on purpose: rrweb owns the shape. */
export type RrwebEvent = { type: number; timestamp: number; data: unknown };

export interface SearchParams {
  username?: string;
  sessionId?: string;
  from?: number;
  to?: number;
  limit?: number;
  /** Where the next page starts: the `nextCursor` of the page before. */
  cursor?: string;
  /** What a session must have: errors, clicks, rage, feedback. It must have all of those named. */
  has?: string[];
}

export interface TimelineParams {
  cursor?: string;
  limit?: number;
  types?: EventType[];
  app?: string;
}

/** One backend service in the API catalog: which app, team and category it belongs to. Display only. */
export interface CatalogService {
  service: string;
  appId?: string;
  /** The API's base URL or path prefix. Spans whose path starts with it are joined to this row. */
  apiUrl?: string;
  appName?: string;
  team?: string;
  /** An email address or a chat channel. */
  contact?: string;
  category?: string;
  /** An imported row exists for this service. */
  imported: boolean;
  /** Fields a hand edit set (they win over the imported value). */
  overridden: string[];
  updatedBy?: string;
  updatedAt?: number;
}

/** The fields a person can set for a service. An empty string means "not set". */
export interface CatalogFields {
  appId: string;
  apiUrl: string;
  appName: string;
  team: string;
  contact: string;
  category: string;
}

/** A spread of one timing across many page views: how many samples, and the 50th, 75th, 95th and 99th percentile. */
export interface Dist {
  n: number;
  p50: number;
  p75: number;
  p95: number;
  p99: number;
}

/** Page analytics for one page of an app, for one app (no route) or for everything (no app, no route). */
export interface PageStats {
  app: string;
  route?: string;
  views: number;
  sessions: number;
  entries: number;
  exits: number;
  bounces: number;
  /** Views that had a next page, so a time on the page; and the average of those times. */
  avgTimeN: number;
  avgTimeMs: number;
  load: Dist;
  ttfb: Dist;
  fcp: Dist;
  lcp: Dist;
  /** The layout-shift score (unitless), not milliseconds. */
  cls: Dist;
  jsErrors: number;
  errorSessions: number;
  apiCalls: number;
  apiErrors: number;
  apiP95Ms: number;
  clicks: number;
}

export interface PagesParams {
  app?: string;
  from?: number;
  to?: number;
}

export interface PagesResponse {
  from: number;
  to: number;
  pages: PageStats[];
  apps: PageStats[];
  total?: PageStats;
}

/** Session totals for a period (every session in it, not a capped list). */
export interface OverviewTotals {
  sessions: number;
  converted: number;
  withErrors: number;
  apiCalls: number;
  apiErrors: number;
  apiP95Ms: number;
}

export interface OverviewBucket {
  at: number;
  sessions: number;
}

export interface OverviewPeriod {
  from: number;
  to: number;
  /** What each bucket is: an hour or a UTC day. */
  bucket: 'hour' | 'day';
  totals: OverviewTotals;
  /** One entry per hour or UTC day of the period (0 when no session started in it); `at` is when it starts, epoch ms. */
  buckets: OverviewBucket[];
}

export interface PageSession {
  sessionId: string;
  viewedAt: number;
  /** The longest load time on this page in the session; loadN is 0 when none was recorded. */
  loadMs: number;
  loadN: number;
  jsErrors: number;
  apiFailed: number;
  browser?: string;
  device?: string;
}

/** The pages table's columns for one browser, device type or operating system. */
export interface PageDim {
  name: string;
  sessions: number;
  views: number;
  load: Dist;
  lcp: Dist;
  errorSessions: number;
  apiCalls: number;
  apiErrors: number;
}

export interface PageApi {
  method: string;
  path: string;
  calls: number;
  errors: number;
  p50Ms: number;
  p95Ms: number;
  totalMs: number;
}

/** A DOM element that was the largest paint on the page: what the page was waiting to draw. */
export interface PageElement {
  /** A short path, such as "main#app > section.hero > img.banner". Tags, ids and classes only, never text. */
  element: string;
  tag: string;
  /** The image it showed, without its query string. */
  url?: string;
  count: number;
  /** Of those, how many took longer than 2.5 s. */
  slow: number;
  p50Ms: number;
  p75Ms: number;
  p95Ms: number;
}

/** An element that moved and so caused the page's biggest layout shift. `p75` and `worst` are shift scores, not milliseconds. */
export interface PageShift {
  element: string;
  count: number;
  p75: number;
  worst: number;
}

/** One page in depth. The API calls and the browser, device and OS breakdowns are there only when `detail` is true. */
export interface PageDetail {
  from: number;
  to: number;
  app: string;
  route: string;
  page: PageStats;
  /** The first sessions of the page, those with errors first. The rest come from getPageSessions. */
  sessions: PageSession[];
  sessionsTotal: number;
  sessionsWithErrors: number;
  longTasks: { count: number; sessions: number; totalMs: number; p95Ms: number };
  detail: boolean;
  apis?: PageApi[];
  elements?: PageElement[];
  shifts?: PageShift[];
  browsers?: PageDim[];
  devices?: PageDim[];
  oses?: PageDim[];
}

export interface PageSessionsParams {
  app: string;
  route: string;
  from?: number;
  to?: number;
  limit?: number;
  offset?: number;
  errorsOnly?: boolean;
}

export interface PageSessionsResponse {
  sessions: PageSession[];
  /** How many sessions viewed the page, and how many of them had an error or a failed call on it. */
  total: number;
  withErrors: number;
  offset: number;
}

export type HeatKind = 'click' | 'rage' | 'dead';

/** One cell of the page grid (x from the left, y from the top) and how many clicks landed in it. */
export interface HeatCell {
  x: number;
  y: number;
  n: number;
}

export interface HeatElement {
  /** A short path such as "main#app > button#buy". Tags, ids and classes only, never text. */
  element: string;
  tag: string;
  clicks: number;
  rage: number;
  dead: number;
  sessions: number;
  /** Where its clicks cluster, as a share of the page width and height (0 to 1). */
  cx: number;
  cy: number;
}

export interface HeatSession {
  sessionId: string;
  clicks: number;
  rage: number;
  dead: number;
  lastAt: number;
}

export interface HeatFacet {
  name: string;
  sessions: number;
}

export interface HeatmapParams {
  app: string;
  route: string;
  from?: number;
  to?: number;
  kind?: HeatKind;
  device?: string;
  browser?: string;
}

export interface Heatmap {
  from: number;
  to: number;
  app: string;
  route: string;
  kind: HeatKind;
  cols: number;
  rows: number;
  totals: { views: number; sessions: number; clicks: number; rage: number; dead: number };
  /** The typical visitor's screen: viewport width, page height and viewport height in pixels. 0 when unknown. */
  viewport: { vw: number; dh: number; vh: number };
  cells: HeatCell[];
  elements: HeatElement[];
  sessions: HeatSession[];
  scroll: {
    /** Page views that reported how far down they got. */
    views: number;
    /** reach[k-1] is how many of them got at least k*10% of the way down the page. */
    reach: number[];
    /** The typical first screen as a share of the page height. */
    foldPct: number;
  };
  devices: HeatFacet[];
  browsers: HeatFacet[];
  filters: { device: string; browser: string };
}

/** The Journey capture switch for one app suite (Maple Market, ...). */
export interface CaptureSetting {
  suite: string;
  enabled: boolean;
  /** Who last changed it and when (epoch ms); absent when it has never been changed. */
  updatedBy?: string;
  updatedAt?: number;
}

export interface CaptureSettings {
  suites: CaptureSetting[];
  /** Whether the caller may change them (admins). */
  canEdit: boolean;
}

/** Where an error that becomes an issue came from. */
export type IssueSource = 'javascript' | 'api' | 'backend';

export type IssueState = 'open' | 'closed' | 'ignored';

/** One issue: a kind of error, numbered like a GitHub issue. Open until someone closes it; open again if it happens after that. */
export interface Issue {
  number: number;
  title: string;
  source: IssueSource;
  app: string;
  state: IssueState;
  /** It was closed and then happened again, so it shows as open. An ignored issue never comes back by itself. */
  regressed: boolean;
  firstSeen: number;
  lastSeen: number;
  /** In the period asked for. */
  occurrences: number;
  sessions: number;
  closedAt?: number;
  closedBy?: string;
  ignoredAt?: number;
  ignoredBy?: string;
}

export interface IssuesResponse {
  from: number;
  to: number;
  issues: Issue[];
  /** Of the issues that match the filters, before the open/closed tab. */
  counts: { open: number; closed: number; ignored: number };
}

export interface IssuesParams {
  state?: IssueState | 'all';
  source?: IssueSource | '';
  app?: string;
  q?: string;
  sort?: 'recent' | 'frequent' | 'newest';
  from?: number;
  to?: number;
}

export interface IssueOccurrence {
  at: number;
  sessionId: string;
  route?: string;
  release?: string;
  browser?: string;
  device?: string;
}

export interface IssueReleaseCount {
  release: string;
  firstSeen: number;
  occurrences: number;
  sessions: number;
}

export interface IssueDetail {
  from: number;
  to: number;
  bucket: 'hour' | 'day';
  issue: Issue;
  /** Occurrences per hour or day (`sessions` holds the count). */
  buckets: OverviewBucket[];
  /** The first page (10) of the latest events, newest first. */
  recent: IssueOccurrence[];
  /** There are more events than `recent` holds: ask for them with `getIssueEvents`. */
  recentMore: boolean;
  /** The releases first seen in the period (release and firstSeen), to mark on the chart. */
  deploys: Array<{ release: string; firstSeen: number }>;
  releases: IssueReleaseCount[];
}

/** Which kinds of error become issues for one app suite. */
export interface IssueSourceSetting {
  suite: string;
  javascript: boolean;
  api: boolean;
  backend: boolean;
  updatedBy?: string;
  updatedAt?: number;
}

/** Which kinds of error are captured (collected at all) for one app suite. Off means ingest drops them. */
export type ErrorCaptureSetting = IssueSourceSetting;
export interface ErrorCaptureSettings {
  suites: ErrorCaptureSetting[];
  canEdit: boolean;
}

export interface IssueSourceSettings {
  suites: IssueSourceSetting[];
  canEdit: boolean;
}

/** The numbers of one hour, one day or one release. Times are milliseconds; 0 means there was nothing to measure. */
export interface PerfStats {
  sessions: number;
  loadP50: number;
  loadP95: number;
  lcpP75: number;
  fcpP75: number;
  ttfbP75: number;
  apiCalls: number;
  apiErrors: number;
  apiP95: number;
  serverP95: number;
  errorSessions: number;
}

export interface PerfPoint extends PerfStats {
  at: number;
}

export interface PerfRelease extends PerfStats {
  release: string;
  /** When a session first ran it: when it was deployed. */
  firstSeen: number;
}

/** The numbers of one micro app over the whole period. */
export interface PerfApp extends PerfStats {
  app: string;
}

/** The versions each micro app deployed in a period (`GET /v1/app-releases`). An app that reports no version of its own is not in it. */
export interface AppReleasesResponse {
  from: number;
  to: number;
  apps: Record<string, Array<{ release: string; firstSeen: number }>>;
}

export interface PerformanceResponse {
  from: number;
  to: number;
  bucket: 'hour' | 'day';
  totals: PerfStats;
  series: PerfPoint[];
  /** The releases deployed inside the period, to mark on the charts. */
  releases: PerfRelease[];
  /** Every release that had sessions in the period, oldest first. */
  byRelease: PerfRelease[];
  /** Every micro app that sent something in the period, side by side (not narrowed by the app asked for). */
  byApp: PerfApp[];
}

/** What an admin wrote about a release (plain text). */
export interface ReleaseNote {
  release: string;
  notes: string;
  updatedBy?: string;
  updatedAt?: number;
}

export interface ReleaseRow {
  release: string;
  /** When a session first ran it: when it was deployed. */
  firstSeen: number;
  lastSeen: number;
  /** Sessions that started on it in the period. */
  sessions: number;
  /** Sessions with an event in the last 30 minutes. */
  active: number;
  status: 'latest' | 'outdated';
}

export interface Straggler {
  sessionId: string;
  userHash: string;
  release: string;
  app?: string;
  startedAt: number;
  lastSeen: number;
  /** Events sent since the latest release went out. */
  events: number;
  /** carried: began before the latest release and was never reloaded. served: began after it and was still handed the old build. */
  kind: 'carried' | 'served';
  /** Detail data: only for apps the caller has detail access to. */
  browser?: string;
  device?: string;
}

export interface ReleasesResponse {
  from: number;
  to: number;
  bucket: 'hour' | 'day';
  latest: string;
  deployedAt: number;
  /** Newest deploy first. */
  releases: ReleaseRow[];
  /** Sessions with an event in each hour or day, by release. */
  adoption: Array<{ at: number; byRelease: Record<string, number> }>;
  stragglers: { sessions: number; capped: boolean; users: number; list: Straggler[] };
}

// ---- Flags, experiments and layers (per micro app)

export interface FlagVariant {
  key: string;
  weight: number;
}

/** A feature flag of a micro app. Off: everybody gets `default`. `rollout` is the percent of sessions that get the variants. */
export interface Flag {
  app: string;
  key: string;
  name: string;
  description?: string;
  enabled: boolean;
  rollout: number;
  default: string;
  variants: FlagVariant[];
  updatedBy?: string;
  updatedAt?: number;
}

export interface VariantCount {
  key: string;
  sessions: number;
  goals?: number;
}

export interface FlagRow extends Flag {
  /** Sessions shown each variant in the period. */
  exposures: VariantCount[];
  experiment?: { id: string; status: ExperimentStatus; name: string };
}

export interface FlagsResponse {
  from: number;
  to: number;
  flags: FlagRow[];
  canEdit: boolean;
}

export interface Layer {
  app: string;
  id: string;
  name: string;
  description?: string;
  updatedBy?: string;
  updatedAt?: number;
}

export interface LayerRow extends Layer {
  experiments: Array<{ id: string; name: string; flag: string; status: ExperimentStatus; traffic: number; layerStart: number }>;
  /** Percent of the layer owned by running experiments. */
  used: number;
}

export type ExperimentStatus = 'draft' | 'running' | 'ended';

export interface Goal {
  event: string;
  /** up: more is better. down: fewer is better (an error event). */
  direction: 'up' | 'down';
}

export interface Experiment {
  app: string;
  id: string;
  name: string;
  hypothesis?: string;
  flag: string;
  goal: Goal;
  layer?: string;
  /** Percent of the layer (or of all sessions, with no layer) in the experiment. */
  traffic: number;
  status: ExperimentStatus;
  layerStart: number;
  startedAt?: number;
  endedAt?: number;
  createdBy?: string;
  createdAt?: number;
}

export interface ExperimentRow extends Experiment {
  /** Sessions exposed so far. */
  sessions: number;
}

export interface Arm {
  key: string;
  sessions: number;
  goals: number;
  /** goals / sessions */
  rate: number;
  /** The modeled change in the goal rate against the baseline, as a fraction (0.12 is 12% more), with a 95% interval. 0 for the baseline. */
  improvement: number;
  low: number;
  high: number;
  beatsBaseline: number;
  bestProb: number;
}

export interface Analysis {
  baseline: string;
  arms: Arm[];
  /** The variant with at least 95% probability to be best, when every variant has at least 100 sessions. */
  winner?: string;
  enoughData: boolean;
  /** p-value of the sample ratio check: do sessions split between variants as the weights say? Below 0.001 the results cannot be trusted. */
  srmP: number;
  srm: boolean;
}

export interface ExperimentDetail {
  experiment: Experiment;
  flag: Flag;
  canEdit: boolean;
  /** Absent for a draft. */
  results?: Analysis;
  daily?: Array<{ day: number; arms: Array<{ key: string; sessions: number; goals: number }> }>;
}

// ---- App Management

/** One change in the history of a flag or a content item (the audit trail), newest first. For admins only: it names who made the change. */
export interface HistoryEntry {
  at: number;
  actor: string;
  action: string;
  detail: string;
}

export type ContentType = 'text' | 'label' | 'message' | 'notification' | 'banner';
export type ContentSeverity = 'info' | 'success' | 'warning' | 'error';
export type ContentStatus = 'off' | 'scheduled' | 'live' | 'expired';

/** A piece of dynamic content of a micro app: text an admin changes while the app runs. */
export interface ContentItem {
  app: string;
  key: string;
  /** A language such as fr or fr-CA; empty is the text for every language that has none of its own. */
  locale?: string;
  type: ContentType;
  value: string;
  severity?: ContentSeverity;
  enabled: boolean;
  startsAt?: number;
  endsAt?: number;
  updatedBy?: string;
  updatedAt?: number;
}

export interface ContentRow extends ContentItem {
  /** The key, and @locale after it when there is a locale. */
  id: string;
  status: ContentStatus;
}


// ---- Application configuration: one JSON document per micro app, a version for every edit, one version active

export type ConfigOp = 'added' | 'changed' | 'removed';

/** One element added, changed or removed between two versions. `before` and `after` are JSON values (absent for a group or list: its children are listed). */
export interface ConfigChange {
  path: string;
  op: ConfigOp;
  kind: 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null';
  before?: unknown;
  after?: unknown;
}

/** active: the one browsers get now. draft: saved but never made active (ready for a deployment). inactive: was active before, now replaced. */
export type ConfigStatus = 'active' | 'draft' | 'inactive';

export interface ConfigVersion {
  app: string;
  version: number;
  note?: string;
  /** The version the editor started from (0 for the first). */
  base: number;
  createdBy: string;
  createdAt: number;
  counts: { added: number; changed: number; removed: number };
  /** Every time it was made the active version. */
  activations: Array<{ at: number; by: string }>;
  status: ConfigStatus;
}

/** Where an element came from: the version it was introduced in, and when it was last changed. */
export interface ConfigProv {
  introducedIn: number;
  introducedAt: number;
  introducedBy: string;
  updatedIn: number;
  updatedAt: number;
  updatedBy: string;
  /** How many versions changed it after it was introduced. */
  updates: number;
}

/** What a micro app has a configuration for: its browser document (service empty) or one of its backend services. */
export interface ConfigTarget {
  service: string;
  /** The configuration's name: `default` for the browser document (and the backends), another for a named browser configuration. */
  name?: string;
  /** The active version, 0 when there is none. */
  version: number;
  /** The newest version saved, 0 when there is none. Above `version` means a draft is waiting. */
  latest: number;
  /** How many versions were saved. */
  versions: number;
  /** When the newest version was saved, and by whom (0 and empty when none). */
  savedAt: number;
  savedBy: string;
}

export interface ConfigTargets {
  app: string;
  targets: ConfigTarget[];
}

export interface ConfigResponse {
  app: string;
  /** The backend service this is the configuration of; empty for the micro app's browser document. */
  service?: string;
  /** Which configuration of the app: `default`, or the name of a named one. */
  name?: string;
  canEdit: boolean;
  /** The active version: what browsers (or the backend) get. Null when none has been made active. */
  active: { version: number; config: Record<string, unknown> } | null;
  /** Admins only: every version, newest first, with who saved it and when. */
  versions?: ConfigVersion[];
  latest?: number;
}

export interface ConfigVersionDetail {
  version: ConfigVersion;
  doc: Record<string, unknown>;
  /** What this version changed from the one before it. */
  changes: ConfigChange[];
  /** For every element of the document: where it came from. */
  provenance: Record<string, ConfigProv>;
  compare?: { against: number; changes: ConfigChange[]; counts: { added: number; changed: number; removed: number } };
}

/** The answers to "how likely are you to recommend us?" (0 to 10) of one day, month or release. NPS is % promoters (9-10) minus % detractors (0-6), from -100 to 100. */
export interface FbStats {
  responses: number;
  promoters: number;
  passives: number;
  detractors: number;
  /** 0 when there are no responses. */
  nps: number;
  average: number;
}
export interface FbPoint extends FbStats {
  at: number;
}
export interface FbRelease extends FbStats {
  release: string;
  firstSeen: number;
}
export interface FeedbackResponse {
  from: number;
  to: number;
  bucket: 'day' | 'month';
  totals: FbStats;
  /** How many answered 0, 1, ... 10. */
  scores: number[];
  series: FbPoint[];
  /** The releases deployed inside the period, to mark on the charts (rated or not). */
  releases: Array<{ release: string; firstSeen: number }>;
  /** Every release that had answers in the period, oldest first. */
  byRelease: FbRelease[];
}
export interface FeedbackComment {
  at: number;
  app: string;
  score: number;
  comment: string;
  release?: string;
  sessionId: string;
}
/** CSAT: "How satisfied were you?" 1 to 5. `csat` is the % of answers that are 4 or 5. `scores[i]` counts score i + 1. */
export interface CsatBlock {
  responses: number;
  average: number;
  satisfied: number;
  csat: number;
  scores: number[];
  series: Array<{ at: number; responses: number; satisfied: number; average: number }>;
}
/** CES: "It was easy to ..." 1 (strongly disagree) to 7 (strongly agree). `easyRate` is the % of answers that are 5 to 7. `scores[i]` counts score i + 1. */
export interface CesBlock {
  responses: number;
  average: number;
  easy: number;
  easyRate: number;
  scores: number[];
  series: Array<{ at: number; responses: number; easy: number; average: number }>;
}
export interface TaskRow {
  task: string;
  responses: number;
  completed: number;
  partial: number;
  failed: number;
  completionRate: number;
  /** The mean time of the completed tasks that have one; 0 when none has. */
  avgMs: number;
}
/** Task completion: whether visitors could do what they came to do. */
export interface TasksBlock {
  responses: number;
  completed: number;
  partial: number;
  failed: number;
  completionRate: number;
  avgMs: number;
  series: Array<{ at: number; responses: number; completed: number }>;
  /** The 20 busiest tasks, most answers first. */
  byTask: TaskRow[];
}
/** `GET /v1/feedback/surveys`: the numbers of the three questions next to NPS. */
export interface FeedbackSurveysResponse {
  from: number;
  to: number;
  bucket: 'day' | 'month';
  csat: CsatBlock;
  ces: CesBlock;
  tasks: TasksBlock;
}
export interface FeedbackCommentsResponse {
  /** False when the user has no detail access to any app: comments are free text and may hold health information. */
  canSeeComments: boolean;
  responses: FeedbackComment[];
  /** Pass it back to get the next (older) page; absent on the last. */
  nextCursor?: string;
}

/** `GET /v1/settings/environments`: for each micro app its environments from the highest (production) to the lowest, and the order an admin saved. */
export interface EnvironmentsResponse {
  apps: Record<string, { environments: string[]; saved: string[]; /** The ones the data shows: only a name outside this list can be removed. */ seen: string[] }>;
  canEdit: boolean;
}

// ---- Version rollout (docs/contracts.md, "Version rollout and channels")

/** What a person gets: a version of the micro app ("" or missing is the app's own newest) and the channel whose configuration goes with it ("" is stable). */
export interface Release {
  version?: string;
  channel: string;
}

export interface RolloutRules {
  default: Release;
  /** Named users by lower case username. */
  users?: Record<string, Release>;
  /** A share (0 to 100) of everyone not named. */
  percent?: Release & { value: number };
}

export interface RolloutProposal {
  rules: RolloutRules;
  by: string;
  at: number;
  note?: string;
  /** The version whose rules this puts back, when it was proposed from the Versions tab. */
  again?: number;
  approvals: Array<{ by: string; at: number }>;
}

/** One set of rules that has been in force (the Versions tab): never changed afterwards, newest first in `record.versions`. */
export interface RolloutVersion {
  version: number;
  rules: RolloutRules;
  at: number;
  by: string;
  note?: string;
  via: 'approved' | 'narrowed' | 'rolled back';
  proposedBy?: string;
  approvedBy?: string[];
  /** The version whose rules this put back. */
  again?: number;
}

export interface RolloutRecord {
  app: string;
  env: string;
  active: RolloutRules;
  activeAt: number;
  activeBy: string;
  /** The number of the rules in force (0 when there are none yet). */
  version?: number;
  /** Every set of rules that has been in force, newest first (up to 30). A record from before versions were kept has none. */
  versions?: RolloutVersion[];
  /** The rules before the last change: what Rollback puts back. */
  previous?: RolloutRules;
  pending?: RolloutProposal;
  /** How many different people a change needs, the proposer included (1 to 3). */
  required: number;
  rev: number;
}

export interface RolloutResponse {
  app: string;
  env: string;
  /** The signed-in admin (the audit name): to tell their own approval from someone else's. */
  you: string;
  record: RolloutRecord;
}

export interface RolloutChange {
  app: string;
  env: string;
  record: RolloutRecord;
  /** True when the change is now in force. */
  activated: boolean;
}

export interface RolloutEnvRow {
  env: string;
  users: number;
  percent: number;
  waiting: boolean;
}
