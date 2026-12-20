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

const CAPTION = /^(Figure|FIGURE|Fig\.|Table|TABLE)\s+(\d{1,3})\s*[.:|]?(\s|$)/;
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
      !CAPTION.test(l.text.trim())) ||
    isHeading(l);
  const regions = new Map<Line, FigureRegion | null>();
  // Figures first, so that a table knows where the figures under it begin.
  for (const tables of [false, true])
    for (let i = 0; i < kept.length; i++) {
      const l = kept[i];
      const m = CAPTION.exec(l.text.trim());
      if (m && /^table$/i.test(m[1]) !== tables) continue;
      // A caption is set apart from the text: "Figure 2 shows..." inside a paragraph is not one.
      if (
        !m ||
        (l.font === bodyFace &&
          Math.abs(l.size - body) < body * 0.04 &&
          /^(Figure|FIGURE|Fig\.|Table|TABLE)\s+\d+\s+[a-z]/.test(
            l.text.trim(),
          ))
      )
        continue;
      // In the text's own type, a caption has "Table 1:" or "Fig. 1." with its mark; a bare "Table 2" at
      // the start of a line is a mention that happened to wrap there.
      const bodyLike =
        l.font === bodyFace && Math.abs(l.size - body) < body * 0.04;
      if (
        bodyLike &&
        !/^(Figure|FIGURE|Fig\.|Table|TABLE)\s+\d+\s*[.:|]/.test(l.text.trim())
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
      const table = /^table$/i.test(m[1]);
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
