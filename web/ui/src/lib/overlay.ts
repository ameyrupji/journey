import { MICRO_APPS } from './issues';

/** The height of one row of version labels above a chart. */
export const OVERLAY_ROW = 13;

export interface OverlayApp {
  app: string;
  /** 1, 2, …: the colour and the row above the chart (the app on screen is 0). */
  tone: number;
  releases: Array<{ release: string; firstSeen: number }>;
}

/** The other micro apps whose releases are also marked: `?rel=catalog,checkout`, never the app on screen, in the order of the menu. */
export function overlayApps(params: URLSearchParams, app: string): string[] {
  const asked = new Set((params.get('rel') ?? '').split(',').map((a) => a.trim()));
  return MICRO_APPS.filter((a) => a !== app && asked.has(a));
}

/**
 * Whether the releases of the app on screen are marked. They are by default (no `rel` in the address); once `rel` is there it is the whole
 * list, and `rel=-` means none at all.
 */
export const overlayShowsOwn = (params: URLSearchParams, app: string): boolean => !params.has('rel') || (params.get('rel') ?? '').split(',').includes(app);

/** Every micro app the releases can be marked for, the one on screen first. Empty when all micro apps are shown (their releases are already marked). */
export const overlayChoices = (app: string): string[] => (app ? [app, ...MICRO_APPS.filter((a) => a !== app)] : []);

/** The address part for the apps ticked (the one on screen included): the default (only the app on screen) leaves the address clean. */
export function overlayParam(app: string, ticked: string[]): string {
  if (ticked.length === 0) return '-';
  return ticked.length === 1 && ticked[0] === app ? '' : ticked.join(',');
}

/** The space a chart needs above its plot for the rows of other apps' version labels. */
export const overlayLift = (n: number): number => n * OVERLAY_ROW;
