// A PDF page's text as paragraphs and headings, for the Learn view's text mode: the paper read as plain
// text in the page instead of as a picture of the PDF, with the same passages marked.
//
// The text comes from pdf.js as positioned runs (learnAnchors.ts PdfTextItem). Runs are joined into
// lines, lines into blocks, and a block is called a heading when it is short and set larger or in
// another face than the page's body text, or numbered like a section ("3.1 Participants"). Running
// heads and page numbers are left out. Bold, italic and monospaced runs keep their style (from the
// font's name, fontStyle below), and a heading has a level: the title, a section, a subsection or one
// below that. It is a reading aid, not a faithful conversion: tables come out as loose lines, and
// figures not at all.
import type { PdfTextItem, TextRange } from "./learnAnchors";
import type { PageGraphic } from "./pageGraphics";

/** A passage to mark, already found on the page (learnAnchors.ts findRange). */
export interface MarkedRange {
  id: string;
  colour: string;
  range: TextRange;
}

/** The style of a run of text: set only when it is not the page's body face in roman. */
export interface TextStyle {
  bold?: boolean;
  italic?: boolean;
  mono?: boolean;
}

/**
 * A stretch of a block's text with one set of marks (the ids of the passages it is part of) and one
 * style. The style fields are left out, not false, for plain text.
 */
export interface TextSegment extends TextStyle {
  text: string;
  marks: string[];
}

/**
 * The style of a font from its PostScript name ("QWOSDJ+NimbusRomNo9L-Medi", "CMTI10",
 * "TimesNewRomanPS-BoldItalicMT", "LinLibertineTB") and the flags pdf.js sets for a font it had to
 * replace. Symbol and maths fonts are left plain: their glyphs are not words set in another face.
 */
export function fontStyle(
  rawName: string | undefined,
  flags: { bold?: boolean; italic?: boolean; black?: boolean } = {},
): TextStyle {
  const name = (rawName ?? "").replace(/^[A-Z]{6}\+/, "");
  const out: TextStyle = {};
  if (/^(CMSY|CMEX|MSAM|MSBM|Symbol|ZapfDingbats|Wingdings|rsfs|stmary|esint)/i.test(name))
    return out;
  // Computer Modern and Latin Modern name their faces in the stem: CMBX bold, CMTI and CMSL italic
  // and slanted, CMTT typewriter, CMMI maths italic (letters in a formula, set in italic).
  const cm = /^(?:CM|LM|SF|EC|TC)([A-Z]+)\d*$/i.exec(name.replace(/[-_].*$/, ""));
  const stem = cm ? cm[1].toUpperCase() : "";
  // The style part of the name: what follows the family ("-BoldItalicMT", ",Bold"), or the whole name.
  const tail = /[-,_]/.test(name) ? name.replace(/^[^-,_]*[-,_]/, "") : name;
  if (
    flags.bold ||
    flags.black ||
    /^B/.test(stem) ||
    /bold|black|heavy|semibold|demi|\bsb\b|^Medi(?!um)|^Bd/i.test(tail) ||
    /^LinLibertineT[BZ]|^LinBiolinumT[BZ]|^MinionPro-(Bold|Semibold)/i.test(name) ||
    /\.(B|BI)$/.test(name)
  )
    out.bold = true;
  if (
    flags.italic ||
    /^(TI|SL|MI|BXI|BXSL|SLTT|ITT)/.test(stem) ||
    /italic|oblique|slanted|ital|^It$|^It\b|(?:Bold|Bd|Medi|Regu|Semibold|Light)It/i.test(tail) ||
    /^LinLibertineT\w*I$|^LinBiolinumT\w*I$/i.test(name) ||
    /\.(I|BI)$/.test(name)
  )
    out.italic = true;
  if (
    /^(TT|SLTT|ITT)/.test(stem) ||
    /mono|courier|consol|menlo|inconsolata|^NimbusMon|typewriter|\bcode\b/i.test(name)
  )
    out.mono = true;
  return out;
}

const sameStyle = (a: TextStyle, b: TextStyle): boolean =>
  !!a.bold === !!b.bold && !!a.italic === !!b.italic && !!a.mono === !!b.mono;

/** The style the two share, for the space that joins them. */
const sharedStyle = (a: TextStyle | undefined, b: TextStyle | undefined): TextStyle => {
  const out: TextStyle = {};
  if (a?.bold && b?.bold) out.bold = true;
  if (a?.italic && b?.italic) out.italic = true;
  if (a?.mono && b?.mono) out.mono = true;
  return out;
};

const styleOf = (s: TextStyle): TextStyle => {
  const out: TextStyle = {};
  if (s.bold) out.bold = true;
  if (s.italic) out.italic = true;
  if (s.mono) out.mono = true;
  return out;
};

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
  /** For a heading: 1 the title, 2 a section, 3 a subsection, 4 anything below that. */
  level?: number;
  /** For a figure: "Figure 2" or "Table 1", and where its picture is on the page (none: caption only). */
  label?: string;
  region?: FigureRegion | null;
  page: number;
  segments: TextSegment[];
  /** Ids of the passages that start in this block, in the order they start. */
  starts: string[];
}

interface Piece extends TextStyle {
  text: string;
  marks: string[];
  /** The item's font: a style in the page's body face is not kept (a body set in a "Medium" face). */
  font?: string;
}

