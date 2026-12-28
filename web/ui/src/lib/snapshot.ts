/** How many of a page's sessions to try, newest clicker first, before giving up on a picture of it. */
export const SNAPSHOT_SESSIONS = 3;

/**
 * Fit a recorded page, `pageWidth` px wide and `docHeight` px tall, into a stage `stageWidth` px wide: how much to shrink it, and the
 * stage's height over its width. The shape is the page's own (within wide limits), so spots that are placed as shares of the page
 * land on the same part of the picture.
 */
export function fitSnapshot(stageWidth: number, pageWidth: number, docHeight = 0): { scale: number; aspect: number } {
  const scale = stageWidth > 0 && pageWidth > 0 ? stageWidth / pageWidth : 0;
  const aspect = pageWidth > 0 && docHeight > 0 ? Math.max(0.4, Math.min(12, docHeight / pageWidth)) : 0;
  return { scale, aspect };
}
