// Focus reading: the reader text of a paper (toReaderText in @lit-workbench/core/focusReading) parsed
// into blocks and inline runs that keep their offsets in that text, and the cutting of runs at the
// boundaries of the agent's highlights.
//
// Pure functions only (no React), so that `npm test` can run them directly. Like miniMarkdown.ts this
// returns plain data that React renders as elements: no HTML from the paper ever reaches the page.
// Converted PDFs are untidy, so nothing here throws: an unmatched emphasis marker is dropped, an
// unknown tag is shown as text and any other HTML comment is skipped.
import { figureRanges, type AnchoredPassage } from "@lit-workbench/core/focusReading";

export type Mark = "strong" | "em" | "code" | "sup" | "sub";

/**
 * A stretch of text with one set of marks. `start` and `end` are offsets in the reader text; `text` is
 * what is shown. For plain text the two have the same length (a line break shows as a space); an
 * entity, a `<br>` or the gap between two lines of a block quote is a run of its own whose text differs.
 */
export interface Run {
  start: number;
  end: number;
  text: string;
  marks: Mark[];
  href?: string;
}

export type Block =
  | { kind: "heading"; level: number; start: number; end: number; runs: Run[] }
  | { kind: "paragraph" | "quote" | "list_item"; start: number; end: number; runs: Run[]; ordered?: boolean }
  | { kind: "table"; start: number; end: number; rows: Run[][][] }
  | { kind: "code"; start: number; end: number; text: string }
  | { kind: "figure"; start: number; end: number; page: number | null; label: string; inner: Block[] }
  | { kind: "page"; start: number; end: number; page: number };

/** One agent highlight as /api/focus-reading serves it (section 7 of the spec). */
export type FocusHighlight = AnchoredPassage;

/** A piece of a run, inside one highlight or none. `first`: the piece where that highlight starts. */
export interface Piece {
  run: Run;
  text: string;
  hl: FocusHighlight | null;
  first: boolean;
}

// ---------------------------------------------------------------------------------------------
// Lines and blocks
// ---------------------------------------------------------------------------------------------

interface Line {
  start: number;
  /** End of the line's text, before its "\n". */
  end: number;
  text: string;
}

function splitLines(text: string, from = 0, to = text.length): Line[] {
  const lines: Line[] = [];
  let s = from;
  while (s <= to) {
    let e = text.indexOf("\n", s);
    if (e === -1 || e > to) e = to;
    lines.push({ start: s, end: e, text: text.slice(s, e) });
    if (e >= to) break;
    s = e + 1;
  }
  return lines;
}

