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

/** The part of a page a figure or table takes up, in PDF units with y measured down from the top. */
export interface FigureRegion {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface TextBlock {
  /** "figure" is a figure or table: its caption is the block's text, its picture a region of the page. */
  kind: "heading" | "paragraph" | "figure";
  /** For a figure: "Figure 2" or "Table 1", and where its picture is on the page (none: caption only). */
  label?: string;
  region?: FigureRegion | null;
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
  /** Right end of the line. */
  right: number;
  /** Part of a figure or table: left out of the text. */
  inFigure?: boolean;
  /** The first line of a caption, and what it captions. */
  caption?: { label: string; table: boolean };
  x: number;
  y: number;
  size: number;
  font: string;
  pieces: Piece[];
  text: string;
  starts: string[];
}

const sameMarks = (a: string[], b: string[]): boolean =>
  a.length === b.length && a.every((m, i) => m === b[i]);

/** One item's text cut where passages start and end inside it. */
function cutItem(
  item: PdfTextItem,
  index: number,
  ranges: MarkedRange[],
): Piece[] {
  const len = item.str.length;
  const cuts = new Set<number>([0, len]);
  const inside: Array<{ id: string; from: number; to: number }> = [];
  for (const r of ranges) {
    if (index < r.range.start.item || index > r.range.end.item) continue;
    const from =
      index === r.range.start.item ? Math.min(len, r.range.start.char) : 0;
    const to =
      index === r.range.end.item ? Math.min(len, r.range.end.char) : len;
    if (to <= from) continue;
    inside.push({ id: r.id, from, to });
    cuts.add(from);
    cuts.add(to);
  }
  const at = [...cuts].sort((a, b) => a - b);
  const out: Piece[] = [];
  for (let i = 0; i + 1 < at.length; i++) {
    const text = item.str.slice(at[i], at[i + 1]);
    if (text)
      out.push({
        text,
        marks: inside
          .filter((r) => r.from <= at[i] && r.to >= at[i + 1])
          .map((r) => r.id),
      });
  }
  return out;
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

const CAPTION = /^(Figure|Fig\.|Table)\s+(\d{1,3})\s*[.:|]?(\s|$)/;
const NUMBERED_HEADING =
  /^(\d{1,2}(\.\d{1,2}){0,3}\.?|[A-Z]\.\d{1,2})\s+\p{Lu}/u;
const NAMED_HEADING =
  /^(abstract|keywords|ccs concepts|references|acknowledg(e)?ments?|appendix\b.*|introduction|conclusions?|discussion|limitations)$/i;

/**
 * The blocks of one page. `pageHeight` is in PDF units; `ranges` are the passages found on this page.
 * Lines in the top and bottom margins (running heads, page numbers) are dropped, except on page 1,
 * whose top holds the title.
 */
export function pageBlocks(
  items: PdfTextItem[],
  page: number,
  pageHeight: number,
  ranges: MarkedRange[] = [],
): TextBlock[] {
  return pageBlocksAndFigures(items, page, pageHeight, ranges);
}

function pageBlocksAndFigures(
  items: PdfTextItem[],
  page: number,
  pageHeight: number,
  ranges: MarkedRange[],
): TextBlock[] {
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
      if (!cur)
        cur = {
          x: e,
          y: f,
          right: e,
          size,
          font: it.fontName ?? "",
          pieces: [],
          text: "",
          starts: [],
        };
      if (it.str.trim()) cur.right = Math.max(cur.right, e + it.width);
      // The line's size and face are those of most of its characters, so a superscript does not set them.
      if (it.str.trim().length > cur.text.trim().length) {
        cur.size = size;
        cur.font = it.fontName ?? "";
      }
      for (const r of ranges)
        if (r.range.start.item === index) cur.starts.push(r.id);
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
  const inTopMargin = (l: Line) =>
    page > 1 &&
    (l.y > pageHeight * 0.94 ||
      (l.y > pageHeight * 0.9 && l.size < body * 0.95));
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
    return (
      named &&
      (l.size > body * 1.05 || (l.font !== bodyFace && l.size >= body * 0.97))
    );
  };

  // Figures and tables: a caption ("Figure 2: ...", "Table 1. ...") and the part of the page it belongs
  // to. A figure sits above its caption and a table below it. The picture runs from the caption to the
  // nearest line of running text (body type, about a full column wide) or heading, or to the page's
  // margin. Lines inside it (axis labels, table cells) are taken out of the text.
  const bodyLines = kept.filter(
    (l) => Math.abs(l.size - body) < body * 0.04 && l.font === bodyFace,
  );
  const columnWidth =
    median(bodyLines.map((l) => l.right - l.x).filter((w) => w > 60)) || 200;
  const left = Math.min(...kept.map((l) => l.x));
  const right = Math.max(...kept.map((l) => l.right));
  const mid = (left + right) / 2;
  const isRunningText = (l: Line) =>
    (bodyLines.includes(l) &&
      l.right - l.x > columnWidth * 0.8 &&
      !CAPTION.test(l.text.trim())) ||
    isHeading(l);
  const regions = new Map<Line, FigureRegion | null>();
  // Figures first, so that a table knows where the figures under it begin.
  for (const tables of [false, true])
    for (let i = 0; i < kept.length; i++) {
      const l = kept[i];
      const m = CAPTION.exec(l.text.trim());
      if (m && (m[1] === "Table") !== tables) continue;
      // A caption is set apart from the text: "Figure 2 shows..." inside a paragraph is not one.
      if (
        !m ||
        (l.font === bodyFace &&
          Math.abs(l.size - body) < body * 0.04 &&
          /^(Figure|Fig\.|Table)\s+\d+\s+[a-z]/.test(l.text.trim()))
      )
        continue;
      // In the text's own type, a caption has "Table 1:" or "Fig. 1." with its mark; a bare "Table 2" at
      // the start of a line is a mention that happened to wrap there.
      const bodyLike =
        l.font === bodyFace && Math.abs(l.size - body) < body * 0.04;
      if (
        bodyLike &&
        !/^(Figure|Fig\.|Table)\s+\d+\s*[.:|]/.test(l.text.trim())
      )
        continue;
      // Nor is a line that carries on the sentence of the line just above it ("...as shown in" / "Fig. 6. Then").
      const above = kept[i - 1];
      if (
        above &&
        above.font === l.font &&
        above.y - l.y > 0 &&
        above.y - l.y < l.size * 1.5 &&
        Math.abs(above.x - l.x) < 3 &&
        !/[.!?:]\s*$/.test(above.text)
      )
        continue;
      const table = m[1] === "Table";
      l.caption = { label: `${table ? "Table" : "Figure"} ${m[2]}`, table };
      // The caption's own lines: those that follow it closely in the same type.
      const own = [l];
      for (let j = i + 1; j < kept.length; j++) {
        const n = kept[j];
        const prev = own[own.length - 1];
        if (
          n.font !== l.font ||
          Math.abs(n.size - l.size) > 0.3 ||
          prev.y - n.y <= 0 ||
          prev.y - n.y > l.size * 1.7 ||
          CAPTION.test(n.text.trim())
        )
          break;
        // A table's caption is short, and the table under it may be in the same type: stop at the end of
        // its sentence (a bare "Table 1" line takes the title line under it).
        if (
          table &&
          own.length > 1 &&
          (/[.]\s*$/.test(prev.text) || own.length >= 4)
        )
          break;
        own.push(n);
      }
      const capLeft = Math.min(...own.map((o) => o.x));
      const capRight = Math.max(...own.map((o) => o.right));
      // Which column: both when the caption crosses the middle of the page.
      const twoColumns = columnWidth < (right - left) * 0.6;
      // A table's title or first row, just under a short "Table 1" line, shows how wide the table is.
      const under = table
        ? kept.filter(
            (o) =>
              !own.includes(o) &&
              o.y < l.y &&
              l.y - o.y < l.size * 4.5 &&
              Math.abs(o.x - capLeft) < 40,
          )
        : [];
      const reach = Math.max(capRight, ...under.map((o) => o.right));
      const wide = !twoColumns || (capLeft < mid - 20 && reach > mid + 20);
      const x0 = wide ? left : capLeft < mid ? left : mid + 4;
      const x1 = wide ? right : capLeft < mid ? mid - 4 : right;
      const inColumn = (o: Line) => o.right > x0 + 2 && o.x < x1 - 2;
      const capTop = l.y + l.size;
      const capBottom = own[own.length - 1].y - own[own.length - 1].size * 0.3;
      let from: number;
      let to: number;
      if (table) {
        // Downwards from the caption to the next running text.
        // A table row can be as wide as a line of text, so only a paragraph ends a table: two lines of
        // running text, one under the other.
        const below = kept
          .filter((o) => !own.includes(o) && inColumn(o) && o.y < capBottom)
          .sort((a, b) => b.y - a.y);
        const stop = below.find((o, k) => {
          if (o.caption || isHeading(o)) return true;
          // The table's title can sit under a bare "Table 1" in the text's type: not within a few lines.
          if (capBottom - o.y < l.size * 4) return false;
          // The next line of the same column (a wide table has both columns' lines under it).
          const under = (a: Line) =>
            below.find(
              (b) =>
                b !== a &&
                a.y - b.y > 0 &&
                a.y - b.y < a.size * 1.6 &&
                Math.abs(a.x - b.x) < a.size * 2.5 &&
                isRunningText(b),
            );
          const next = isRunningText(o) ? under(o) : undefined;
          return !!next && !!under(next);
        });
        from = capBottom - 2;
        to = stop ? stop.y + stop.size * 1.15 : pageHeight * 0.07;
        // Nor does it run into a figure further down the page.
        for (const r of regions.values()) {
          const figTop = r ? pageHeight - r.y : 0;
          if (r && r.x < x1 && r.x + r.w > x0 && figTop < from && figTop > to)
            to = figTop + 2;
        }
      } else {
        const stop = kept
          .filter(
            (o) =>
              !own.includes(o) &&
              inColumn(o) &&
              o.y > capTop &&
              (isRunningText(o) || o.caption),
          )
          .sort((a, b) => a.y - b.y)[0];
        to = capTop + 2;
        from = stop
          ? stop.y - stop.size * 0.45
          : pageHeight * (page === 1 ? 0.97 : 0.9);
      }
      const top = Math.max(from, to);
      const bottom = Math.min(from, to);
      // Too thin to be the thing itself (a table whose rows were taken for text): the caption alone.
      if (top - bottom < (table ? 60 : 24)) {
        regions.set(l, null);
        continue;
      }
      for (const o of kept)
        if (
          !own.includes(o) &&
          inColumn(o) &&
          o.y < top &&
          o.y + o.size > bottom &&
          !o.caption
        )
          o.inFigure = true;
      regions.set(l, {
        x: x0 - 4,
        y: pageHeight - top,
        w: x1 - x0 + 8,
        h: top - bottom,
      });
    }

  const blocks: TextBlock[] = [];
  type Open = {
    kind: TextBlock["kind"];
    pieces: Piece[];
    starts: string[];
    last: Line;
    left: number;
    label?: string;
    region?: FigureRegion | null;
  };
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
      segments[segments.length - 1].text = segments[
        segments.length - 1
      ].text.replace(/\s+$/, "");
    }
    const filled = segments.filter((s) => s.text);
    if (filled.length) {
      const figure =
        open.kind === "figure"
          ? { label: open.label, region: open.region ?? null }
          : {};
      blocks.push({
        kind: open.kind,
        page,
        segments: filled,
        starts: open.starts,
        ...figure,
      });
    }
    open = null;
  };

  for (const l of kept) {
    if (l.inFigure) continue;
    if (l.caption) {
      flush();
      open = {
        kind: "figure",
        pieces: l.pieces.map((p) => ({ ...p })),
        starts: [...l.starts],
        last: l,
        left: l.x,
        label: l.caption.label,
        region: regions.get(l) ?? null,
      };
      continue;
    }
    if (open?.kind === "figure") {
      // The rest of the caption: lines in the caption's own type that follow closely.
      const gap = open.last.y - l.y;
      if (
        l.font === open.last.font &&
        Math.abs(l.size - open.last.size) <= 0.3 &&
        gap > 0 &&
        gap <= l.size * 1.7
      ) {
        const tail = open.pieces[open.pieces.length - 1];
        const soFar = open.pieces
          .slice(-3)
          .map((p) => p.text)
          .join("");
        if (tail && /\p{L}-\s*$/u.test(soFar) && /^\s*\p{Ll}/u.test(l.text))
          tail.text = tail.text.replace(/-\s*$/, "");
        else if (tail && !/\s$/.test(tail.text))
          open.pieces.push({ text: " ", marks: [] });
        open.pieces.push(...l.pieces.map((p) => ({ ...p })));
        open.starts.push(...l.starts);
        open.last = l;
        continue;
      }
      flush();
    }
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
    const ownHeading =
      heads &&
      (NUMBERED_HEADING.test(t) ||
        NAMED_HEADING.test(t) ||
        !open ||
        Math.abs(l.size - open.last.size) > 0.3);
    let fresh = !open || open.kind !== kind || ownHeading;
    if (open && !fresh) {
      const gap = open.last.y - l.y;
      const nextColumn = gap < -l.size; // the text went back up the page
      const farApart = gap > Math.max(open.last.size, l.size) * 1.75;
      const otherSize = Math.abs(l.size - open.last.size) > body * 0.12;
      const indented =
        l.x - open.left > l.size * 0.6 &&
        l.x - open.left < l.size * 4 &&
        Math.abs(open.last.x - open.left) < l.size * 0.6;
      // A column break in the middle of a sentence carries the paragraph on.
      const midSentence =
        nextColumn &&
        !/[.!?:”"']\s*$/.test(open.last.text) &&
        /^\s*\p{Ll}/u.test(l.text);
      fresh =
        (nextColumn && !midSentence) ||
        farApart ||
        otherSize ||
        (kind === "paragraph" && indented);
    }
    if (fresh) {
      flush();
      open = { kind, pieces: [], starts: [], last: l, left: l.x };
    } else if (open) {
      // Join to the line before: a word broken by a hyphen is put back together, otherwise a space.
      const tail = open.pieces[open.pieces.length - 1];
      const soFar = open.pieces
        .slice(-3)
        .map((p) => p.text)
        .join("");
      if (tail && /\p{L}-\s*$/u.test(soFar) && /^\s*\p{Ll}/u.test(l.text))
        tail.text = tail.text.replace(/-\s*$/, "");
      else if (tail && !/\s$/.test(tail.text))
        open.pieces.push({
          text: " ",
          marks: tail.marks.filter((m) => l.pieces[0]?.marks.includes(m)),
        });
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
export function condense(
  blocks: TextBlock[],
  keepHeadings: boolean,
): TextBlock[] {
  const out: TextBlock[] = [];
  for (const b of blocks) {
    const marked = b.segments.some((s) => s.marks.length);
    if (!marked) {
      if (b.kind === "heading" && keepHeadings) out.push(b);
      continue;
    }
    if (b.kind !== "paragraph") {
      out.push(b);
      continue;
    }
    const segments: TextSegment[] = [];
    b.segments.forEach((s, i) => {
      if (s.marks.length) segments.push(s);
      else if (s.text.trim() && segments[segments.length - 1]?.text !== " … ")
        segments.push({
          text: i === 0 ? "… " : i === b.segments.length - 1 ? " …" : " … ",
          marks: [],
        });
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
export function condenseWithContext(
  blocks: TextBlock[],
  keepHeadings: boolean,
  context: ReadonlyMap<number, Context>,
): CondensedBlock[] {
  const marked = (b: TextBlock) => b.segments.some((s) => s.marks.length);
  const opened = new Set<number>();
  const whole = new Set<number>();
  for (const [i, c] of context) {
    if (!blocks[i] || !marked(blocks[i]) || (c.before <= 0 && c.after <= 0))
      continue;
    whole.add(i);
    for (let k = 1; k <= c.before && i - k >= 0; k++) opened.add(i - k);
    for (let k = 1; k <= c.after && i + k < blocks.length; k++)
      opened.add(i + k);
  }
  const out: CondensedBlock[] = [];
  blocks.forEach((b, i) => {
    const has = marked(b);
    // A neighbour that is itself a passage is shown whole too: that is its context.
    if (has && (whole.has(i) || opened.has(i)))
      out.push({ ...b, source: i, role: "passage", whole: true });
    else if (has)
      out.push({
        ...condense([b], keepHeadings)[0],
        source: i,
        role: "passage",
      });
    else if (opened.has(i))
      out.push({
        ...b,
        source: i,
        role: b.kind === "heading" ? "heading" : "context",
      });
    else if (b.kind === "heading" && keepHeadings)
      out.push({ ...b, source: i, role: "heading" });
  });
  return out;
}