interface Line {
  /** Right end of the line. */
  right: number;
  /** Part of a figure or table: left out of the text. */
  inFigure?: boolean;
  /** The first line of a caption, and what it captions. */
  caption?: { label: string; table: boolean };
  /** It has a wide gap in it, as between the cells of a table's row and never between words. */
  gapped?: boolean;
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
  const style = styleOf(item);
  for (let i = 0; i + 1 < at.length; i++) {
    const text = item.str.slice(at[i], at[i + 1]);
    if (text)
      out.push({
        text,
        marks: inside
          .filter((r) => r.from <= at[i] && r.to >= at[i + 1])
          .map((r) => r.id),
        ...style,
        font: item.fontName ?? "",
      });
  }
  return out;
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

/** "Figure 2", "Fig. 2", "Table A1" and "Figure S3", and as some files have them, "Figure2". */
const LABEL = String.raw`(Figure|FIGURE|Fig\.|FIG\.|Table|TABLE)\s*((?:[A-Z]\.?)?\d{1,3}(?:\.\d{1,2})?)`;
const CAPTION = new RegExp(`^${LABEL}\\s*[.:|]?(\\s|$)`);
/** With its mark ("Table 1:"), which a mention at the start of a line seldom has. */
const MARKED_CAPTION = new RegExp(`^${LABEL}\\s*[.:|]`);
/** "Figure 2 shows": a sentence about a figure, and not "Fig. 2 (a) Scores" or "Fig. 1 overview of the study". */
const MENTION = new RegExp(
  `^${LABEL}[a-h]?\\s+(?:and|or|to|in|on|of|for|we|is|are|was|were|has|have|can|also|below|above|shows?|showed|presents?|provides?|illustrates?|depicts?|summari[sz]es?|lists?|gives?|reports?|displays?|describes?|compares?|contains?|details?|outlines?|demonstrates?|indicates?|plots?|visuali[sz]es?|reveals?|suggests?|highlights?|includes?|offers?|represents?)\\b`,
);

/** Shapes drawn close together (the bars of a chart, the boxes of a diagram) as the box around them all. */
function clusters(shapes: PageGraphic[]): PageGraphic[] {
  const NEAR = 16;
  const out: PageGraphic[] = [];
  for (const g of shapes.slice(0, 1500)) {
    let box = { x: g.x, y: g.y, w: g.w, h: g.h };
    for (let i = out.length - 1; i >= 0; i--) {
      const o = out[i];
      if (
        o.x > box.x + box.w + NEAR ||
        box.x > o.x + o.w + NEAR ||
        o.y > box.y + box.h + NEAR ||
        box.y > o.y + o.h + NEAR
      )
        continue;
      const x = Math.min(o.x, box.x);
      const y = Math.min(o.y, box.y);
      box = {
        x,
        y,
        w: Math.max(o.x + o.w, box.x + box.w) - x,
        h: Math.max(o.y + o.h, box.y + box.h) - y,
      };
      out.splice(i, 1);
      i = out.length;
    }
    out.push(box);
  }
  return out
    .filter((b) => b.w >= 40 && b.h >= 40)
    .map((b) => ({ x: b.x - 6, y: b.y - 6, w: b.w + 12, h: b.h + 12 }));
}

/** Horizontal lines drawn piece by piece (a table's rule, one piece a cell) put together. */
function joinRules(pieces: PageGraphic[]): PageGraphic[] {
  const out: PageGraphic[] = [];
  for (const g of [...pieces].sort((a, b) => b.y - a.y || a.x - b.x)) {
    const last = out.find(
      (o) =>
        Math.abs(o.y - g.y) < 1.2 && g.x < o.x + o.w + 4 && g.x + g.w > o.x - 4,
    );
    if (last) {
      const end = Math.max(last.x + last.w, g.x + g.w);
      last.x = Math.min(last.x, g.x);
      last.w = end - last.x;
    } else out.push({ ...g });
  }
  return out.filter((r) => r.w >= 40);
}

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
  graphics: PageGraphic[] = [],
): TextBlock[] {
  return pageBlocksAndFigures(items, page, pageHeight, ranges, graphics);
}

