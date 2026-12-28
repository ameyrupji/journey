import type { ClientEvent } from './types';

/** The event that carries an NPS answer. Ingest keeps a whole score from 0 to 10 and nothing else. */
export const NPS_EVENT = 'feedback.nps';
/** Customer satisfaction: a whole score from 1 (very unsatisfied) to 5 (very satisfied). */
export const CSAT_EVENT = 'feedback.csat';
/** Customer effort: a whole score from 1 (strongly disagree that it was easy) to 7 (strongly agree). */
export const CES_EVENT = 'feedback.ces';
/** Task completion: whether the visitor could do what they came to do. */
export const TASK_EVENT = 'feedback.task';
export const MAX_COMMENT = 500;
/** The longest a task may have taken to be believed: one hour. */
export const MAX_TASK_MS = 3_600_000;

export type FeedbackKind = 'nps' | 'csat' | 'ces' | 'task';
export type TaskOutcome = 'completed' | 'partial' | 'failed';
export const TASK_OUTCOMES: readonly TaskOutcome[] = ['completed', 'partial', 'failed'];

export interface NpsOptions {
  /** Free text from the visitor. It may hold health information, so emails and long numbers are masked before it leaves the browser (and again by ingest). */
  comment?: string;
}

export interface CsatOptions {
  /** What was rated, a short id such as `checkout` or `support` (lower case letters, digits, `.`, `_`, `-`, up to 64). */
  subject?: string;
  comment?: string;
}

export interface CesOptions {
  /** The task that was easy or hard, a short id such as `checkout`. */
  task?: string;
  comment?: string;
}

export interface TaskOptions {
  /** How long the task took, in milliseconds (0 to one hour). Kept for completed tasks to show the average time. */
  durationMs?: number;
  comment?: string;
}

export interface PromptOptions {
  /** Which question to ask. Default `nps` (0 to 10); `csat` is 1 to 5, `ces` 1 to 7 and `task` is Yes, Partly or No. */
  kind?: FeedbackKind;
  /** For `csat`: what is rated (an id, see `CsatOptions.subject`). For `ces` and `task`: the task (`task` is required for the `task` question). */
  subject?: string;
  task?: string;
  /** The question. Default depends on the kind, e.g. "How likely are you to recommend us to a friend or colleague?" for `nps`. */
  question?: string;
  /** Ask for a comment after the score. Default true. */
  comment?: boolean;
  /** Do not ask again for this many days after an answer. Default 90. */
  askAgainDays?: number;
  /** Do not ask again for this many days after the visitor closes it without answering. Default 14. */
  snoozeDays?: number;
  /** Where to put it. Default: the bottom right corner of the page. */
  container?: HTMLElement;
  /** Show it even when it was answered or closed recently (to try it out). */
  force?: boolean;
  /** Called with the score after it was recorded (`nps`, `csat`, `ces`). */
  onAnswer?: (score: number) => void;
  /** Called with the outcome after it was recorded (`task`). */
  onOutcome?: (outcome: TaskOutcome) => void;
}

export interface Feedback {
  /**
   * Records an answer to "how likely are you to recommend us?" (a whole number from 0 to 10). Returns false, and records nothing, for any other
   * value. 9 and 10 are promoters, 7 and 8 passives, 0 to 6 detractors; the NPS is the percentage of promoters minus the percentage of detractors.
   */
  nps(score: number, options?: NpsOptions): boolean;
  /** Records an answer to "how satisfied were you?" (a whole number from 1 to 5). Returns false, and records nothing, for any other value or a bad `subject`. CSAT is the percentage of 4s and 5s. */
  csat(score: number, options?: CsatOptions): boolean;
  /** Records an answer to "it was easy to ..." (a whole number from 1, strongly disagree, to 7, strongly agree). Returns false, and records nothing, for any other value or a bad `task`. */
  ces(score: number, options?: CesOptions): boolean;
  /** Records whether a task was `completed`, `partial` or `failed`. Returns false, and records nothing, for any other outcome, a bad `task` id or a `durationMs` outside 0 to one hour. */
  task(task: string, outcome: TaskOutcome, options?: TaskOptions): boolean;
  /**
   * Shows a small survey (`kind`, default the 0 to 10 NPS question) and records the answer. Does nothing (returns undefined) when the visitor answered or closed it recently, or
   * when there is no page. Returns a function that closes it.
   */
  prompt(options?: PromptOptions): (() => void) | undefined;
}

