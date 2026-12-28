import type { AppChannel, ClientEvent, JourneyInstance } from '@journey/sdk';

/**
 * What the Maple Market shell and its micro frontends agree on. A micro frontend is built on its own, per version, and loaded by the shell at run
 * time (Module Federation). It imports nothing from the shell: everything it needs arrives in `MountContext`, and it hands back a `MountedApp`.
 * Only types live here, so a version built a year ago still works with a newer shell as long as this contract has not changed.
 */
export type MfeName = 'catalog' | 'checkout';

export interface Product {
  id: string;
  name: string;
  price: number;
}

/** The cart is the shell's: the header shows its count, the catalog fills it, the checkout empties it. */
export interface Cart {
  items(): readonly Product[];
  add(p: Product): void;
  clear(): void;
  total(): number;
  onChange(cb: () => void): () => void;
}

export interface MountContext {
  app: MfeName;
  /** The version being mounted (the folder it was built from). */
  version: string;
  /** The path the shell is on when it mounts the app (`/catalog`, `/checkout`, `/confirmation`). */
  path: string;
  /** The Journey instance of the shell: one for the whole page, so a session holds every micro app. */
  journey: JourneyInstance;
  /** `journey.forApp(<this app's key>)`: its flags, content, configuration and feedback. */
  channel: AppChannel;
  /** Emits an event attributed to this micro app. */
  track(event: ClientEvent): void;
  cart: Cart;
  navigate(path: string): void;
  /** The one-line notice under the header (the cart limit); `undefined` hides it. */
  note(text: string | undefined): void;
}

export interface MountedApp {
  /** The shell moved to another path that this app also owns (the checkout owns `/checkout` and `/confirmation`). */
  update(path: string): void;
  /** Take everything this app added to the page and every listener it registered. */
  unmount(): void;
}

/** What a remote exposes as `./App`. */
export interface MfeModule {
  mount(el: HTMLElement, ctx: MountContext): MountedApp;
}

/** `web/demo/public/mfe/manifest.json`, written by `web/apps/build.mjs`: the versions that have been built, newest last. */
export interface MfeManifest {
  [app: string]: { latest: string; versions: Array<{ version: string; title: string; notes: string }> };
}
