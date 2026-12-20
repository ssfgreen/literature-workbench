// Finding a passage of a PDF page from the words it starts and ends with, and the rectangles to draw
// over it. Used by the Learn view to show which parts of a paper a reading step is about.
//
// A page's text comes from pdf.js as a list of items (a run of characters with a position). Line
// breaks, hyphenation, ligatures and quote marks differ between PDFs and between extractors, so a
// passage is matched on letters and digits alone: "system-\nlevel directives" and "systemlevel
// directives" are the same text here.

/** One run of text on a page, as pdf.js getTextContent() gives it (the fields used here). */
export interface PdfTextItem {
  str: string;
  /** [a, b, c, d, e, f]: e and f are the left end of the baseline, in PDF units (y grows upwards). */
  transform: number[];
  width: number;
  height: number;
  hasEOL?: boolean;
  fontName?: string;
  /** The face's style, read from the font's name (PdfPane, fontStyle in learnText.ts); unset: regular. */
  bold?: boolean;
  italic?: boolean;
  mono?: boolean;
}

/** A passage: on one page, from the words in `from` to the words in `to` (or `from` alone). */
export interface Anchor {
  page: number;
  from: string;
  to?: string;
  /** What the passage is, shown as a chip beside the step ("Research questions"). */
  label?: string;
}

export interface TextPosition {
  item: number;
  char: number;
}
export interface TextRange {
  start: TextPosition;
  /** Exclusive. */
  end: TextPosition;
}
/** A rectangle in PDF units, x and y at its bottom left corner. */
export interface PdfRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const keep = (ch: string): string => ch.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]/g, "");

/** Letters and digits only, lower case, ligatures and accents undone. */
export const squash = (s: string): string => keep(s);

interface Squashed {
  text: string;
  /** For each character of `text`, where it came from. */
  at: TextPosition[];
}

function squashItems(items: PdfTextItem[]): Squashed {
  let text = "";
  const at: TextPosition[] = [];
  items.forEach((it, item) => {
    const chars = Array.from(it.str);
    let offset = 0;
    for (const ch of chars) {
      const k = keep(ch);
      for (let i = 0; i < k.length; i++) at.push({ item, char: offset });
      text += k;
      offset += ch.length;
    }
  });
  return { text, at };
}

/** Letters and digits below which `from` may well be found by chance, so where it stands alone is preferred. */
const SHORT_FROM = 30;
const WORD = /[\p{L}\p{N}]/u;

/**
 * How well an occurrence (its first and last characters) stands on its own: 2 when nothing but
 * numbering or punctuation shares its text items (a heading), 1 with a word break at each end, else 0.
 */
function standsAlone(items: PdfTextItem[], first: TextPosition, last: TextPosition): number {
  const before = items[first.item].str.slice(0, first.char);
  const after = items[last.item].str.slice(last.char + 1);
  if (!/\p{L}/u.test(before) && !/\p{L}/u.test(after)) return 2;
  return !WORD.test(before.slice(-1)) && !WORD.test(after.slice(0, 1)) ? 1 : 0;
}

/**
 * Where an anchor's passage is among a page's text items, or null when its words are not on the page.
 * `to` is looked for after `from`, so a common closing phrase finds the nearest one.
 */
export function findRange(items: PdfTextItem[], anchor: Pick<Anchor, "from" | "to">): TextRange | null {
  const from = squash(anchor.from);
  if (!from) return null;
  const page = squashItems(items);
  let a = page.text.indexOf(from);
  if (a < 0) return null;
  // A few words (a section heading) are also found inside other words or in the prose before the
  // heading: an occurrence that is a text item of its own wins, then one with a word break at each end.
  // (With `to`, the first occurrence is kept, so the closing words are looked for after it as before.)
  if (from.length < SHORT_FROM && !anchor.to) {
    let best = -1;
    let bestRank = -1;
    for (let i = a; i >= 0 && bestRank < 2; i = page.text.indexOf(from, i + 1)) {
      const r = standsAlone(items, page.at[i], page.at[i + from.length - 1]);
      if (r > bestRank) {
        best = i;
        bestRank = r;
      }
    }
    a = best;
  }
  let last = a + from.length - 1;
  if (anchor.to) {
    const to = squash(anchor.to);
    const b = to ? page.text.indexOf(to, a + from.length) : -1;
    if (b < 0) return null;
    last = b + to.length - 1;
  }
  const end = page.at[last];
  // Closing punctuation straight after the last word (a full stop, a bracket) belongs to the passage.
  const str = items[end.item].str;
  let stop = end.char + 1;
  while (stop < str.length && /[^\s\p{L}\p{N}]/u.test(str[stop])) stop++;
  return { start: page.at[a], end: { item: end.item, char: stop } };
}

/** The passage as plain text: its items joined, a space where a line ends. */
export function rangeText(items: PdfTextItem[], range: TextRange): string {
  let out = "";
  for (let i = range.start.item; i <= range.end.item && i < items.length; i++) {
    const it = items[i];
    const s = it.str.slice(i === range.start.item ? range.start.char : 0, i === range.end.item ? range.end.char : undefined);
    out += s;
    if (!it.hasEOL) continue;
    // A hyphen left at a line end joins the two halves of a word.
    if (/\p{L}-$/u.test(out)) out = out.slice(0, -1);
    else out += " ";
  }
  return out.replace(/\s+/g, " ").trim();
}

/**
 * Rectangles covering the passage, one per line of text. An item that is only partly inside the
 * passage is cut in proportion to its characters, which is close enough for a highlight.
 */
export function rangeRects(items: PdfTextItem[], range: TextRange): PdfRect[] {
  const rects: PdfRect[] = [];
  for (let i = range.start.item; i <= range.end.item && i < items.length; i++) {
    const it = items[i];
    const len = it.str.length;
    if (!len || !it.width) continue;
    const [a, b, , d, e, f] = it.transform;
    // Text turned on its side (a watermark in the margin) is left out.
    if (Math.abs(b) > Math.abs(a)) continue;
    const c0 = i === range.start.item ? range.start.char : 0;
    const c1 = i === range.end.item ? Math.min(len, range.end.char) : len;
    if (c1 <= c0) continue;
    const size = it.height || Math.abs(d) || 10;
    const x = e + (it.width * c0) / len;
    const w = (it.width * (c1 - c0)) / len;
    const rect = { x, y: f - size * 0.25, w, h: size * 1.2 };
    const prev = rects[rects.length - 1];
    // Same line and next to the last rectangle: one bar, not a row of pieces.
    if (prev && Math.abs(prev.y - rect.y) < size * 0.4 && rect.x >= prev.x && rect.x - (prev.x + prev.w) < size * 1.5) {
      prev.w = Math.max(prev.w, rect.x + rect.w - prev.x);
      prev.h = Math.max(prev.h, rect.h);
    } else {
      rects.push(rect);
    }
  }
  return rects;
}