const BLANK = /^\s*$/;
const PAGE = /^\s*<!--\s*page\s+(\d+)\b[^>]*?-->\s*$/i;
const FIGURE = /^\s*<!--\s*figure\b([^>]*?)-->\s*$/i;
const OMITTED = /^\s*\*\[Figure on p\.\s*(\d+)[^\]]*\]\*\s*$/;
const CAPTION = /^\s*\*\*.*\*\*\s*$/;
const COMMENT_LINE = /^\s*<!--[\s\S]*?-->\s*$/;
const FENCE = /^\s*(```+|~~~+)/;
const HEADING = /^(\s{0,3})(#{1,6})(?:\s+|$)/;
const BULLET = /^(\s*)([-*+•])\s+/;
const ORDERED = /^(\s*)(\d{1,3})[.)]\s+/;
const QUOTE = /^(\s*)>\s?/;
const TABLE_ROW = /^\s*\|/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

const startsBlock = (line: string, next: string | undefined): boolean =>
  PAGE.test(line) ||
  FIGURE.test(line) ||
  OMITTED.test(line) ||
  FENCE.test(line) ||
  HEADING.test(line) ||
  BULLET.test(line) ||
  ORDERED.test(line) ||
  QUOTE.test(line) ||
  (TABLE_ROW.test(line) && next !== undefined && TABLE_ROW.test(next)) ||
  COMMENT_LINE.test(line);

/** The source range of a line's content after a prefix of `skip` characters, trimmed of trailing space. */
function contentOf(line: Line, skip: number): Segment {
  let s = line.start + Math.min(skip, line.text.length);
  let e = line.end;
  while (e > s && /\s/.test(line.text[e - 1 - line.start])) e--;
  while (s < e && /[ \t]/.test(line.text[s - line.start])) s++;
  return { start: s, end: e };
}

function parseLines(text: string, lines: Line[], figures: Map<number, number>): Block[] {
  const blocks: Block[] = [];
  let i = 0;
  const n = lines.length;
  while (i < n) {
    const line = lines[i];
    const t = line.text;
    if (BLANK.test(t)) {
      i++;
      continue;
    }
    let m: RegExpExecArray | null;
    if ((m = PAGE.exec(t))) {
      blocks.push({ kind: "page", start: line.start, end: line.end, page: Number(m[1]) });
      i++;
      continue;
    }
    if (FIGURE.test(t)) {
      // Figure extents come from core (figureRanges), so the reader and the anchoring agree on them.
      const end = figures.get(line.start);
      if (end === undefined) {
        i++;
        continue;
      }
      const pm = /p\.?\s*(\d+)/i.exec(t);
      const page = pm ? Number(pm[1]) : null;
      let j = i + 1;
      while (j < n && lines[j].end <= end) j++;
      let from = i + 1;
      let label = "";
      if (from < j && CAPTION.test(lines[from].text)) {
        label = stripInline(lines[from].text.trim()).replace(/^\[|\]$/g, "");
        from++;
      }
      blocks.push({
        kind: "figure",
        start: line.start,
        end,
        page,
        label: label || (page !== null ? `Figure on p. ${page}` : "Figure"),
        inner: parseLines(text, lines.slice(from, j), figures),
      });
      i = j;
      continue;
    }
    if ((m = OMITTED.exec(t))) {
      blocks.push({ kind: "figure", start: line.start, end: line.end, page: Number(m[1]), label: stripInline(t.trim()), inner: [] });
      i++;
      continue;
    }
    if (COMMENT_LINE.test(t)) {
      i++;
      continue;
    }
    if ((m = FENCE.exec(t))) {
      const fence = m[1];
      let k = i + 1;
      while (k < n && !lines[k].text.trim().startsWith(fence)) k++;
      const inner = lines.slice(i + 1, k);
      const closed = k < n;
      blocks.push({
        kind: "code",
        start: line.start,
        end: closed ? lines[k].end : (inner.length ? inner[inner.length - 1].end : line.end),
        text: inner.map((l) => l.text).join("\n"),
      });
      i = closed ? k + 1 : k;
      continue;
    }
    if ((m = HEADING.exec(t))) {
      const seg = contentOf(line, m[0].length);
      // An optional closing run of #s.
      const tail = /\s+#+\s*$/.exec(text.slice(seg.start, seg.end));
      if (tail) seg.end = seg.start + tail.index;
      blocks.push({ kind: "heading", level: m[2].length, start: line.start, end: line.end, runs: parseInline(text, [seg]) });
      i++;
      continue;
    }
    if (TABLE_ROW.test(t) && i + 1 < n && TABLE_ROW.test(lines[i + 1].text)) {
      const rows: Run[][][] = [];
      let k = i;
      while (k < n && TABLE_ROW.test(lines[k].text)) {
        if (!TABLE_SEP.test(lines[k].text)) rows.push(tableCells(text, lines[k]));
        k++;
      }
      blocks.push({ kind: "table", start: line.start, end: lines[k - 1].end, rows });
      i = k;
      continue;
    }
    if (QUOTE.test(t)) {
      const segs: Segment[] = [];
      let k = i;
      while (k < n && QUOTE.test(lines[k].text) && !BLANK.test(lines[k].text.replace(QUOTE, ""))) {
        segs.push(contentOf(lines[k], QUOTE.exec(lines[k].text)![0].length));
        k++;
      }
      if (!segs.length) {
        i++;
        continue;
      }
      blocks.push({ kind: "quote", start: line.start, end: lines[k - 1].end, runs: parseInline(text, segs) });
      i = k;
      continue;
    }
    const bullet = BULLET.exec(t);
    const ordered = bullet ? null : ORDERED.exec(t);
    const item = bullet ?? ordered;
    // A paragraph, or a list item: the following lines that start no block of their own continue it.
    const segs: Segment[] = [contentOf(line, item ? item[0].length : 0)];
    let k = i + 1;
    while (k < n && !BLANK.test(lines[k].text) && !startsBlock(lines[k].text, lines[k + 1]?.text)) {
      segs.push(contentOf(lines[k], 0));
      k++;
    }
    const runs = parseInline(text, segs.filter((s) => s.end > s.start));
    if (item) blocks.push({ kind: "list_item", start: line.start, end: lines[k - 1].end, runs, ordered: !!ordered });
    else if (runs.length) blocks.push({ kind: "paragraph", start: line.start, end: lines[k - 1].end, runs });
    i = k;
  }
  return blocks;
}

function tableCells(text: string, line: Line): Run[][] {
  const cells: Run[][] = [];
  const t = line.text;
  // The cell boundaries: every "|" that is not escaped.
  const bars: number[] = [];
  for (let p = 0; p < t.length; p++) if (t[p] === "|" && t[p - 1] !== "\\") bars.push(p);
  const first = bars[0] ?? 0;
  const lastBar = bars[bars.length - 1];
  const trailing = t.slice(lastBar + 1).trim() === "";
  const edges = trailing ? bars : [...bars, t.length];
  for (let b = 0; b < edges.length - 1; b++) {
    if (edges[b] < first) continue;
    const seg = { start: line.start + edges[b] + 1, end: line.start + edges[b + 1] };
    while (seg.start < seg.end && /\s/.test(text[seg.start])) seg.start++;
    while (seg.end > seg.start && /\s/.test(text[seg.end - 1])) seg.end--;
    cells.push(seg.end > seg.start ? parseInline(text, [seg]) : []);
  }
  return cells;
}

/** The text of a short line with its markers taken out (a figure caption). */
function stripInline(s: string): string {
  return parseInline(s, [{ start: 0, end: s.length }])
    .map((r) => r.text)
    .join("")
    .trim();
}

const blockCache = new Map<string, Block[]>();

/** The reader text as blocks. Never throws. */
export function parseReaderBlocks(text: string): Block[] {
  const t = typeof text === "string" ? text : "";
  try {
    const figures = new Map(figureRanges(t).map((f) => [f.start, f.end]));
    return parseLines(t, splitLines(t), figures);
  } catch {
    // A last resort: the text as plain paragraphs, so a paper is always readable.
    return splitLines(t)
      .filter((l) => !BLANK.test(l.text))
      .map((l) => ({ kind: "paragraph" as const, start: l.start, end: l.end, runs: [{ start: l.start, end: l.end, text: l.text, marks: [] }] }));
  }
}

/** parseReaderBlocks, kept per text hash (the reader text is large and does not change under a hash). */
export function parseReaderBlocksCached(hash: string, text: string): Block[] {
  const hit = blockCache.get(hash);
  if (hit) return hit;
  const blocks = parseReaderBlocks(text);
  if (blockCache.size > 8) blockCache.delete(blockCache.keys().next().value as string);
  blockCache.set(hash, blocks);
  return blocks;
}

// ---------------------------------------------------------------------------------------------
// Inline runs
// ---------------------------------------------------------------------------------------------

interface Segment {
  start: number;
  end: number;
}

type Tok =
  | { k: "text"; s: number; e: number }
  | { k: "lit"; s: number; e: number; text: string } // shown as `text` (an entity, a <br>, a line gap)
  | { k: "code"; s: number; e: number }
  | { k: "toggle"; s: number; e: number; mark: Mark; open: boolean }
  | { k: "href"; s: number; e: number; href: string | null } // a link starts (null: ends)
  | { k: "delim"; s: number; e: number; ch: string; canOpen: boolean; canClose: boolean; mark?: Mark; open?: boolean };

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", ndash: "\u2013", mdash: "\u2014", hellip: "\u2026", minus: "\u2212", times: "\u00d7" };

function decodeEntity(name: string): string | null {
  if (name[0] === "#") {
    const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return null;
    try {
      return String.fromCodePoint(code);
    } catch {
      return null;
    }
  }
  return ENTITIES[name.toLowerCase()] ?? null;
}

/** Only http, https, doi and mailto links become anchors. */
export function safeHref(raw: string): string | null {
  const u = raw.trim().replace(/^<|>$/g, "");
  if (/^https?:\/\/[^\s]+$/i.test(u)) return u;
  if (/^mailto:[^\s@]+@[^\s@]+$/i.test(u)) return u;
  const doi = /^doi:\s*(10\.\S+)$/i.exec(u);
  if (doi) return `https://doi.org/${doi[1]}`;
  return null;
}