function pageBlocksAndFigures(
  items: PdfTextItem[],
  page: number,
  pageHeight: number,
  ranges: MarkedRange[],
  graphics: PageGraphic[],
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
    // (Type too small to read is a marker the publisher left in the file, not text.)
    if (!sideways && it.str && size >= 4) {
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
      if (it.str.trim()) {
        if (cur.text.trim() && e - cur.right > size * 1.4) cur.gapped = true;
        cur.right = Math.max(cur.right, e + it.width);
      }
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
  const bodyFace = [...faces].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
  // The usual distance from one line of the text to the next.
  const steps: number[] = [];
  for (let i = 1; i < lines.length; i++) {
    const step = lines[i - 1].y - lines[i].y;
    if (lines[i].font === bodyFace && step > body * 0.8 && step < body * 2)
      steps.push(step);
  }
  const leading = median(steps) || body * 1.2;
  // A running head in the text's own size: one or two short lines at the very top, set well apart
  // from what follows (a journal's name and the page number, or the article's details on page 1).
  const head = new Set<Line>();
  {
    const top = lines
      .filter((l) => l.y > pageHeight * 0.9 && l.size <= body * 1.05)
      .sort((a, b) => b.y - a.y);
    const lowest = top[top.length - 1];
    const under = lowest
      ? Math.max(-1, ...lines.filter((l) => l.y < lowest.y - 2).map((l) => l.y))
      : -1;
    const rows = new Set(top.map((l) => Math.round(l.y / 3)));
    if (
      lowest &&
      under > 0 &&
      lowest.y - under > leading * 1.9 &&
      rows.size <= 2 &&
      top.reduce((n, l) => n + l.text.trim().length, 0) < 120 &&
      !top.some((l) => {
        const t = l.text.trim();
        // ("76 European Journal of Education" is a page number and a running head, not section 76.)
        return (
          (NUMBERED_HEADING.test(t) && !/^\d{2,4}\s/.test(t)) ||
          NAMED_HEADING.test(t)
        );
      })
    )
      for (const l of top) head.add(l);
  }
  const kept = lines.filter(
    (l) => !inTopMargin(l) && !head.has(l) && l.y > pageHeight * 0.06,
  );
  if (!kept.length) return [];
  const largest = Math.max(...kept.map((l) => l.size));
  // Lines that stand apart from the line above them (or start a column).
  const apart = new Set<Line>();
  kept.forEach((l, i) => {
    const gap = i ? kept[i - 1].y - l.y : Infinity;
    if (gap <= 0 || gap > leading * 1.2) apart.add(l);
  });

  const isHeading = (l: Line): boolean => {
    const t = l.text.trim();
    if (!t || t.length > 90 || /[.,;:]$/.test(t)) return false;
    const named = NUMBERED_HEADING.test(t) || NAMED_HEADING.test(t);
    // A title is much larger than the text; a section heading is a little larger or in another face,
    // and numbered or one of the usual names. (Authors' names are larger too, and are not headings.)
    if (l.size >= body * 1.5) return true;
    // The article's title on its first page: the largest type there.
    if (page === 1 && l.size >= body * 1.25 && l.size === largest) return true;
    // A heading set in the text's size but in another face (bold, italic) or in capitals, on a line
    // of its own, apart from the line above and with the text under it.
    const i = kept.indexOf(l);
    const next = kept[i + 1];
    const alone =
      apart.has(l) &&
      !!next &&
      next.font === bodyFace &&
      l.y - next.y > 0 &&
      l.y - next.y < leading * 2.2 &&
      !/^\s*\p{Ll}/u.test(next.text) &&
      l.right - l.x < columnWidth * 0.9 &&
      /[A-Za-z]{4}/.test(t) &&
      !/^(Figure|Fig\.|Table)\b/i.test(t);
    if (
      alone &&
      t.length < 70 &&
      l.size >= body * 0.97 &&
      /^[\p{Lu}‘“"']/u.test(t) &&
      !/[.]\s+\S/.test(t)
    ) {
      if (l.font !== bodyFace && !/[?!]\s+\p{Lu}.*[?!]\s+\p{Lu}/u.test(t))
        return true;
      if (/^[\p{Lu}\s&-]{4,40}$/u.test(t)) return true;
    }
    // "3.1.1 Participants. We recruited..." is a paragraph that opens with a run-in heading. (Set
    // larger than the text, "5 Research Directions: Interventions" is a heading with a colon.)
    if (
      l.size <= body * 1.05 &&
      /[.:]\s+\S/.test(t.replace(/^[\dA-Z.]+\s+/, ""))
    )
      return false;
    return (
      named &&
      (l.size > body * 1.05 || (l.font !== bodyFace && l.size >= body * 0.97))
    );
  };

  // A heading's level, from its first line: the title on page 1, a numbered heading by its depth
  // ("2" a section, "2.1" a subsection, "2.1.1" one below), a named one or one set larger than the text
  // a section. A heading in the text's own size with no number is 0: under whatever heading came
  // before it (nestHeadings), as "Interface design" is a heading inside "5.1 A Routing Framework".
  const headingLevel = (l: Line): number => {
    const t = l.text.trim();
    if (page === 1 && l.size >= body * 1.25 && l.size === largest) return 1;
    const num = /^(\d{1,2}(?:\.\d{1,2}){0,3}|[A-Z](?:\.\d{1,2}){1,3})\.?\s+\S/.exec(t);
    if (num) return Math.min(4, num[1].split(".").length + 1);
    if (l.size >= body * 1.6) return 1;
    if (NAMED_HEADING.test(t) || l.size >= body * 1.1 || /^[\p{Lu}\s&-]{4,40}$/u.test(t))
      return 2;
    return 0;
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
      !(l.gapped && graphics.length) &&
      !CAPTION.test(l.text.trim())) ||
    isHeading(l);
  const regions = new Map<Line, FigureRegion | null>();
  const captionOf = (l: Line) => CAPTION.exec(l.text.trim());
  const isTable = (m: RegExpExecArray) => /^table$/i.test(m[1]);
  // The long horizontal lines drawn on the page (a table's rules), those drawn cell by cell put together,
  // and the boxes and pictures: a frame around a prompt, a chart's axes, a screenshot.
  const rules = joinRules(graphics.filter((g) => g.h <= 2.5 && !g.image));
  const frames = graphics.filter((g) => g.w >= 40 && g.h >= 18);
  // A frame can be drawn as four lines: two upright ones of a height, joined at the top.
  const uprights = graphics.filter((g) => g.w <= 2.5 && g.h >= 18).slice(0, 200);
  for (const a of uprights)
    for (const b of uprights)
      if (
        b.x - a.x >= 40 &&
        Math.abs(a.y - b.y) < 2 &&
        Math.abs(a.h - b.h) < 2 &&
        rules.some((r) => Math.abs(r.y - a.y - a.h) < 3 && Math.abs(r.x - a.x) < 3 && Math.abs(r.x + r.w - b.x) < 4)
      )
        frames.push({ x: a.x, y: a.y, w: b.x - a.x, h: a.h });
  frames.push(...clusters(graphics.filter((g) => g.h > 2.5)));
  const middle = (l: Line) => l.y + l.size * 0.35;
  const within = (l: Line, g: PageGraphic) =>
    l.x > g.x - 3 && l.right < g.x + g.w + 3 && middle(l) > g.y && middle(l) < g.y + g.h;
  const framed = new Set(kept.filter((l) => frames.some((g) => within(l, g))));
  /** The line starts a caption: it says so, and it is set apart from any sentence around it. */
  const isCaption = (l: Line, above: Line | undefined): boolean => {
    const t = l.text.trim();
    // "Figure 2 shows..." is a sentence, in whatever type it is set.
    if (!captionOf(l) || MENTION.test(t)) return false;
    const bodyLike =
      l.font === bodyFace && Math.abs(l.size - body) < body * 0.04;
    // In the text's own type, a caption has "Table 1:" or "Fig. 1." with its mark; a bare "Table 2" at
    // the start of a line is a mention that happened to wrap there.
    if (bodyLike && !MARKED_CAPTION.test(t)) return false;
    // Nor is a line that carries on the sentence of the line just above it ("...as shown in" / "Fig. 6. Then").
    // (A short label in other type, or one inside a drawing, is the figure's and not a sentence.)
    return !(
      above &&
      (above.font === l.font || above.right - above.x > columnWidth * 0.6) &&
      framed.has(above) === framed.has(l) &&
      Math.abs(above.size - l.size) < 0.6 &&
      above.y - l.y > 0 &&
      above.y - l.y < l.size * 1.5 &&
      Math.abs(above.x - l.x) < 3 &&
      !/[.!?:]\s*$/.test(above.text) &&
      !rules.some((r) => r.y < above.y && r.y > l.y && r.x < l.right && r.x + r.w > l.x)
    );
  };
  const captions = new Set(kept.filter((l, i) => isCaption(l, kept[i - 1])));
  // A picture taken from another PDF can carry that page's own text, hidden, with a caption of its own in
  // it: of two captions of one figure, the one in the open is the paper's.
  const labelOf = (l: Line) => captionOf(l)!.slice(1, 3).join(" ").toLowerCase();
  for (const l of [...captions])
    if (framed.has(l) && [...captions].some((o) => o !== l && !framed.has(o) && labelOf(o) === labelOf(l)))
      captions.delete(l);
  // "(a) Scores by group": a caption inside a figure, next to one of its parts, and the few lines that carry
  // it on. (Away from anything drawn it is an entry of a list.)
  const partCaptions = new Map<Line, number>();
  const pictures = frames.filter((g) => g.h > 2.5);
  kept.forEach((l, i) => {
    const prev = kept[i - 1];
    const nth = prev && partCaptions.get(prev);
    if (
      /^\([a-h]\)\s/.test(l.text.trim()) &&
      pictures.some(
        (g) =>
          g.x < l.right &&
          g.x + g.w > l.x &&
          g.y < l.y + l.size * 4 &&
          g.y + g.h > l.y - l.size * 3,
      )
    )
      partCaptions.set(l, 1);
    else if (nth && nth < 4 && prev.font === l.font && prev.y - l.y > 0 && prev.y - l.y < l.size * 1.5)
      partCaptions.set(l, nth + 1);
  });
  // The tables with rules first, as those say where they end; then the figures; then the other tables,
  // which stop at whatever has been found.
  for (const pass of ["ruled", "figures", "others"] as const)
    for (let i = 0; i < kept.length; i++) {
      const l = kept[i];
      if (!captions.has(l)) continue;
      const m = captionOf(l)!;
      const table = isTable(m);
      if (pass === "figures" ? table : !table || regions.has(l)) continue;
      l.caption = { label: `${table ? "Table" : "Figure"} ${m[2]}`, table };
      const ruleBetween = (a: Line, b: Line) =>
        rules.some((r) => r.y < a.y && r.y > b.y && r.x < a.right && r.x + r.w > a.x);
      // A table's rule shows where its caption ends, however many sentences that has.
      const ruled =
        table &&
        rules.some((r) => r.y < l.y && l.y - r.y < l.size * 14 && r.x < l.right && r.x + r.w > l.x);
      // The caption's own lines: those that follow it closely in the same type.
      const own = [l];
      for (let j = i + 1; j < kept.length; j++) {
        const n = kept[j];
        const prev = own[own.length - 1];
        if (
          (n.font !== l.font && !(ruled && n.font === prev.font)) ||
          Math.abs(n.size - l.size) > 0.3 ||
          prev.y - n.y <= 0 ||
          prev.y - n.y > l.size * 1.7 ||
          captions.has(n) ||
          ruleBetween(prev, n)
        )
          break;
        // A table's caption is short, and the table under it may be in the same type: stop at the end of
        // its sentence (a bare "Table 1" line takes the title line under it).
        if (
          table &&
          !ruled &&
          own.length > 1 &&
          (/[.]\s*$/.test(prev.text) || own.length >= 4)
        )
          break;
        own.push(n);
      }
      const capLeft = Math.min(...own.map((o) => o.x));
      const capRight = Math.max(...own.map((o) => o.right));
      const capTop = l.y + l.size;
      const capBottom = own[own.length - 1].y - own[own.length - 1].size * 0.3;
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
      // A short caption centred under something wide: what is drawn next to it crosses the middle too.
      const centre = (capLeft + capRight) / 2;
      const spans = [...rules, ...frames].some(
        (g) =>
          g.x < mid - 30 &&
          g.x + g.w > mid + 30 &&
          g.x < centre &&
          g.x + g.w > centre &&
          (Math.abs(g.y - capTop) < 40 || Math.abs(g.y + g.h - capBottom) < 40),
      );
      const wide =
        !twoColumns || spans || (capLeft < mid - 20 && reach > mid + 20);
      let x0 = wide ? left : capLeft < mid ? left : mid + 4;
      let x1 = wide ? right : capLeft < mid ? mid - 4 : right;
      // Two figures side by side, each with its own caption on the same line: half the width each.
      for (const o of captions) {
        if (o === l || Math.abs(o.y - l.y) > l.size * 1.5) continue;
        if (o.x > capRight && o.x < x1) x1 = (capRight + o.x) / 2;
        if (o.right < capLeft && o.right > x0) x0 = (capLeft + o.right) / 2;
      }
      // A figure set into the text, with lines running beside it: only as wide as it is.
      if (!table) {
        const g = frames.find(
          (f) =>
            f.y > capTop - 10 &&
            f.y < capTop + 30 &&
            f.x < centre &&
            f.x + f.w > centre,
        );
        const asides = g
          ? bodyLines.filter(
              (o) =>
                !o.gapped &&
                middle(o) > g.y &&
                middle(o) < g.y + g.h &&
                o.x < x1 - 10 &&
                o.right > x0 + 10 &&
                (o.right < g.x + 4 || o.x > g.x + g.w - 4),
            )
          : [];
        if (g && asides.length >= 4) {
          x0 = Math.max(x0, Math.min(capLeft, g.x) - 4);
          x1 = Math.min(x1, Math.max(capRight, g.x + g.w) + 4);
        }
      }
      const inColumn = (o: Line) => o.right > x0 + 2 && o.x < x1 - 2;
      const drawnInColumn = (g: PageGraphic) =>
        g.x + g.w > x0 + 2 && g.x < x1 - 2 && g.w < (x1 - x0) * 1.25 + 20;
      const others = kept.filter((o) => !own.includes(o) && inColumn(o));
      const column = { x0, x1 };

      /** By its rules: from the one next to the caption to the last of the same width before the text goes on. */
      const byRules = (dir: 1 | -1): { near: number; far: number; x0: number; x1: number } | null => {
        const edge = dir < 0 ? capBottom : capTop;
        const away = (y: number) => (y - edge) * dir;
        const ahead = rules
          .filter((r) => away(r.y) > -3 && r.w > Math.min(80, columnWidth * 0.4) && r.x < capRight && r.x + r.w > capLeft)
          .sort((a, b) => away(a.y) - away(b.y));
        const first = ahead[0];
        if (!first || away(first.y) > l.size * 4) return null;
        const last = lastRule(first, ahead, dir);
        return last && { near: edge, far: last.y + dir * 2, x0: first.x, x1: first.x + first.w };
      };
      /** The caption in the margin, level with the top of its table. */
      const beside = (): { near: number; far: number; x0: number; x1: number } | null => {
        const ahead = rules
          .filter((r) => r.y < capTop + 14 && r.w > columnWidth * 0.4 && (r.x > capRight - 4 || r.x + r.w < capLeft + 4))
          .sort((a, b) => b.y - a.y);
        const first = ahead[0];
        if (!first || Math.abs(first.y - capTop) > 14) return null;
        const last = lastRule(first, ahead, -1);
        return last && { near: first.y + 2, far: last.y - 2, x0: first.x, x1: first.x + first.w };
      };
      /** The last rule of the table whose first is `first`, going down (-1) or up the page. */
      const lastRule = (first: PageGraphic, ahead: PageGraphic[], dir: 1 | -1): PageGraphic | null => {
        const edge = first.y - dir * 3;
        const away = (y: number) => (y - edge) * dir;
        const wall = Math.min(
          Infinity,
          ...[...captions]
            .filter((o) => o !== l && o.right > first.x && o.x < first.x + first.w && away(o.y) > 0)
            .map((o) => away(o.y)),
          ...[...regions.values()]
            .filter((r) => !!r && r.x < first.x + first.w && r.x + r.w > first.x)
            .map((r) => away(dir < 0 ? pageHeight - r!.y : pageHeight - r!.y - r!.h))
            .filter((a) => a > 0),
        );
        let last = first;
        for (const r of ahead.slice(1)) {
          if (away(r.y) > wall) break;
          if (Math.abs(r.x - first.x) > 8 || Math.abs(r.x + r.w - first.x - first.w) > 8) continue;
          // Two rules of one width with no caption between them are one table's, unless the paper's own text
          // comes between: then the second is another table's or a figure's, or the line at a running head.
          // A table's cells can hold sentences too, so away from the page's margins only lines that run
          // from one end of the rules to the other are taken for that text.
          const margin = r.y > pageHeight * 0.88 || r.y < pageHeight * 0.12;
          const between = kept.filter(
            (o) =>
              away(o.y) > away(last.y) &&
              away(o.y) < away(r.y) &&
              bodyLines.includes(o) &&
              !o.gapped &&
              Math.min(Math.abs(o.x - left), Math.abs(o.x - mid - 10)) < 14 &&
              o.right - o.x > columnWidth * 0.85 &&
              (margin ||
                (Math.abs(o.x - first.x) < 14 &&
                  Math.abs(o.right - first.x - first.w) < first.w * 0.1)),
          );
          if (between.length >= 4) break;
          last = r;
        }
        return Math.abs(last.y - first.y) < 14 ? null : last;
      };

      /** By what is there: from the caption to the nearest running text or heading, cut to what is drawn. */
      const byGap = (dir: 1 | -1, skip = 0): { near: number; far: number; x0: number; x1: number } | null => {
        const edge = dir < 0 ? capBottom : capTop;
        const away = (y: number) => (y - edge) * dir;
        const ahead = others
          .filter((o) => away(middle(o)) > 0)
          .sort((a, b) => away(a.y) - away(b.y));
        const stops = ahead.filter((o) => {
          if (captions.has(o)) return true;
          if (framed.has(o)) return false;
          if (!table) return isRunningText(o) && !(graphics.length && partCaptions.has(o));
          if (isHeading(o)) return true;
          // A table row can be as wide as a line of text, so only a paragraph ends a table: lines of
          // running text, one under the other. (And its title can sit under a bare "Table 1" in the text's
          // type: not within a few lines.)
          if (away(o.y) < l.size * 4) return false;
          const next = (a: Line) =>
            ahead.find(
              (b) =>
                b !== a &&
                (b.y - a.y) * dir > 0 &&
                (b.y - a.y) * dir < a.size * 1.6 &&
                Math.abs(a.x - b.x) < a.size * 2.5 &&
                isRunningText(b),
            );
          const n = isRunningText(o) ? next(o) : undefined;
          return !!n && !!next(n);
        });
        const wallAt = stops.findIndex((o) => captions.has(o));
        const stop = stops[wallAt < 0 ? skip : Math.min(skip, wallAt)];
        let far = stop
          ? dir < 0
            ? stop.y + stop.size * 1.15
            : stop.y - stop.size * 0.45
          : dir < 0
            ? pageHeight * 0.07
            : pageHeight * (page === 1 ? 0.97 : 0.9);
        // Nor does it run into another figure further along.
        for (const r of regions.values()) {
          if (!r || r.x >= x1 || r.x + r.w <= x0) continue;
          const near = dir < 0 ? pageHeight - r.y : pageHeight - r.y - r.h;
          if (away(near) > 0 && away(near) < away(far)) far = near - dir * 2;
        }
        const top = Math.max(edge, far);
        const bottom = Math.min(edge, far);
        // (Pictures can reach into the top margin, where the running head and its rule are left out.)
        const roof = stop || dir < 0 ? top : pageHeight * 0.97;
        const drawn = graphics.filter(
          (g) =>
            drawnInColumn(g) &&
            g.y + g.h / 2 > bottom &&
            g.y + g.h / 2 < roof &&
            !(g.h < 3 && g.y > pageHeight * 0.9) &&
            !(g.h < 3 && g.w < 12),
        );
        if (!graphics.length) return { near: edge, far, ...column };
        const words = others.filter((o) => middle(o) > bottom && middle(o) < top);
        const seen = [
          ...drawn.map((g) => [g.x, Math.max(g.y, bottom), g.x + g.w, Math.min(g.y + g.h, roof)]),
          ...words.map((o) => [o.x, o.y - o.size * 0.3, o.right, o.y + o.size]),
        ];
        // A figure is drawn; words alone are one only where nothing else could be (a table, a transcript).
        const shapes = drawn.filter((g) => g.h > 8).length;
        if (table ? !shapes &&
              rules.filter((r) => drawnInColumn(r) && r.y > bottom && r.y < roof).length < 2 && words.filter((o) => o.gapped).length < 2 : !shapes && (words.length < 3 || skip > 0 || dir < 0))
          return null;
        const end =
          dir < 0
            ? Math.max(far, Math.min(...seen.map((b) => b[1])) - 4)
            : Math.min(...seen.map((b) => b[3])) > edge
              ? Math.max(...seen.map((b) => b[3])) + 4
              : far;
        return {
          near: edge,
          far: end,
          x0: Math.min(...seen.map((b) => b[0])),
          x1: Math.max(...seen.map((b) => b[2])),
        };
      };

      const size = (r: ReturnType<typeof byGap>, least: number) =>
        r && Math.abs(r.near - r.far) >= least ? r : null;
      // A figure sits above its caption and a table below it, unless there is nothing there.
      let found: ReturnType<typeof byGap>;
      if (pass === "ruled") {
        const [below, above] = [byRules(-1), byRules(1)];
        const gap = (dir: 1 | -1) => {
          const edge = dir < 0 ? capBottom : capTop;
          return Math.min(
            ...rules
              .filter((r) => r.x < capRight && r.x + r.w > capLeft && (r.y - edge) * dir > -3)
              .map((r) => Math.abs(r.y - edge)),
          );
        };
        found = below && above ? (gap(1) + 3 < gap(-1) ? above : below) : (below ?? above ?? beside());
        if (!found) continue; // the last pass looks again, by the gaps
      } else if (table) {
        found = size(byGap(-1), graphics.length ? 30 : 60) ?? (graphics.length ? size(byGap(1), 30) : null);
      } else {
        found = size(byGap(1), 24);
        // A line of words next to the caption can be part of the figure (the title of a chart): look past it.
        if (graphics.length)
          found ??= size(byGap(-1), 24) ?? size(byGap(1, 1), 24) ?? size(byGap(1, 2), 24) ?? size(byGap(1, 4), 24);
      }
      if (!found) {
        regions.set(l, null);
        continue;
      }
      const top = Math.max(found.near, found.far);
      const bottom = Math.min(found.near, found.far);
      const rx0 = Math.min(found.x0, table ? found.x0 : Math.max(x0, Math.min(capLeft, found.x0)));
      const rx1 = found.x1;
      for (const o of kept)
        if (
          !own.includes(o) &&
          !captions.has(o) &&
          o.right > rx0 + 2 &&
          o.x < rx1 - 2 &&
          middle(o) < top &&
          middle(o) > bottom
        )
          o.inFigure = true;
      regions.set(l, {
        x: rx0 - 4,
        y: pageHeight - top,
        w: rx1 - rx0 + 8,
        h: top - bottom,
      });
    }

  const blocks: TextBlock[] = [];
  type Open = {
    kind: TextBlock["kind"];
    pieces: Piece[];
    starts: string[];
    first: Line;
    last: Line;
    left: number;
    count: number;
    /** A list entry or reference: its first line starts further left than the rest. */
    hanging?: boolean;
    label?: string;
    region?: FigureRegion | null;
  };
  // (The cast keeps TypeScript from narrowing this to null, since it is set inside flush().)
  let open = null as Open | null;
  // Where the first lines of hanging entries start, once one has been seen under the current heading.
  let hangingAt = null as number | null;
  const flush = () => {
    if (!open) return;
    const segments: TextSegment[] = [];
    for (const p of open.pieces) {
      // The page's body face is roman whatever its name says; a space takes the style around it.
      const style: TextStyle =
        p.font === bodyFace ? {} : styleOf(p);
      const prev = segments[segments.length - 1];
      if (
        prev &&
        sameMarks(prev.marks, p.marks) &&
        (sameStyle(prev, style) || (!p.text.trim() && p.font === undefined))
      )
        prev.text += p.text;
      else segments.push({ text: p.text, marks: p.marks, ...style });
    }
    // (Some files leave out the space after a full stop, and carry control characters for ligatures.)
    for (const s of segments)
      s.text = s.text
        .replace(/[\u0000-\u0008\u000b-\u001f]/g, "")
        .replace(/\s+/g, " ")
        .replace(/([\p{Ll})])\.(\p{Lu}\p{Ll})/gu, "$1. $2");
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
      const level =
        open.kind === "heading" ? { level: headingLevel(open.first) } : {};
      blocks.push({
        kind: open.kind,
        page,
        segments: filled,
        starts: open.starts,
        ...level,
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
        first: l,
        last: l,
        left: l.x,
        count: 1,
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
          open.pieces.push({ text: " ", marks: [], ...sharedStyle(tail, l.pieces[0]) });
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
      let breaks = kind === "paragraph" && indented;
      if (kind === "paragraph" && !nextColumn && !farApart) {
        const i = kept.indexOf(l);
        const next = kept.slice(i + 1).find((o) => !o.inFigure && !o.caption);
        const staysIn =
          !!next &&
          Math.abs(next.x - l.x) < l.size * 0.6 &&
          l.y - next.y > 0 &&
          l.y - next.y < l.size * 1.75;
        const ended = /[.!?:”"’')]\s*$/.test(open.last.text);
        const fullLine = open.last.right - open.last.x > columnWidth * 0.8;
        // The lines after the first are the indented ones: an entry in a list of notes or references.
        // (A quotation set in from the margin follows a line that ends its sentence.)
        const stopped = /[.!?:]\s*$/.test(open.last.text);
        if (
          indented &&
          ((staysIn &&
            !stopped &&
            // (Its first line was full, and the rest reach as far: a quotation is set in on both sides.)
            fullLine &&
            gap < leading * 1.12 &&
            Math.max(l.right, next?.right ?? 0) >
              open.last.right - l.size * 0.8) ||
            (open.count === 1 && (hangingAt !== null || (fullLine && !ended))))
        ) {
          open.hanging = true;
          hangingAt = open.left;
          breaks = false;
        } else if (open.hanging && l.x < open.last.x - l.size * 0.6)
          breaks = true;
        // Among such entries, one that fits on a single line is still its own entry.
        else if (
          hangingAt !== null &&
          open.count === 1 &&
          ended &&
          Math.abs(l.x - hangingAt) < l.size * 0.6 &&
          Math.abs(open.last.x - hangingAt) < l.size * 0.6
        )
          breaks = true;
      }
      fresh = (nextColumn && !midSentence) || farApart || otherSize || breaks;
    }
    if (kind === "heading") hangingAt = null;
    if (fresh) {
      flush();
      open = { kind, pieces: [], starts: [], first: l, last: l, left: l.x, count: 0 };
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
          ...sharedStyle(tail, l.pieces[0]),
        });
      if (l.x < open.left) open.left = l.x;
    }
    open!.pieces.push(...l.pieces.map((p) => ({ ...p })));
    open!.starts.push(...l.starts);
    open!.last = l;
    open!.count++;
  }
  flush();
  return blocks;
}

/**
 * A caption with nothing found for it, where the same figure is found elsewhere in the paper, is a
 * sentence about the figure that opens a line ("Table 8. This shows..."): it goes back to being text.
 */
export function dropRepeatedCaptions(blocks: TextBlock[]): TextBlock[] {
  const found = new Set(blocks.filter((b) => b.kind === "figure" && b.region).map((b) => b.label));
  return blocks.map((b) => {
    if (b.kind !== "figure" || b.region || !found.has(b.label)) return b;
    const { label: _label, region: _region, ...rest } = b;
    return { ...rest, kind: "paragraph" };
  });
}

/** Where a text mentions a figure or table ("see Table 1", "Figs. 2 and 3" gives the first of them). */
export function figureMentions(text: string, labels: ReadonlySet<string>): Array<{ start: number; end: number; label: string }> {
  const out: Array<{ start: number; end: number; label: string }> = [];
  for (const m of text.matchAll(/\b(Figures?|FIGURE|Figs?\.?|Tables?|TABLE)\s*((?:[A-Z]\.?)?\d{1,3}(?:\.\d{1,2})?)(?:\(?[a-h]\)?(?![a-z]))?/g)) {
    const kind = /^t/i.test(m[1]) ? "Table" : "Figure";
    // "Figure 2.1" in a paper that numbers its figures 1, 2, 3 is Figure 2 and the end of something else.
    const label = [m[2], m[2].replace(/\.\d+$/, "")].map((n) => `${kind} ${n}`).find((l) => labels.has(l));
    if (label) out.push({ start: m.index, end: m.index + m[0].length, label });
  }
  return out;
}

/** Pieces of a block's text cut at its mentions of figures; a piece that is part of a citation is left whole. */
export function splitByMentions<T extends { text: string; cite?: number }>(pieces: readonly T[], mentions: ReadonlyArray<{ start: number; end: number; label: string }>): Array<T & { figure?: string }> {
  if (!mentions.length) return pieces as Array<T & { figure?: string }>;
  const out: Array<T & { figure?: string }> = [];
  let at = 0;
  for (const p of pieces) {
    const end = at + p.text.length;
    let pos = at;
    if (p.cite === undefined)
      for (const m of mentions) {
        const from = Math.max(m.start, pos);
        const to = Math.min(m.end, end);
        if (from >= to) continue;
        if (from > pos) out.push({ ...p, text: p.text.slice(pos - at, from - at) });
        out.push({ ...p, text: p.text.slice(from - at, to - at), figure: m.label });
        pos = to;
      }
    if (pos < end || !p.text) out.push({ ...p, text: p.text.slice(pos - at) });
    at = end;
  }
  return out;
}

/**
 * Each heading's level settled across the paper: one with no number in the text's own size (level 0
 * from pageBlocks) sits one below the heading before it, or at 3 when none came before. A heading that
 * already has its level is returned as it is.
 */
export function nestHeadings(blocks: TextBlock[]): TextBlock[] {
  let above = 2;
  return blocks.map((b) => {
    if (b.kind !== "heading") return b;
    if (b.level) {
      above = b.level;
      return b;
    }
    return { ...b, level: Math.min(4, Math.max(3, above + 1)) };
  });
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

/**
 * The pages' blocks as one text: a paragraph cut by the end of a page (it stops mid-sentence, and the
 * next page's text starts in lower case) is put back together, under the page it began on.
 */
export function joinAcrossPages(blocks: TextBlock[]): TextBlock[] {
  const out: TextBlock[] = [];
  for (const b of blocks) {
    // (A figure at the foot of the page does not come between the two halves.)
    let at = out.length - 1;
    while (at >= 0 && out[at].kind === "figure") at--;
    const prev = out[at];
    const before = prev?.segments[prev.segments.length - 1];
    const first = b.segments[0];
    if (
      prev &&
      before &&
      first &&
      prev.kind === "paragraph" &&
      b.kind === "paragraph" &&
      b.page === prev.page + 1 &&
      !/[.!?:”"’')\]]$/.test(before.text) &&
      /^\p{Ll}/u.test(first.text)
    ) {
      const hyphen = /\p{L}-$/u.test(before.text);
      const joined: TextSegment[] = [
        ...prev.segments.slice(0, -1),
        { ...before, text: hyphen ? before.text.slice(0, -1) : before.text },
        ...(hyphen
          ? []
          : [
              {
                text: " ",
                marks: before.marks.filter((m) => first.marks.includes(m)),
              },
            ]),
        ...b.segments,
      ];
      out[at] = {
        ...prev,
        segments: joined,
        starts: [...prev.starts, ...b.starts],
      };
    } else out.push(b);
  }
  return out;
}
