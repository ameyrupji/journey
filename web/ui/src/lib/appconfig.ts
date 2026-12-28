import type { ConfigChange, ConfigProv, ConfigVersion } from '../api/types';

/**
 * Application configuration is one JSON document per micro app. This file has what the page needs to show and edit it: the same checks the
 * server makes (so a mistake shows as it is typed), the same diff and provenance rules as the server (so the editor can say what a new version
 * would change, and the mock API can answer), and the small operations the pretty editor uses. The server checks everything again.
 */
export const MAX_BYTES = 20_000;
export const MAX_DEPTH = 8;
export const MAX_NODES = 1000;
export const MAX_STRING = 1000;
export const MAX_ARRAY = 200;
export const MAX_NOTE = 300;
/** A named configuration (docs/contracts.md, "Named configurations"): `default` is the one every app has, the others are named like this, at most 20 per app. */
export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const MAX_NAMED = 20;
/** The configuration a page is about, from `?name=`: '' for the default one (also what a missing or bad name means). */
export const nameParam = (params: URLSearchParams): string => {
  const n = params.get('name') ?? '';
  return n && n !== 'default' && NAME_RE.test(n) ? n : '';
};
/** What is wrong with a name for a new configuration, or '' (also '' while nothing is typed: the button says what is missing). */
export function configNameProblem(name: string, existing: string[]): string {
  if (!name) return '';
  if (name === 'default') return 'default is the configuration every app has already: choose another name.';
  if (!NAME_RE.test(name)) return 'A configuration name is lower case letters, digits and dashes, up to 40, starting with a letter or a digit.';
  if (existing.includes(name)) return `There is a configuration called ${name} already.`;
  if (existing.filter((n) => n !== 'default').length >= MAX_NAMED) return `An app has at most ${MAX_NAMED} named configurations.`;
  return '';
}
export const KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** The same words the server refuses in a key: the configuration goes to every browser, so a secret must never be stored. */
export const SECRET_LIKE = /(secret|passw|token|credential|private|api[-_]?key|apikey|auth[-_]?key|signing)/i;

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Kind = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null';
export type Seg = string | number;

export function kindOf(v: unknown): Kind {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return 'array';
  const t = typeof v;
  return t === 'object' ? 'object' : t === 'string' ? 'string' : t === 'number' ? 'number' : 'boolean';
}
export const isContainer = (v: unknown): boolean => kindOf(v) === 'object' || kindOf(v) === 'array';
export const KINDS: Kind[] = ['string', 'number', 'boolean', 'null', 'object', 'array'];
export const KIND_LABEL: Record<Kind, string> = { string: 'Text', number: 'Number', boolean: 'True / false', null: 'Empty (null)', object: 'Group', array: 'List' };
export const defaultFor = (k: Kind): Json => (k === 'string' ? '' : k === 'number' ? 0 : k === 'boolean' ? false : k === 'object' ? {} : k === 'array' ? [] : null);

/** A path written the way the server writes it: a.b[0].c */
export function pathOf(segs: Seg[]): string {
  return segs.reduce<string>((p, s) => (typeof s === 'number' ? `${p}[${s}]` : p ? `${p}.${s}` : s), '');
}

/** What is wrong with a document, or ''. The server checks it again. */
export function docProblem(v: unknown): string {
  if (kindOf(v) !== 'object') return 'The configuration must be a JSON object, such as {"cart": {"maxItems": 10}}.';
  let nodes = 0;
  const walk = (x: unknown, path: string, depth: number): string => {
    if (++nodes > MAX_NODES) return `The configuration has more than ${MAX_NODES} elements.`;
    if (depth > MAX_DEPTH) return `The configuration is nested more than ${MAX_DEPTH} levels deep (at ${path}).`;
    if (Array.isArray(x)) {
      if (x.length > MAX_ARRAY) return `A list has at most ${MAX_ARRAY} items (at ${path}).`;
      for (let i = 0; i < x.length; i++) {
        const e = walk(x[i], `${path}[${i}]`, depth + 1);
        if (e) return e;
      }
    } else if (x !== null && typeof x === 'object') {
      for (const [k, c] of Object.entries(x)) {
        if (!KEY_RE.test(k)) return `The key "${k}" is letters, digits, - and _ (up to 64), with no dots, spaces or brackets.`;
        if (SECRET_LIKE.test(k)) return `The key "${k}" looks like a secret: the configuration goes to every browser, so passwords, tokens and keys must never be stored here.`;
        const e = walk(c, path ? `${path}.${k}` : k, depth + 1);
        if (e) return e;
      }
    } else if (typeof x === 'string' && x.length > MAX_STRING) return `A text is at most ${MAX_STRING} characters (at ${path}).`;
    else if (typeof x === 'number' && !Number.isFinite(x)) return `${path} is not a usable number.`;
    return '';
  };
  return walk(v, '', 0);
}

