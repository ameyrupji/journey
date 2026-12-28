export const MAX_NOTES = 4000;
/** A popover shows at most this much of the notes: about five lines. A longer text gets "Read more". */
export const PREVIEW_CHARS = 240;
export const PREVIEW_LINES = 5;

export interface Preview {
  text: string;
  /** There is more than the preview shows. */
  truncated: boolean;
}

/** The first few lines of the notes, cut at a word, for a popover. */
export function preview(notes: string, chars = PREVIEW_CHARS, lines = PREVIEW_LINES): Preview {
  const all = notes.split('\n');
  let text = all.slice(0, lines).join('\n');
  let truncated = all.length > lines;
  if (text.length > chars) {
    const cut = text.slice(0, chars);
    const at = cut.lastIndexOf(' ');
    text = (at > chars * 0.6 ? cut.slice(0, at) : cut).trimEnd();
    truncated = true;
  }
  return { text: truncated ? `${text}…` : text, truncated };
}

export interface LabelSpot {
  x: number;
  anchor: 'start' | 'end';
  text: string;
}

const CHAR_W = 7; // about the width of a character of the 11px bold label
const PAD = 6; // air between two labels on one row

/**
 * The row (0 is the top one) of each version label above a chart. They all sit on the same row, so they read as one line of versions,
 * and only a label that would touch one already on the row goes to the next row down.
 */
export function labelRows(spots: LabelSpot[]): number[] {
  const rows: Array<Array<[number, number]>> = [];
  return spots.map((s) => {
    const w = s.text.length * CHAR_W + 4;
    const span: [number, number] = s.anchor === 'end' ? [s.x - w, s.x] : [s.x, s.x + w];
    let row = 0;
    while ((rows[row] ?? []).some(([a, b]) => span[0] < b + PAD && span[1] + PAD > a)) row++;
    (rows[row] ??= []).push(span);
    return row;
  });
}
