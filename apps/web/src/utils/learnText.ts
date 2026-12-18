// A PDF page's text as paragraphs and headings, for the Learn view's text mode: the paper read as plain
// text in the page instead of as a picture of the PDF, with the same passages marked.
//
// The text comes from pdf.js as positioned runs (learnAnchors.ts PdfTextItem). Runs are joined into
// lines, lines into blocks, and a block is called a heading when it is short and set larger or in
// another face than the page's body text, or numbered like a section ("3.1 Participants"). Running
// heads and page numbers are left out. It is a reading aid, not a faithful conversion: tables come out
// as loose lines, and figures not at all.
import type { PdfTextItem, TextRange } from "./learnAnchors";

/** A passage to mark, already found on the page (learnAnchors.ts findRange). */
export interface MarkedRange {
  id: string;
  colour: string;
  range: TextRange;
}

/** A stretch of a block's text with one set of marks (the ids of the passages it is part of). */
export interface TextSegment {
  text: string;
  marks: string[];
}

export interface TextBlock {
  kind: "heading" | "paragraph";
  page: number;
  segments: TextSegment[];
  /** Ids of the passages that start in this block, in the order they start. */
  starts: string[];
}

interface Piece {
  text: string;
  marks: string[];
}

interface Line {
  x: number;
  y: number;
  size: number;
  font: string;
  pieces: Piece[];
  text: string;
  starts: string[];
}

const sameMarks = (a: string[], b: string[]): boolean => a.length === b.length && a.every((m, i) => m === b[i]);