const isWord = (c: string | undefined) => !!c && /[\p{L}\p{N}]/u.test(c);
const isSpace = (c: string | undefined) => c === undefined || /\s/.test(c);

/** Tokens of one segment: everything but emphasis is decided here. */
function tokenise(src: string, seg: Segment, out: Tok[]): void {
  let p = seg.start;
  let textFrom = p;
  const flush = (to: number) => {
    if (to > textFrom) out.push({ k: "text", s: textFrom, e: to });
  };
  while (p < seg.end) {
    const c = src[p];
    if (c === "<") {
      if (src.startsWith("<!--", p)) {
        const close = src.indexOf("-->", p + 4);
        const e = close === -1 || close + 3 > seg.end ? seg.end : close + 3;
        flush(p);
        p = textFrom = e;
        continue;
      }
      const tag = /^<(\/?)(sup|sub|br)\s*\/?>/i.exec(src.slice(p, Math.min(seg.end, p + 8)));
      if (tag) {
        flush(p);
        const name = tag[2].toLowerCase();
        const e = p + tag[0].length;
        if (name === "br") out.push({ k: "lit", s: p, e, text: "\n" });
        else out.push({ k: "toggle", s: p, e, mark: name as Mark, open: tag[1] !== "/" });
        p = textFrom = e;
        continue;
      }
      const auto = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(src.slice(p, seg.end));
      if (auto && safeHref(auto[1])) {
        flush(p);
        out.push({ k: "href", s: p, e: p + 1, href: safeHref(auto[1]) });
        out.push({ k: "text", s: p + 1, e: p + 1 + auto[1].length });
        out.push({ k: "href", s: p + 1 + auto[1].length, e: p + auto[0].length, href: null });
        p = textFrom = p + auto[0].length;
        continue;
      }
      p++;
      continue;
    }
    if (c === "&") {
      const ent = /^&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/i.exec(src.slice(p, Math.min(seg.end, p + 12)));
      const decoded = ent ? decodeEntity(ent[1]) : null;
      if (ent && decoded !== null) {
        flush(p);
        out.push({ k: "lit", s: p, e: p + ent[0].length, text: decoded });
        p = textFrom = p + ent[0].length;
        continue;
      }
      p++;
      continue;
    }
    if (c === "\\" && p + 1 < seg.end && /[\\`*_{}[\]()#+\-.!|<>]/.test(src[p + 1])) {
      flush(p);
      out.push({ k: "text", s: p + 1, e: p + 2 });
      p += 2;
      textFrom = p;
      continue;
    }
    if (c === "`") {
      let ticks = 1;
      while (src[p + ticks] === "`") ticks++;
      const fence = "`".repeat(ticks);
      const close = src.indexOf(fence, p + ticks);
      flush(p);
      if (close !== -1 && close + ticks <= seg.end) {
        if (close > p + ticks) out.push({ k: "code", s: p + ticks, e: close });
        p = textFrom = close + ticks;
      } else {
        // An unmatched backtick is dropped.
        p = textFrom = p + ticks;
      }
      continue;
    }
    if (c === "[") {
      // [label](url): the label is parsed as text, the brackets and the url are dropped.
      const close = findLabelEnd(src, p, seg.end);
      if (close !== -1 && src[close + 1] === "(") {
        const urlEnd = findParenEnd(src, close + 1, seg.end);
        const inner = urlEnd === -1 ? "" : src.slice(close + 2, urlEnd);
        if (urlEnd !== -1 && urlEnd < seg.end && !inner.includes("\n")) {
          const href = safeHref(inner.trim().split(/\s+/)[0] ?? "");
          flush(p);
          out.push({ k: "href", s: p, e: p + 1, href });
          tokenise(src, { start: p + 1, end: close }, out);
          out.push({ k: "href", s: close, e: urlEnd + 1, href: null });
          p = textFrom = urlEnd + 1;
          continue;
        }
      }
      p++;
      continue;
    }
    if (c === "*" || c === "_") {
      let run = 1;
      while (src[p + run] === c && p + run < seg.end) run++;
      const before = p > seg.start ? src[p - 1] : undefined;
      const after = p + run < seg.end ? src[p + run] : undefined;
      // An underscore inside a word (snake_case), or a star with space on both sides, is text.
      if ((c === "_" && isWord(before) && isWord(after)) || (isSpace(before) && isSpace(after))) {
        p += run;
        continue;
      }
      flush(p);
      // Runs longer than two are taken as ** then *.
      let q = p;
      let left = run;
      while (left > 0) {
        const len = left >= 2 ? 2 : 1;
        out.push({ k: "delim", s: q, e: q + len, ch: c.repeat(len), canOpen: !isSpace(after), canClose: !isSpace(before) });
        q += len;
        left -= len;
      }
      p = textFrom = p + run;
      continue;
    }
    p++;
  }
  flush(seg.end);
}

function findParenEnd(src: string, open: number, end: number): number {
  let depth = 0;
  for (let p = open; p < end; p++) {
    if (src[p] === "(") depth++;
    else if (src[p] === ")" && --depth === 0) return p;
    else if (src[p] === "\n") return -1;
  }
  return -1;
}

function findLabelEnd(src: string, open: number, end: number): number {
  let depth = 0;
  for (let p = open; p < end; p++) {
    if (src[p] === "[") depth++;
    else if (src[p] === "]") {
      depth--;
      if (depth === 0) return p;
    } else if (src[p] === "\n") return -1;
  }
  return -1;
}

/** Pairs ** and * (and __ and _) delimiters; an unmatched one is dropped. */
function pairDelims(toks: Tok[]): void {
  const stack: number[] = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.k !== "delim") continue;
    if (t.canClose) {
      let j = stack.length - 1;
      while (j >= 0 && (toks[stack[j]] as Extract<Tok, { k: "delim" }>).ch !== t.ch) j--;
      if (j >= 0) {
        const o = toks[stack[j]] as Extract<Tok, { k: "delim" }>;
        const mark: Mark = t.ch.length === 2 ? "strong" : "em";
        o.mark = mark;
        o.open = true;
        t.mark = mark;
        t.open = false;
        stack.length = j;
        continue;
      }
    }
    if (t.canOpen) stack.push(i);
  }
}