const emailRe = /[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g;
const digitsRe = /\d(?:[ .-]?\d){4,}/g;

/** Cuts a comment to the longest allowed and masks emails and runs of 5 or more digits (phone, member, card and id numbers). */
export function cleanComment(text: string): string {
  const t = text.trim().replace(emailRe, '[email]').replace(digitsRe, '[number]');
  return Array.from(t).slice(0, MAX_COMMENT).join('');
}

export const isScore = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 10;

export function npsEvent(score: number, options: NpsOptions = {}): ClientEvent | undefined {
  if (!isScore(score)) return undefined;
  const comment = options.comment ? cleanComment(options.comment) : '';
  return { type: 'ui', name: NPS_EVENT, attrs: { score, ...(comment ? { comment } : {}) } };
}

const whole = (n: unknown, min: number, max: number): n is number => typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max;
export const isCsatScore = (n: unknown): n is number => whole(n, 1, 5);
export const isCesScore = (n: unknown): n is number => whole(n, 1, 7);
export const isTaskOutcome = (v: unknown): v is TaskOutcome => typeof v === 'string' && (TASK_OUTCOMES as readonly string[]).includes(v);
const idRe = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** A short id for a subject or a task: lower case letters, digits, `.`, `_` and `-`, up to 64, starting with a letter or digit. */
export const isFeedbackId = (v: unknown): v is string => typeof v === 'string' && idRe.test(v);

const commentOf = (text?: string): { comment?: string } => {
  const c = text ? cleanComment(text) : '';
  return c ? { comment: c } : {};
};

export function csatEvent(score: number, options: CsatOptions = {}): ClientEvent | undefined {
  if (!isCsatScore(score)) return undefined;
  if (options.subject !== undefined && !isFeedbackId(options.subject)) return undefined;
  return { type: 'ui', name: CSAT_EVENT, attrs: { score, ...(options.subject ? { subject: options.subject } : {}), ...commentOf(options.comment) } };
}

export function cesEvent(score: number, options: CesOptions = {}): ClientEvent | undefined {
  if (!isCesScore(score)) return undefined;
  if (options.task !== undefined && !isFeedbackId(options.task)) return undefined;
  return { type: 'ui', name: CES_EVENT, attrs: { score, ...(options.task ? { task: options.task } : {}), ...commentOf(options.comment) } };
}

export function taskEvent(task: string, outcome: TaskOutcome, options: TaskOptions = {}): ClientEvent | undefined {
  if (!isFeedbackId(task) || !isTaskOutcome(outcome)) return undefined;
  const ms = options.durationMs;
  if (ms !== undefined && !(typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 && ms <= MAX_TASK_MS)) return undefined;
  return { type: 'ui', name: TASK_EVENT, attrs: { task, outcome, ...(ms !== undefined ? { durationMs: Math.round(ms) } : {}), ...commentOf(options.comment) } };
}

const DAY = 24 * 3600 * 1000;

interface Seen {
  answeredAt?: number;
  dismissedAt?: number;
}

function readSeen(key: string): Seen {
  try {
    return JSON.parse(localStorage.getItem(key) ?? '{}') as Seen;
  } catch {
    return {};
  }
}
function writeSeen(key: string, v: Seen): void {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* storage can be blocked: then the prompt may show again */
  }
}

/** Whether to ask now: not when the visitor answered within `askAgainDays` or closed it within `snoozeDays`. */
export function shouldAsk(seen: Seen, now: number, askAgainDays: number, snoozeDays: number): boolean {
  if (seen.answeredAt && now - seen.answeredAt < askAgainDays * DAY) return false;
  if (seen.dismissedAt && now - seen.dismissedAt < snoozeDays * DAY) return false;
  return true;
}

