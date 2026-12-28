/**
 * Dynamic content: texts, labels, messages, notifications and banners that staff change in Journey while the app runs. The SDK downloads
 * the content of its micro app and picks the item that is live now, in the visitor's language. The rule is the same as the Go package
 * services/internal/content (Pick); both are tested against the same vectors.
 *
 * Content is plain text: show it with textContent (never innerHTML).
 */
export type ContentType = 'text' | 'label' | 'message' | 'notification' | 'banner';
export type Severity = 'info' | 'success' | 'warning' | 'error';

/** What a browser is sent of an item: the key, the text and when it is live. (The admin pages see more; a browser is not told who wrote it or when.) */
export interface ContentItem {
  /** Not sent by ingest (the key of the request says the app); present in the full form the admin pages use. */
  app?: string;
  key: string;
  locale?: string;
  type: ContentType;
  value: string;
  severity?: Severity;
  /** Not sent: only items that are live or coming are, so absent means on. */
  enabled?: boolean;
  startsAt?: number;
  endsAt?: number;
}

/** Where an item is in its life at a time. */
export function status(i: ContentItem, now: number): 'off' | 'scheduled' | 'live' | 'expired' {
  if (i.enabled === false) return 'off';
  if (i.startsAt && now < i.startsAt) return 'scheduled';
  if (i.endsAt && now >= i.endsAt) return 'expired';
  return 'live';
}

/** The live item with the key in the visitor's language (fr-CA before fr), else the one with no locale. */
export function pick(items: ContentItem[], key: string, locale: string, now: number): ContentItem | undefined {
  const l = locale.trim().toLowerCase();
  const want = l ? [l, ...(l.includes('-') ? [l.slice(0, l.indexOf('-'))] : []), ''] : [''];
  for (const w of want) {
    const hit = items.find((i) => i.key === key && (i.locale ?? '').toLowerCase() === w && status(i, now) === 'live');
    if (hit) return hit;
  }
  return undefined;
}