/**
 * Inline runs of the segments of one block, read as one stretch of text: the break between two
 * segments shows as a space.
 */
function parseInline(src: string, segs: Segment[]): Run[] {
  const toks: Tok[] = [];
  segs.forEach((seg, i) => {
    if (i > 0) {
      const prev = segs[i - 1];
      toks.push({ k: "lit", s: prev.end, e: seg.start, text: " " });
    }
    tokenise(src, seg, toks);
  });
  pairDelims(toks);
  const runs: Run[] = [];
  const marks: Mark[] = [];
  let href: string | null = null;
  const push = (s: number, e: number, text: string, extra?: Mark) => {
    if (e < s || (!text && e === s)) return;
    const m = extra ? [...marks, extra] : [...marks];
    const last = runs[runs.length - 1];
    const sameStyle = last && last.end === s && (last.href ?? null) === href && last.marks.join() === m.join();
    // Plain text that continues the last plain run joins it, so offsets and text stay in step.
    if (sameStyle && last.text.length === last.end - last.start && text.length === e - s && !extra) {
      last.end = e;
      last.text += text;
      return;
    }
    runs.push(href ? { start: s, end: e, text, marks: m, href } : { start: s, end: e, text, marks: m });
  };
  for (const t of toks) {
    if (t.k === "text") push(t.s, t.e, src.slice(t.s, t.e).replace(/\n/g, " "));
    else if (t.k === "lit") push(t.s, t.e, t.text);
    else if (t.k === "code") push(t.s, t.e, src.slice(t.s, t.e).replace(/\n/g, " "), "code");
    else if (t.k === "href") href = t.href;
    else if (t.k === "toggle" || (t.k === "delim" && t.mark)) {
      const mark = t.mark!;
      if (t.open) marks.push(mark);
      else {
        const at = marks.lastIndexOf(mark);
        if (at !== -1) marks.splice(at, 1);
      }
    }
    // An unpaired delimiter is dropped.
  }
  // A leading or trailing line gap is no text.
  while (runs.length && runs[0].text === " " && runs[0].text.length !== runs[0].end - runs[0].start) runs.shift();
  return runs;
}

