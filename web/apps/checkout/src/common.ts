export const money = (n: number) => `$${n.toFixed(2)}`;

export async function api(path: string, init?: RequestInit) {
  const res = await fetch(path, init);
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body };
}

/** The small tag at the foot of a micro frontend that says which version of it is running. */
export const versionTag = (app: string, version: string) =>
  `<p class="mfe-version muted small" data-testid="mfe-version-${app}" data-version="${version}">${app} micro app, version ${version}</p>`;

/** Shows the surveys one after the other (they share the corner of the page): the next one comes when the one before was answered or closed. */
export function askInTurn(asks: Array<{ selector: string; show: () => unknown }>, stopped: () => boolean) {
  const [first, ...rest] = asks;
  if (!first || stopped()) return;
  if (!first.show()) return askInTurn(rest, stopped); // answered or closed recently: nothing was shown
  const wait = window.setInterval(() => {
    if (document.querySelector(first.selector)) return;
    window.clearInterval(wait);
    window.setTimeout(() => askInTurn(rest, stopped), 600);
  }, 500);
}