export function createFeedback(send: (e: ClientEvent) => void, appKey: string, now: () => number = Date.now): Feedback {
  const record = (e: ClientEvent | undefined): boolean => {
    if (!e) return false;
    send(e);
    return true;
  };
  const nps: Feedback['nps'] = (score, options) => record(npsEvent(score, options));
  const csat: Feedback['csat'] = (score, options) => record(csatEvent(score, options));
  const ces: Feedback['ces'] = (score, options) => record(cesEvent(score, options));
  const task: Feedback['task'] = (name, outcome, options) => record(taskEvent(name, outcome, options));
  const prompt: Feedback['prompt'] = (options = {}) => {
    if (typeof document === 'undefined') return undefined;
    const kind: FeedbackKind = options.kind ?? 'nps';
    if (kind === 'task' && !isFeedbackId(options.task)) return undefined; // a task survey has to say which task
    if (options.subject !== undefined && !isFeedbackId(options.subject)) return undefined;
    if (options.task !== undefined && !isFeedbackId(options.task)) return undefined;
    // NPS keeps the key it always had; the others are remembered each by kind (a task survey by task as well).
    const storeKey = kind === 'nps' ? `journey.nps.${appKey}` : kind === 'task' ? `journey.task.${appKey}.${options.task}` : `journey.${kind}.${appKey}`;
    if (!options.force && !shouldAsk(readSeen(storeKey), now(), options.askAgainDays ?? 90, options.snoozeDays ?? 14)) return undefined;
    const answered = () => writeSeen(storeKey, { ...readSeen(storeKey), answeredAt: now() });
    const dismissed = () => writeSeen(storeKey, { ...readSeen(storeKey), dismissedAt: now() });
    const spec = SPECS[kind];
    return mountPrompt(kind, spec, options, (value, comment) => {
      if (kind === 'task') {
        task(options.task!, value as TaskOutcome, { comment });
        options.onOutcome?.(value as TaskOutcome);
      } else {
        const score = Number(value);
        if (kind === 'nps') nps(score, { comment });
        else if (kind === 'csat') csat(score, { ...(options.subject ? { subject: options.subject } : {}), comment });
        else ces(score, { ...(options.task ? { task: options.task } : {}), comment });
        options.onAnswer?.(score);
      }
      answered();
    }, dismissed);
  };
  return { nps, csat, ces, task, prompt };
}

interface Choice {
  value: string;
  /** What the button shows. */
  text: string;
  /** What a screen reader says. */
  aria: string;
  /** A hover hint. */
  hint?: string;
}

interface Spec {
  question: string;
  group: string;
  low: string;
  high: string;
  choices: Choice[];
  placeholder: string;
  /** Ask for a comment after the answer unless the page said otherwise. */
  comment: boolean;
}

const range = (from: number, to: number, hints: Record<number, string> = {}, faces: string[] = []): Choice[] =>
  Array.from({ length: to - from + 1 }, (_, i) => {
    const n = from + i;
    return { value: String(n), text: faces[i] ?? String(n), aria: `Score ${n}`, ...(hints[n] ? { hint: hints[n] } : {}) };
  });

const SPECS: Record<FeedbackKind, Spec> = {
  nps: {
    question: 'How likely are you to recommend us to a friend or colleague?',
    group: 'Score from 0, not at all likely, to 10, extremely likely',
    low: 'Not at all likely',
    high: 'Extremely likely',
    choices: range(0, 10),
    placeholder: 'What is the main reason for your score? (optional) Please do not include personal or health information.',
    comment: true,
  },
  csat: {
    question: 'How satisfied were you with your experience?',
    group: 'Score from 1, very unsatisfied, to 5, very satisfied',
    low: 'Very unsatisfied',
    high: 'Very satisfied',
    choices: range(1, 5, { 1: 'Very unsatisfied', 2: 'Unsatisfied', 3: 'Neutral', 4: 'Satisfied', 5: 'Very satisfied' }, ['\u{1F61E}', '\u{1F641}', '\u{1F610}', '\u{1F642}', '\u{1F604}']),
    placeholder: 'What could we do better? (optional) Please do not include personal or health information.',
    comment: true,
  },
  ces: {
    question: 'It was easy to do what I wanted to do.',
    group: 'Score from 1, strongly disagree, to 7, strongly agree',
    low: 'Strongly disagree',
    high: 'Strongly agree',
    choices: range(1, 7, { 1: 'Strongly disagree', 4: 'Neither agree nor disagree', 7: 'Strongly agree' }),
    placeholder: 'What made it easy or hard? (optional) Please do not include personal or health information.',
    comment: true,
  },
  task: {
    question: 'Were you able to do what you came to do?',
    group: 'Answer',
    low: '',
    high: '',
    choices: [
      { value: 'completed', text: 'Yes', aria: 'Yes, I did it' },
      { value: 'partial', text: 'Partly', aria: 'Partly, I did some of it' },
      { value: 'failed', text: 'No', aria: 'No, I could not' },
    ],
    placeholder: 'What got in the way? (optional) Please do not include personal or health information.',
    comment: false,
  },
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: Array<Node | string>): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  const { role, ariaLabel, style, ...rest } = props;
  Object.assign(e, rest);
  // set as attributes: not every browser reflects `role` and `ariaLabel` as properties
  if (typeof role === 'string') e.setAttribute('role', role);
  if (typeof ariaLabel === 'string') e.setAttribute('aria-label', ariaLabel);
  if (typeof style === 'string') e.setAttribute('style', style);
  for (const k of kids) e.append(k);
  return e;
}

