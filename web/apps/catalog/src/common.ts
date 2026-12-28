import type { Product } from '@maple/mfe-contract';

export const EMOJI: Record<string, string> = { p1: '🍯', p2: '🍘', p3: '☕', p4: '🍞' };
export const money = (n: number) => `$${n.toFixed(2)}`;

export async function api(path: string, init?: RequestInit) {
  const res = await fetch(path, init);
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body };
}

export function productCard(p: Product) {
  return `<article class="item"><div class="emoji" aria-hidden="true">${EMOJI[p.id] ?? '🛒'}</div><h3>${p.name}</h3><p class="price">${money(p.price)}</p><button type="button" data-add="${p.id}" data-testid="add-${p.id}">Add to cart</button></article>`;
}

/** The small tag at the foot of a micro frontend that says which version of it is running. */
export const versionTag = (app: string, version: string) =>
  `<p class="mfe-version muted small" data-testid="mfe-version-${app}" data-version="${version}">${app} micro app, version ${version}</p>`;