/** One item's text cut where passages start and end inside it. */
function cutItem(item: PdfTextItem, index: number, ranges: MarkedRange[]): Piece[] {
  const len = item.str.length;
  const cuts = new Set<number>([0, len]);
  const inside: Array<{ id: string; from: number; to: number }> = [];
  for (const r of ranges) {
    if (index < r.range.start.item || index > r.range.end.item) continue;
    const from = index === r.range.start.item ? Math.min(len, r.range.start.char) : 0;
    const to = index === r.range.end.item ? Math.min(len, r.range.end.char) : len;
    if (to <= from) continue;
    inside.push({ id: r.id, from, to });
    cuts.add(from);
    cuts.add(to);
  }
  const at = [...cuts].sort((a, b) => a - b);
  const out: Piece[] = [];
  for (let i = 0; i + 1 < at.length; i++) {
    const text = item.str.slice(at[i], at[i + 1]);
    if (text) out.push({ text, marks: inside.filter((r) => r.from <= at[i] && r.to >= at[i + 1]).map((r) => r.id) });
  }
  return out;
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

const NUMBERED_HEADING = /^(\d{1,2}(\.\d{1,2}){0,3}\.?|[A-Z]\.\d{1,2})\s+\p{Lu}/u;
const NAMED_HEADING = /^(abstract|keywords|ccs concepts|references|acknowledg(e)?ments?|appendix\b.*|introduction|conclusions?|discussion|limitations)$/i;

/**
 * The blocks of one page. `pageHeight` is in PDF units; `ranges` are the passages found on this page.
 * Lines in the top and bottom margins (running heads, page numbers) are dropped, except on page 1,
 * whose top holds the title.
 */
export function pageBlocks(items: PdfTextItem[], page: number, pageHeight: number, ranges: MarkedRange[] = []): TextBlock[] {
  // Lines: a run of items until pdf.js says the line ends, or the baseline moves.
  const lines: Line[] = [];
  let cur = null as Line | null;
  const close = () => {
    if (cur && cur.text.trim()) lines.push(cur);
    cur = null;
  };
  items.forEach((it, index) => {
    const [a, b, , d, e, f] = it.transform;
    const sideways = Math.abs(b) > Math.abs(a);
    const size = it.height || Math.abs(d) || 10;
    if (!sideways && it.str) {
      if (cur && it.str.trim() && Math.abs(f - cur.y) > cur.size * 0.6) close();
      if (!cur) cur = { x: e, y: f, size, font: it.fontName ?? "", pieces: [], text: "", starts: [] };
      // The line's size and face are those of most of its characters, so a superscript does not set them.
      if (it.str.trim().length > cur.text.trim().length) {
        cur.size = size;
        cur.font = it.fontName ?? "";
      }
      for (const r of ranges) if (r.range.start.item === index) cur.starts.push(r.id);
      cur.pieces.push(...cutItem(it, index, ranges));
      cur.text += it.str;
    }
    if (it.hasEOL) close();
  });
  close();

  const weighted: number[] = [];
  const faces = new Map<string, number>();
  for (const l of lines) {
    const n = l.text.trim().length;
    for (let i = 0; i < n; i += 8) weighted.push(l.size);
    faces.set(l.font, (faces.get(l.font) ?? 0) + n);
  }
  const body = median(weighted) || 10;
  // A running head is small type near the top edge; a page number sits at the bottom edge.
  const inTopMargin = (l: Line) => page > 1 && (l.y > pageHeight * 0.94 || (l.y > pageHeight * 0.9 && l.size < body * 0.95));
  const kept = lines.filter((l) => !inTopMargin(l) && l.y > pageHeight * 0.06);
  if (!kept.length) return [];
  const bodyFace = [...faces].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";

  const isHeading = (l: Line): boolean => {
    const t = l.text.trim();
    if (!t || t.length > 90 || /[.,;:]$/.test(t)) return false;
    const named = NUMBERED_HEADING.test(t) || NAMED_HEADING.test(t);
    // A title is much larger than the text; a section heading is a little larger or in another face,
    // and numbered or one of the usual names. (Authors' names are larger too, and are not headings.)
    if (l.size >= body * 1.5) return true;
    // "3.1.1 Participants. We recruited..." is a paragraph that opens with a run-in heading.
    if (/[.:]\s+\S/.test(t.replace(/^[\dA-Z.]+\s+/, ""))) return false;
    return named && (l.size > body * 1.05 || (l.font !== bodyFace && l.size >= body * 0.97));
  };

  const blocks: TextBlock[] = [];
  type Open = { kind: TextBlock["kind"]; pieces: Piece[]; starts: string[]; last: Line; left: number };
  // (The cast keeps TypeScript from narrowing this to null, since it is set inside flush().)
  let open = null as Open | null;
  const flush = () => {
    if (!open) return;
    const segments: TextSegment[] = [];
    for (const p of open.pieces) {
      const prev = segments[segments.length - 1];
      if (prev && sameMarks(prev.marks, p.marks)) prev.text += p.text;
      else segments.push({ text: p.text, marks: p.marks });
    }
    for (const s of segments) s.text = s.text.replace(/\s+/g, " ");
    if (segments.length) {
      segments[0].text = segments[0].text.replace(/^\s+/, "");
      segments[segments.length - 1].text = segments[segments.length - 1].text.replace(/\s+$/, "");
    }
    const filled = segments.filter((s) => s.text);
    if (filled.length) blocks.push({ kind: open.kind, page, segments: filled, starts: open.starts });
    open = null;
  };

  for (const l of kept) {
    const heads: boolean = isHeading(l);
    // A heading too long for its line carries on in the same type on the next one.
    const carries: boolean =
      !heads &&
      open?.kind === "heading" &&
      l.font === open.last.font &&
      Math.abs(l.size - open.last.size) < 0.3 &&
      open.last.y - l.y > 0 &&
      open.last.y - l.y < l.size * 1.8 &&
      l.text.trim().length < 70 &&
      !/[.:]\s+\S/.test(l.text.trim());
    const kind: TextBlock["kind"] = heads || carries ? "heading" : "paragraph";
    // A numbered or named heading always starts afresh; a title set over several lines stays together.
    const t = l.text.trim();
    const ownHeading = heads && (NUMBERED_HEADING.test(t) || NAMED_HEADING.test(t) || !open || Math.abs(l.size - open.last.size) > 0.3);
    let fresh = !open || open.kind !== kind || ownHeading;
    if (open && !fresh) {
      const gap = open.last.y - l.y;
      const nextColumn = gap < -l.size; // the text went back up the page
      const farApart = gap > Math.max(open.last.size, l.size) * 1.75;
      const otherSize = Math.abs(l.size - open.last.size) > body * 0.12;
      const indented = l.x - open.left > l.size * 0.6 && l.x - open.left < l.size * 4 && Math.abs(open.last.x - open.left) < l.size * 0.6;
      // A column break in the middle of a sentence carries the paragraph on.
      const midSentence = nextColumn && !/[.!?:”"']\s*$/.test(open.last.text) && /^\s*\p{Ll}/u.test(l.text);
      fresh = (nextColumn && !midSentence) || farApart || otherSize || (kind === "paragraph" && indented);
    }
    if (fresh) {
      flush();
      open = { kind, pieces: [], starts: [], last: l, left: l.x };
    } else if (open) {
      // Join to the line before: a word broken by a hyphen is put back together, otherwise a space.
      const tail = open.pieces[open.pieces.length - 1];
      const soFar = open.pieces.slice(-3).map((p) => p.text).join("");
      if (tail && /\p{L}-\s*$/u.test(soFar) && /^\s*\p{Ll}/u.test(l.text)) tail.text = tail.text.replace(/-\s*$/, "");
      else if (tail && !/\s$/.test(tail.text)) open.pieces.push({ text: " ", marks: tail.marks.filter((m) => l.pieces[0]?.marks.includes(m)) });
      if (l.x < open.left) open.left = l.x;
    }
    open!.pieces.push(...l.pieces.map((p) => ({ ...p })));
    open!.starts.push(...l.starts);
    open!.last = l;
  }
  flush();
  return blocks;
}

/**
 * The blocks to show when the text is condensed to its passages: a block with no marked text goes,
 * unless it is a heading and headings are kept; in the others only the marked text stays, with "…"
 * where words were left out.
 */
export function condense(blocks: TextBlock[], keepHeadings: boolean): TextBlock[] {
  const out: TextBlock[] = [];
  for (const b of blocks) {
    const marked = b.segments.some((s) => s.marks.length);
    if (!marked) {
      if (b.kind === "heading" && keepHeadings) out.push(b);
      continue;
    }
    if (b.kind === "heading") {
      out.push(b);
      continue;
    }
    const segments: TextSegment[] = [];
    b.segments.forEach((s, i) => {
      if (s.marks.length) segments.push(s);
      else if (s.text.trim() && segments[segments.length - 1]?.text !== " … ") segments.push({ text: i === 0 ? "… " : i === b.segments.length - 1 ? " …" : " … ", marks: [] });
    });
    out.push({ ...b, segments });
  }
  return out;
}

/** How many blocks of context are opened before and after a passage's block (0: none). */
export interface Context {
  before: number;
  after: number;
}

/** A block of the condensed text: where it is in the full text, and what it is there for. */
export interface CondensedBlock extends TextBlock {
  /** Its place among the page blocks the condensed text was made from. */
  source: number;
  /** "passage": holds marked text. "context": opened around a passage. "heading": a kept heading. */
  role: "passage" | "context" | "heading";
  /** A passage block shown whole, because context around it is open. */
  whole?: boolean;
}

/**
 * condense(), with context that can be opened around a passage: `context` says, by a passage block's
 * place in `blocks`, how many blocks before and after it to show in full. Opening either side also
 * shows the passage's own paragraph whole. Context never repeats a block that is already shown.
 */
export function condenseWithContext(blocks: TextBlock[], keepHeadings: boolean, context: ReadonlyMap<number, Context>): CondensedBlock[] {
  const marked = (b: TextBlock) => b.segments.some((s) => s.marks.length);
  const opened = new Set<number>();
  const whole = new Set<number>();
  for (const [i, c] of context) {
    if (!blocks[i] || !marked(blocks[i]) || (c.before <= 0 && c.after <= 0)) continue;
    whole.add(i);
    for (let k = 1; k <= c.before && i - k >= 0; k++) opened.add(i - k);
    for (let k = 1; k <= c.after && i + k < blocks.length; k++) opened.add(i + k);
  }
  const out: CondensedBlock[] = [];
  blocks.forEach((b, i) => {
    const has = marked(b);
    // A neighbour that is itself a passage is shown whole too: that is its context.
    if (has && (whole.has(i) || opened.has(i))) out.push({ ...b, source: i, role: "passage", whole: true });
    else if (has) out.push({ ...condense([b], keepHeadings)[0], source: i, role: "passage" });
    else if (opened.has(i)) out.push({ ...b, source: i, role: b.kind === "heading" ? "heading" : "context" });
    else if (b.kind === "heading" && keepHeadings) out.push({ ...b, source: i, role: "heading" });
  });
  return out;
}