/** Text to a document: parsed, with the problem if it is not valid. */
export function parseDoc(text: string): { ok: true; doc: Json } | { ok: false; error: string } {
  if (!text.trim()) return { ok: false, error: 'The configuration is empty.' };
  if (text.length > MAX_BYTES) return { ok: false, error: `The configuration is at most ${MAX_BYTES.toLocaleString('en-US')} characters.` };
  let doc: Json;
  try {
    doc = JSON.parse(text) as Json;
  } catch (e) {
    return { ok: false, error: `This is not valid JSON: ${(e as Error).message}` };
  }
  const p = docProblem(doc);
  return p ? { ok: false, error: p } : { ok: true, doc };
}

/** A document as text: two-space indentation, keys in their order. */
export const stringify = (doc: unknown): string => JSON.stringify(doc, null, 2);
/** Two documents have the same content (the order of keys does not matter). */
export function same(a: unknown, b: unknown): boolean {
  const ka = kindOf(a);
  if (ka !== kindOf(b)) return false;
  if (ka === 'array') return (a as unknown[]).length === (b as unknown[]).length && (a as unknown[]).every((x, i) => same(x, (b as unknown[])[i]));
  if (ka === 'object') {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const keys = Object.keys(ao);
    return keys.length === Object.keys(bo).length && keys.every((k) => k in bo && same(ao[k], bo[k]));
  }
  return a === b;
}

// ---------------------------------------------------------------- the diff (the same rules as the server's Diff)
const raw = (v: unknown): unknown => (isContainer(v) ? undefined : (v ?? null));
const kids = (path: string, v: unknown): Array<[string, unknown]> =>
  Array.isArray(v) ? v.map((c, i) => [`${path}[${i}]`, c]) : v !== null && typeof v === 'object' ? Object.keys(v as object).sort().map((k) => [path ? `${path}.${k}` : k, (v as Record<string, unknown>)[k]]) : [];

function emit(out: ConfigChange[], op: 'added' | 'removed', path: string, v: unknown): void {
  const r = raw(v);
  out.push({ path, op, kind: kindOf(v), ...(r === undefined ? {} : op === 'added' ? { after: r } : { before: r }) });
  for (const [p, c] of kids(path, v)) emit(out, op, p, c);
}

function walk(out: ConfigChange[], path: string, a: unknown, b: unknown): void {
  const ka = kindOf(a);
  if (ka === 'object' && kindOf(b) === 'object') {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    for (const k of [...new Set([...Object.keys(ao), ...Object.keys(bo)])].sort()) {
      const p = path ? `${path}.${k}` : k;
      if (!(k in ao)) emit(out, 'added', p, bo[k]);
      else if (!(k in bo)) emit(out, 'removed', p, ao[k]);
      else walk(out, p, ao[k], bo[k]);
    }
    return;
  }
  if (ka === 'array' && kindOf(b) === 'array') {
    const aa = a as unknown[];
    const ba = b as unknown[];
    for (let i = 0; i < Math.max(aa.length, ba.length); i++) {
      const p = `${path}[${i}]`;
      if (i >= aa.length) emit(out, 'added', p, ba[i]);
      else if (i >= ba.length) emit(out, 'removed', p, aa[i]);
      else walk(out, p, aa[i], ba[i]);
    }
    return;
  }
  if (same(a, b)) return;
  for (const [p, c] of kids(path, a)) emit(out, 'removed', p, c);
  const [ra, rb] = [raw(a), raw(b)];
  out.push({ path, op: 'changed', kind: kindOf(b), ...(ra === undefined ? {} : { before: ra }), ...(rb === undefined ? {} : { after: rb }) });
  for (const [p, c] of kids(path, b)) emit(out, 'added', p, c);
}

/** What changed from document a to document b: every element added, changed or removed, in path order. */
export function diffDocs(a: unknown, b: unknown): ConfigChange[] {
  const out: ConfigChange[] = [];
  walk(out, '', a ?? {}, b);
  return out;
}

export function countOf(changes: ConfigChange[]): { added: number; changed: number; removed: number } {
  return { added: changes.filter((c) => c.op === 'added').length, changed: changes.filter((c) => c.op === 'changed').length, removed: changes.filter((c) => c.op === 'removed').length };
}

