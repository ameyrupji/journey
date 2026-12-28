import type { ContentItem, ContentSeverity, ContentStatus, ContentType } from '../api/types';

export const MAX_VALUE = 1000;
export const TYPES: ContentType[] = ['banner', 'notification', 'message', 'label', 'text'];
export const TYPE_LABEL: Record<ContentType, string> = { banner: 'Banner', notification: 'Notification', message: 'Message', label: 'Label', text: 'Text' };
export const TYPE_HINT: Record<ContentType, string> = {
  banner: 'A strip across the top of the app, such as an announcement or a maintenance notice.',
  notification: 'A short alert shown to the visitor.',
  message: 'A longer message: an empty state, a confirmation, an error explanation.',
  label: 'A short label: a button, a heading, a field name.',
  text: 'Any other text.',
};
export const SEVERITIES: ContentSeverity[] = ['info', 'success', 'warning', 'error'];
export const STATUS_TEXT: Record<ContentStatus, string> = { live: 'Live', scheduled: 'Scheduled', expired: 'Expired', off: 'Off' };
export const STATUS_TONE: Record<ContentStatus, string> = { live: 'tone-good', scheduled: 'tone-warn', expired: 'tone-muted', off: 'tone-muted' };
export const hasLook = (t: ContentType): boolean => t === 'banner' || t === 'notification';

export const KEY_RE = /^[a-z0-9][a-z0-9_.-]{0,62}$/;
export const LOCALE_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;

/** The id of an item: its key, and @locale after it when it has one. */
export const contentId = (key: string, locale?: string): string => (locale ? `${key}@${locale}` : key);

/** What is wrong with an item as typed in the form, or ''. The server checks it again. */
export function contentProblem(i: ContentItem): string {
  if (!KEY_RE.test(i.key)) return 'The key is lower case letters, digits, . - and _ (for example promo-banner).';
  if (i.locale && !LOCALE_RE.test(i.locale)) return 'The language is a code such as en, fr or fr-CA, or empty for every language.';
  if (!i.value.trim()) return 'Write the content.';
  if (i.value.length > MAX_VALUE) return `The content is at most ${MAX_VALUE} characters.`;
  if (i.startsAt && i.endsAt && i.endsAt <= i.startsAt) return 'It must end after it starts.';
  return '';
}

/** A time as the value of a datetime-local box (the browser's time zone), or ''. */
export function toLocalInput(ms: number | undefined): string {
  if (!ms) return '';
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
/** The time in a datetime-local box as epoch ms, or undefined when it is empty or not a time. */
export function fromLocalInput(v: string): number | undefined {
  if (!v) return undefined;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : undefined;
}

/** When an item is live, in words. */
export function scheduleText(i: Pick<ContentItem, 'startsAt' | 'endsAt'>, fmt: (ms: number) => string): string {
  if (i.startsAt && i.endsAt) return `${fmt(i.startsAt)} to ${fmt(i.endsAt)}`;
  if (i.startsAt) return `from ${fmt(i.startsAt)}`;
  if (i.endsAt) return `until ${fmt(i.endsAt)}`;
  return 'always';
}

/** A line of the change history of an item, from the audit trail's `item=key type=banner enabled=on`. */
export function describeContentChange(action: string, detail: string): string {
  if (action === 'content.delete') return 'Deleted the item';
  const kv = Object.fromEntries(detail.split(' ').map((p) => p.split('=') as [string, string]).filter((p) => p.length === 2 && p[1] !== undefined));
  return `Saved${kv.type ? ` as a ${kv.type}` : ''}, ${kv.enabled === 'on' ? 'switched on' : 'switched off'}`;
}