/** The survey. Text is always set as text, never as HTML. Colours follow the page's light or dark scheme. */
function mountPrompt(kind: FeedbackKind, spec: Spec, options: PromptOptions, onAnswer: (value: string, comment: string) => void, onDismiss: () => void): () => void {
  const card = el('div', {
    role: 'dialog',
    ariaLabel: 'Feedback',
    style: 'position:fixed;right:16px;bottom:16px;z-index:2147483000;max-width:min(440px,calc(100vw - 32px));box-sizing:border-box;padding:16px;border:1px solid GrayText;border-radius:8px;background:Canvas;color:CanvasText;font:14px system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.25)',
  });
  card.setAttribute(`data-journey-${kind}`, '');
  if (options.container) card.style.position = 'static';
  let done = false;
  const close = () => card.remove();
  const dismiss = () => {
    if (!done) onDismiss();
    close();
  };
  const closeBtn = el('button', { type: 'button', textContent: '\u00d7', ariaLabel: 'Close', style: 'position:absolute;top:4px;right:8px;border:0;background:transparent;color:inherit;font-size:20px;cursor:pointer' });
  closeBtn.onclick = dismiss;
  card.onkeydown = (ev) => {
    if (ev.key === 'Escape') dismiss();
  };
  const question = el('p', { textContent: options.question ?? spec.question, style: 'margin:0 24px 12px 0;font-weight:600' });
  const row = el('div', { role: 'group', ariaLabel: spec.group, style: 'display:flex;gap:4px;flex-wrap:wrap' });
  const scale = spec.low
    ? el('div', { style: 'display:flex;justify-content:space-between;margin-top:6px;font-size:12px;opacity:.75' }, el('span', { textContent: spec.low }), el('span', { textContent: spec.high }))
    : undefined;
  card.append(closeBtn, question, row);
  if (scale) card.append(scale);

  const thanks = () => {
    done = true;
    card.replaceChildren(el('p', { textContent: 'Thank you for your feedback.', role: 'status', style: 'margin:0' }));
    setTimeout(close, 2500);
  };
  const choose = (value: string) => {
    for (const b of Array.from(row.children) as HTMLButtonElement[]) b.setAttribute('aria-pressed', String(b.dataset.score === value));
    if ((options.comment ?? spec.comment) === false) {
      onAnswer(value, '');
      thanks();
      return;
    }
    scale?.remove();
    row.querySelectorAll('button').forEach((b) => ((b as HTMLButtonElement).disabled = true));
    const box = el('textarea', { rows: 3, maxLength: MAX_COMMENT, ariaLabel: 'Comment', placeholder: spec.placeholder, style: 'width:100%;box-sizing:border-box;margin-top:10px;font:inherit;color:inherit;background:transparent;border:1px solid GrayText;border-radius:6px;padding:6px' });
    const send = el('button', { type: 'button', textContent: 'Send', style: 'margin-top:8px;padding:6px 14px;border-radius:6px;border:0;background:#0969da;color:#fff;cursor:pointer' });
    send.onclick = () => {
      onAnswer(value, box.value);
      thanks();
    };
    card.append(box, send);
    box.focus();
  };
  const wide = kind === 'task' ? 'flex:1;padding:6px 14px' : 'min-width:34px;padding:6px 0;flex:1';
  for (const c of spec.choices) {
    const b = el('button', { type: 'button', textContent: c.text, ariaLabel: c.aria, style: `${wide};border-radius:6px;border:1px solid GrayText;background:transparent;color:inherit;cursor:pointer` });
    if (c.hint) b.title = c.hint;
    b.dataset.score = c.value;
    b.setAttribute('aria-pressed', 'false');
    b.onclick = () => choose(c.value);
    row.append(b);
  }
  (options.container ?? document.body).append(card);
  return dismiss;
}