const parentOf = (path: string): string => {
  const i = Math.max(path.lastIndexOf('.'), path.lastIndexOf('['));
  return i < 0 ? '' : path.slice(0, i);
};

/**
 * For every element of the document at version `upTo`: the version it was introduced in and when it was last changed, and by whom (the same rules as
 * the server's Provenance). An element removed and added again was introduced again; a group or list counts as changed when anything inside it did.
 */
export function provenance(versions: Array<Pick<ConfigVersion, 'version' | 'createdBy' | 'createdAt'> & { changes: ConfigChange[] }>, upTo: number): Record<string, ConfigProv> {
  const out: Record<string, ConfigProv> = {};
  for (const v of [...versions].sort((x, y) => x.version - y.version)) {
    if (v.version > upTo) break;
    for (const c of v.changes) {
      if (c.op === 'added') out[c.path] = { introducedIn: v.version, introducedAt: v.createdAt, introducedBy: v.createdBy, updatedIn: v.version, updatedAt: v.createdAt, updatedBy: v.createdBy, updates: 0 };
      else if (c.op === 'changed') {
        const p = out[c.path] ?? { introducedIn: v.version, introducedAt: v.createdAt, introducedBy: v.createdBy, updatedIn: 0, updatedAt: 0, updatedBy: '', updates: 0 };
        out[c.path] = { ...p, updatedIn: v.version, updatedAt: v.createdAt, updatedBy: v.createdBy, updates: p.updates + 1 };
      } else delete out[c.path];
    }
    for (const c of v.changes) {
      for (let a = parentOf(c.path); a !== ''; a = parentOf(a)) {
        const p = out[a];
        if (p && p.updatedIn !== v.version) out[a] = { ...p, updatedIn: v.version, updatedAt: v.createdAt, updatedBy: v.createdBy, updates: p.updates + 1 };
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- the pretty editor's operations (on a copy: the document is never changed in place)
export function getAt(doc: Json, segs: Seg[]): Json | undefined {
  let cur: unknown = doc;
  for (const s of segs) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string | number, unknown>)[s];
  }
  return cur as Json | undefined;
}

const clone = (v: Json): Json => JSON.parse(JSON.stringify(v)) as Json;

/** The document with the value at the path replaced. */
export function setAt(doc: Json, segs: Seg[], value: Json): Json {
  if (segs.length === 0) return value;
  const next = clone(doc);
  const parent = getAt(next, segs.slice(0, -1)) as Record<string | number, Json>;
  parent[segs[segs.length - 1]!] = value;
  return next;
}

/** The document without the element at the path (an item of a list closes the gap). */
export function removeAt(doc: Json, segs: Seg[]): Json {
  const next = clone(doc);
  const parent = getAt(next, segs.slice(0, -1));
  const last = segs[segs.length - 1]!;
  if (Array.isArray(parent)) parent.splice(last as number, 1);
  else if (parent && typeof parent === 'object') delete (parent as Record<string, Json>)[last as string];
  return next;
}

/** The document with a key renamed, in the same place among its neighbours. */
export function renameKey(doc: Json, segs: Seg[], to: string): Json {
  const next = clone(doc);
  const parent = getAt(next, segs.slice(0, -1)) as Record<string, Json>;
  const from = segs[segs.length - 1] as string;
  const entries = Object.entries(parent).map(([k, v]) => [k === from ? to : k, v] as const);
  for (const k of Object.keys(parent)) delete parent[k];
  for (const [k, v] of entries) parent[k] = v;
  return next;
}

/** The document with a key added to the group at the path (at the end), or an item added to the list. */
export function addTo(doc: Json, segs: Seg[], key: string | undefined, value: Json): Json {
  const next = clone(doc);
  const target = getAt(next, segs);
  if (Array.isArray(target)) target.push(value);
  else if (target && typeof target === 'object') (target as Record<string, Json>)[key as string] = value;
  return next;
}

/** A short summary of a group or list for when it is folded. */
export function summary(v: unknown): string {
  if (Array.isArray(v)) return `${v.length} ${v.length === 1 ? 'item' : 'items'}`;
  if (v !== null && typeof v === 'object') {
    const n = Object.keys(v).length;
    return `${n} ${n === 1 ? 'key' : 'keys'}`;
  }
  return '';
}

/** How an app reads an element. */
export function codeSample(path: string, v: unknown): string {
  const fallback = typeof v === 'string' ? `'${v.replace(/'/g, "\\'")}'` : isContainer(v) ? (Array.isArray(v) ? '[]' : '{}') : String(v);
  return `journey.config('${path}', ${fallback})`;
}