// ---------------------------------------------------------------------------------------------
// Highlights
// ---------------------------------------------------------------------------------------------

/**
 * The runs of one block cut at the boundaries of the highlights. Plain runs are split at the exact
 * offsets; a run whose text differs from its source (an entity, a line gap) is not split and goes with
 * the highlight that covers its start. Highlights of a colour in `hidden` are left out.
 */
export function cutRuns(runs: Run[], highlights: FocusHighlight[], hidden?: ReadonlySet<string>): Piece[] {
  const hs = highlights
    .filter((h) => !hidden?.has(h.colour) && h.end > h.start)
    .sort((a, b) => a.start - b.start);
  const out: Piece[] = [];
  if (!runs.length) return out;
  const from = runs[0].start;
  const to = runs[runs.length - 1].end;
  const near = hs.filter((h) => h.end > from && h.start < to);
  const started = new Set<number>();
  const firstOf = (h: FocusHighlight | null): boolean => {
    if (!h || started.has(h.seq)) return false;
    started.add(h.seq);
    // A passage that began in an earlier block is a continuation here.
    return h.start >= from;
  };
  const at = (pos: number): FocusHighlight | null => near.find((h) => h.start <= pos && pos < h.end) ?? null;
  for (const run of runs) {
    const exact = run.text.length === run.end - run.start;
    if (!exact || run.end === run.start) {
      const h = at(run.start);
      out.push({ run, text: run.text, hl: h, first: firstOf(h) });
      continue;
    }
    const cuts = new Set<number>([run.start, run.end]);
    for (const h of near) {
      if (h.start > run.start && h.start < run.end) cuts.add(h.start);
      if (h.end > run.start && h.end < run.end) cuts.add(h.end);
    }
    const sorted = [...cuts].sort((a, b) => a - b);
    for (let i = 0; i < sorted.length - 1; i++) {
      const s = sorted[i];
      const e = sorted[i + 1];
      const h = at(s);
      out.push({ run, text: run.text.slice(s - run.start, e - run.start), hl: h, first: firstOf(h) });
    }
  }
  return out;
}

/** Every run of a block, tables and figures included, for code that needs only the text. */
export function runsOf(block: Block): Run[] {
  switch (block.kind) {
    case "heading":
    case "paragraph":
    case "quote":
    case "list_item":
      return block.runs;
    case "table":
      return block.rows.flat(2);
    case "figure":
      return block.inner.flatMap(runsOf);
    default:
      return [];
  }
}
