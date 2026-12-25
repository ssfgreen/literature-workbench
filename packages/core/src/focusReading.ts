// Focus reading: agent-picked key passages over a paper's full text (docs/specs/focus-reading.md).
//
// Shared by `lit focus` (packages/cli/src/focus.ts), /api/focus-reading and the viewer's reader. Pure:
// no Node imports, so callers compute hashes themselves.
//
// Everything here works on the *reader text*, a deterministic projection of a paper's converted
// Markdown (toReaderText). Highlight offsets are UTF-16 code unit offsets into it, [start, end).
// A model's passages are anchored by normalised matching (normaliseWithMap keeps, for every
// normalised character, where it came from in the source), so a quote that differs from the text only
// in case, ligatures, curly quotes, dashes, hyphenated line breaks or Markdown emphasis still anchors,
// and what is stored is always the exact source slice.
import type { ColourClass } from "./highlights.ts";

// ---------------------------------------------------------------------------------------------
// Constants and types
// ---------------------------------------------------------------------------------------------

/** The colours the agent may use: they describe the paper itself, never the owner's stance. */
export const FOCUS_COLOURS = ["purple", "yellow", "orange", "blue"] as const satisfies readonly ColourClass[];
export type FocusColour = (typeof FOCUS_COLOURS)[number];
export const isFocusColour = (c: unknown): c is FocusColour => typeof c === "string" && (FOCUS_COLOURS as readonly string[]).includes(c);

/** Raise whenever toReaderText changes what it produces: stored offsets depend on it. */
export const READER_TEXT_VERSION = 1;
export const FOCUS_SCHEMA_VERSION = 1;
export const FOCUS_LIMITS = {
  maxPassages: 120,
  minQuote: 12, // normalised characters; purple may be shorter on a heading line
  maxQuote: 1200, // source characters of the anchored span
  maxWhy: 200,
  maxTextChars: 2_000_000,
} as const;

export interface FocusPassageInput {
  quote: string;
  colour: string;
  why?: string;
  page?: number;
}
export interface FocusInput {
  schema_version: number;
  paper_id?: string;
  model?: string;
  passages: FocusPassageInput[];
}
export interface AnchoredPassage {
  seq: number;
  start: number;
  end: number;
  colour: FocusColour;
  quote: string;
  why: string | null;
  page: number | null;
}
export type DropReason = "bad_colour" | "too_short" | "too_long" | "not_found" | "overlap" | "in_figure";
export interface AnchorResult {
  /** In document order, seq renumbered from 0. */
  anchored: AnchoredPassage[];
  /** quote cut to 80 characters. */
  dropped: Array<{ index: number; reason: DropReason; quote: string }>;
  /** Non-purple anchored characters / text length. */
  coverage: number;
}

// ---------------------------------------------------------------------------------------------
// Reader text
// ---------------------------------------------------------------------------------------------

export interface ReaderText {
  version: number;
  text: string;
  pages: number;
  figuresDropped: number;
}

const FRONT_MATTER = /^\uFEFF?---[ \t]*\n[\s\S]*?\n(?:---|\.\.\.)[ \t]*(?:\n|$)\n*/;
const FIGURE_MARKER = /^<!--\s*figure\s+p\.(\d+)\s*\|\s*([\w-]+)\s*\|[^>]*-->\s*$/i;
const FIGURE_CAPTION = /^\*\*\[Figure content\b.*\]\*\*\s*$/;
const FENCE = /^\s*```/;
const PAGE_MARKER = /<!--\s*page\s+(\d+)\b[^>]*-->/gi;

interface FigureBlock {
  first: number; // line index of the marker
  end: number; // line index after the body (exclusive)
  page: number;
  kind: string;
}

/** The figure blocks written by python/pdf_to_markdown.py: marker, bold caption, blank line, body. */
function figureBlocks(lines: string[]): FigureBlock[] {
  const out: FigureBlock[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = FIGURE_MARKER.exec(lines[i]);
    if (!m) continue;
    let j = i + 1;
    if (j < lines.length && FIGURE_CAPTION.test(lines[j])) j++;
    while (j < lines.length && lines[j].trim() === "") j++;
    let end = j;
    if (j < lines.length && FENCE.test(lines[j])) {
      let k = j + 1;
      while (k < lines.length && !/^\s*```\s*$/.test(lines[k])) k++;
      end = Math.min(k + 1, lines.length);
    } else {
      while (end < lines.length && lines[end].trim() !== "" && !FIGURE_MARKER.test(lines[end])) end++;
    }
    // A body that never started (the marker was the last thing on the page) ends at the caption.
    if (end === j && j > i + 1) end = i + 1 + (FIGURE_CAPTION.test(lines[i + 1] ?? "") ? 1 : 0);
    out.push({ first: i, end: Math.max(end, i + 1), page: Number(m[1]), kind: m[2].toLowerCase() });
    i = Math.max(i, end - 1);
  }
  return out;
}

/**
 * The reader text of a converted paper (format READER_TEXT_VERSION): line endings to `\n`, the YAML
 * front matter removed, diagram figure bodies replaced by one line; nothing else changed. Idempotent.
 */
export function toReaderText(markdown: string): ReaderText {
  let md = markdown.replace(/\r\n?/g, "\n");
  md = md.replace(FRONT_MATTER, "");
  const lines = md.split("\n");
  const out: string[] = [];
  let figuresDropped = 0;
  let next = 0;
  for (const b of figureBlocks(lines)) {
    if (b.kind !== "diagram") continue;
    for (let i = next; i < b.first; i++) out.push(lines[i]);
    out.push(`*[Figure on p. ${b.page}: text omitted]*`);
    figuresDropped++;
    next = b.end;
  }
  for (let i = next; i < lines.length; i++) out.push(lines[i]);
  const text = out.join("\n");
  let pages = 0;
  for (const m of text.matchAll(PAGE_MARKER)) pages = Math.max(pages, Number(m[1]));
  return { version: READER_TEXT_VERSION, text, pages, figuresDropped };
}

/** [start, end) of each page's text, from the page markers; empty when there are none. */
export function pageRanges(text: string): Array<{ page: number; start: number; end: number }> {
  const marks = [...text.matchAll(PAGE_MARKER)].map((m) => ({ page: Number(m[1]), at: m.index ?? 0 }));
  return marks.map((m, i) => ({ page: m.page, start: m.at, end: i + 1 < marks.length ? marks[i + 1].at : text.length }));
}

export function pageAt(text: string, offset: number): number | null {
  return pageIn(pageRanges(text), offset);
}

function pageIn(ranges: Array<{ page: number; start: number }>, offset: number): number | null {
  let page: number | null = null;
  for (const r of ranges) {
    if (r.start > offset) break;
    page = r.page;
  }
  return page;
}

/** [start, end) of each kept figure block (marker comment to end of body). */
export function figureRanges(text: string): Array<{ page: number | null; start: number; end: number }> {
  const lines = text.split("\n");
  const offsets: number[] = [];
  let at = 0;
  for (const l of lines) {
    offsets.push(at);
    at += l.length + 1;
  }
  return figureBlocks(lines).map((b) => {
    const last = b.end - 1;
    return { page: Number.isFinite(b.page) ? b.page : null, start: offsets[b.first], end: offsets[last] + lines[last].length };
  });
}

// ---------------------------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------------------------

export interface NormalisedText {
  text: string;
  /** For normalised character i: the source offset where it starts, and where it ends. Length = text.length. */
  starts: Uint32Array;
  ends: Uint32Array;
}

// A tag is a name and, on the same line, at most 200 characters of attributes, so a stray "<" in the
// text (the "n<k" of a formula) does not swallow everything up to the next ">", pages later.
const TAG_AT = /<\/?[a-z][a-z0-9-]*(?:\s[^<>\n]{0,200})?\/?>/iy;
const MARK = /\p{M}/u;
const TAG_HOLDER = "\u0000"; // a tag during the hyphen pass: neither a word character nor white space
const LINE_HYPHEN = /(\w)-\s*\n\s*(\w)/g;
const WS = /\s/;

function fold(ch: string): string {
  switch (ch) {
    case "\u2018":
    case "\u2019":
    case "\u201A":
    case "\u201B":
      return "'";
    case "\u201C":
    case "\u201D":
    case "\u201E":
    case "\u201F":
      return '"';
    default: {
      const c = ch.charCodeAt(0);
      return (c >= 0x2010 && c <= 0x2015) || c === 0x2212 ? "-" : ch;
    }
  }
}

/**
 * Normalise text for a verbatim comparison (case, ligatures, quotes, dashes, hyphenated line breaks,
 * white space, Markdown emphasis, HTML comments and tags), keeping where each character came from.
 */
export function normaliseWithMap(source: string): NormalisedText {
  const n = source.length;
  // Pass 1: one unit per UTF-16 code unit of output, with its source span.
  const units: string[] = [];
  const us: number[] = [];
  const ue: number[] = [];
  const push = (ch: string, s: number, e: number) => {
    units.push(ch);
    us.push(s);
    ue.push(e);
  };
  let i = 0;
  while (i < n) {
    const c = source.charCodeAt(i);
    if (c === 60 /* < */) {
      if (source.startsWith("<!--", i)) {
        const close = source.indexOf("-->", i + 4);
        if (close !== -1) {
          push(" ", i, close + 3);
          i = close + 3;
          continue;
        }
      } else {
        TAG_AT.lastIndex = i;
        const m = TAG_AT.exec(source);
        if (m) {
          push(TAG_HOLDER, i, i + m[0].length);
          i += m[0].length;
          continue;
        }
      }
    }
    if (c < 0x80 && !(i + 1 < n && source.charCodeAt(i + 1) >= 0x300 && MARK.test(source[i + 1]))) {
      push(source[i], i, i + 1);
      i++;
      continue;
    }
    // A code point and the combining marks after it, so NFKC can compose them.
    let j = i + ((c & 0xfc00) === 0xd800 && i + 1 < n && (source.charCodeAt(i + 1) & 0xfc00) === 0xdc00 ? 2 : 1);
    while (j < n) {
      const cp = source.codePointAt(j)!;
      const ch = String.fromCodePoint(cp);
      if (!MARK.test(ch)) break;
      j += ch.length;
    }
    const out = source.slice(i, j).normalize("NFKC");
    for (let k = 0; k < out.length; k++) push(fold(out[k]), i, j);
    i = j;
  }

  // Pass 2: a hyphen at a line break between two word characters goes, with the white space around it.
  const removed = new Uint8Array(units.length);
  const joined = units.join("");
  LINE_HYPHEN.lastIndex = 0;
  for (let m = LINE_HYPHEN.exec(joined); m; m = LINE_HYPHEN.exec(joined)) {
    for (let k = m.index + 1; k < m.index + m[0].length - 1; k++) removed[k] = 1;
    LINE_HYPHEN.lastIndex = m.index + m[0].length;
  }

  // Pass 3: drop emphasis markers, lower case, collapse white space, trim.
  const text: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  let lastSpace = true; // true at the start, so leading white space is dropped
  for (let k = 0; k < units.length; k++) {
    if (removed[k]) continue;
    let ch = units[k];
    if (ch === "*" || ch === "_" || ch === "`") continue;
    if (ch === TAG_HOLDER) ch = " ";
    let s = us[k];
    let e = ue[k];
    if ((ch.charCodeAt(0) & 0xfc00) === 0xd800 && k + 1 < units.length && !removed[k + 1] && (units[k + 1].charCodeAt(0) & 0xfc00) === 0xdc00) {
      ch += units[k + 1];
      e = Math.max(e, ue[k + 1]);
      k++;
    }
    if (WS.test(ch)) {
      if (lastSpace) {
        if (text.length) ends[ends.length - 1] = Math.max(ends[ends.length - 1], e);
        continue;
      }
      text.push(" ");
      starts.push(s);
      ends.push(e);
      lastSpace = true;
      continue;
    }
    const lower = ch.toLowerCase();
    for (let q = 0; q < lower.length; q++) {
      text.push(lower[q]);
      starts.push(s);
      ends.push(e);
    }
    lastSpace = false;
  }
  if (text.length && text[text.length - 1] === " ") {
    text.pop();
    starts.pop();
    ends.pop();
  }
  return { text: text.join(""), starts: Uint32Array.from(starts), ends: Uint32Array.from(ends) };
}

/** Normalise text for a verbatim comparison. Same as `normaliseWithMap(s).text`. */
export function normaliseForQuote(s: string): string {
  return normaliseWithMap(s).text;
}

// ---------------------------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------------------------

/** Check a model's JSON. Bad colours are not refused here: anchorPassages drops them one by one. */
export function parseFocusInput(raw: unknown): { ok: true; input: FocusInput } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "The input must be a JSON object." };
  const o = raw as Record<string, unknown>;
  if (o.schema_version !== FOCUS_SCHEMA_VERSION) return { ok: false, error: `schema_version must be ${FOCUS_SCHEMA_VERSION}.` };
  if (o.paper_id !== undefined && typeof o.paper_id !== "string") return { ok: false, error: "paper_id must be a string." };
  if (o.model !== undefined && o.model !== null && typeof o.model !== "string") return { ok: false, error: "model must be a string." };
  if (!Array.isArray(o.passages)) return { ok: false, error: "passages must be an array." };
  if (o.passages.length > FOCUS_LIMITS.maxPassages) {
    return { ok: false, error: `${o.passages.length} passages is more than the ${FOCUS_LIMITS.maxPassages} allowed.` };
  }
  const passages: FocusPassageInput[] = [];
  for (let i = 0; i < o.passages.length; i++) {
    const p = o.passages[i] as Record<string, unknown> | null;
    if (!p || typeof p !== "object" || Array.isArray(p)) return { ok: false, error: `passages[${i}] must be an object.` };
    if (typeof p.quote !== "string") return { ok: false, error: `passages[${i}].quote must be a string.` };
    if (typeof p.colour !== "string") return { ok: false, error: `passages[${i}].colour must be a string.` };
    passages.push({
      quote: p.quote,
      colour: p.colour,
      ...(typeof p.why === "string" ? { why: p.why } : {}),
      ...(Number.isInteger(p.page) && (p.page as number) > 0 ? { page: p.page as number } : {}),
    });
  }
  return {
    ok: true,
    input: {
      schema_version: FOCUS_SCHEMA_VERSION,
      ...(typeof o.paper_id === "string" ? { paper_id: o.paper_id } : {}),
      ...(typeof o.model === "string" ? { model: o.model } : {}),
      passages,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Anchoring
// ---------------------------------------------------------------------------------------------

interface AnchorItem {
  quote: string;
  colour: string;
  why?: string | null;
  page?: number | null;
  near?: number;
}

interface Span {
  start: number;
  end: number;
}

const TRIM_CHAR = /[\s*_`]/;
const MARKUP = /<!--[\s\S]*?-->|<\/?[a-z][a-z0-9-]*(?:\s[^<>\n]{0,200})?\/?>/gi;

const intersects = (a: Span, b: Span) => a.start < b.end && b.start < a.end;
const cut80 = (s: string) => (s.length > 80 ? s.slice(0, 80) : s);

/** First index i with arr[i] >= v. */
function lowerBound(arr: Uint32Array, v: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function cleanWhy(why: string | null | undefined): string | null {
  if (typeof why !== "string") return null;
  const t = why.trim().slice(0, FOCUS_LIMITS.maxWhy).trim();
  return t ? t : null;
}

/** What anchoring needs to know about a text, built once per text. */
interface TextIndex {
  pages: Array<{ page: number; start: number; end: number }>;
  figures: Span[];
  /** The exact source spans where the normalised needle occurs between two source offsets, in document order. */
  occurrences(needle: string, from: number, to: number): Span[];
}

function indexText(text: string): TextIndex {
  const norm = normaliseWithMap(text);
  const figures = figureRanges(text);
  const pages = pageRanges(text);
  const markup: Span[] = [...text.matchAll(MARKUP)].map((m) => ({ start: m.index ?? 0, end: (m.index ?? 0) + m[0].length }));
  const inMarkup = (pos: number): Span | undefined => markup.find((r) => r.start < pos && pos < r.end) ?? markup.find((r) => r.start === pos);

  const trim = (span: Span): Span => {
    let { start, end } = span;
    for (let changed = true; changed && start < end; ) {
      const before = [start, end];
      while (start < end && TRIM_CHAR.test(text[start])) start++;
      while (start < end && TRIM_CHAR.test(text[end - 1])) end--;
      const s = start < end ? inMarkup(start) : undefined;
      if (s) start = s.end;
      const e = start < end ? markup.find((r) => r.start < end && end - 1 < r.end) : undefined;
      if (e) end = e.start;
      changed = before[0] !== start || before[1] !== end;
    }
    return { start, end: Math.max(start, end) };
  };

  const occurrences = (needle: string, from: number, to: number): Span[] => {
    const lo = lowerBound(norm.starts, from);
    const hi = lowerBound(norm.starts, to);
    const out: Span[] = [];
    for (let at = norm.text.indexOf(needle, lo); at !== -1 && at + needle.length <= hi; at = norm.text.indexOf(needle, at + 1)) {
      out.push(trim({ start: norm.starts[at], end: norm.ends[at + needle.length - 1] }));
    }
    return out;
  };

  return { pages, figures, occurrences };
}

export interface QuoteMatcher {
  /**
   * Every place the quote occurs in the text under normaliseForQuote, as exact source spans: in document
   * order, or nearest to `near` first when it is given. Empty when the quote is not there.
   */
  find(quote: string, near?: number): Array<{ start: number; end: number }>;
  /**
   * A second, looser search for a quote that `find` misses: only letters and digits are compared, and
   * tags, comments and bracketed citation numbers are skipped on both sides. It finds a sentence quoted
   * without the Markdown emphasis marks, the citation numbers or the line-break hyphen of the source.
   * The words must still all be there, in order, so it never accepts a paraphrase.
   */
  findLoose(quote: string): Array<{ start: number; end: number }>;
  inFigure(span: { start: number; end: number }): boolean;
  pageOf(offset: number): number | null;
}

/** Letters and digits of a text, lower-cased, with the source offset of each. See QuoteMatcher.findLoose. */
function looseLetters(text: string): { letters: string; at: number[] } {
  const out: string[] = [];
  const at: number[] = [];
  const skip = /<!--[\s\S]*?-->|<\/?[a-zA-Z][^<>]{0,200}>|\[\d+(?:\s*[,;\u2013-]\s*\d+)*\]/y;
  for (let i = 0; i < text.length; ) {
    const c = text[i];
    if (c === "<" || c === "[") {
      skip.lastIndex = i;
      const m = skip.exec(text);
      if (m) {
        i += m[0].length;
        continue;
      }
    }
    if (/[\p{L}\p{N}]/u.test(c)) {
      // Lower-casing can give two code units for one (the dotted capital I): each keeps the offset.
      for (const ch of c.toLowerCase()) {
        out.push(ch);
        at.push(i);
      }
    }
    i++;
  }
  return { letters: out.join(""), at };
}

/**
 * The quote matching of anchorPassages for callers with their own rules about what to keep (idea cards,
 * ideaCards.ts): where a quote sits in a text, without colours, length limits or the overlap rule.
 */
export function quoteMatcher(text: string): QuoteMatcher {
  const index = indexText(text);
  let loose: { letters: string; at: number[] } | null = null;
  return {
    findLoose(quote) {
      const needle = looseLetters(quote).letters;
      // A short run of letters could sit anywhere: the loose search is for whole sentences only.
      if (needle.length < 24) return [];
      loose ??= looseLetters(text);
      const found: Array<{ start: number; end: number }> = [];
      for (let p = loose.letters.indexOf(needle); p !== -1; p = loose.letters.indexOf(needle, p + 1)) {
        found.push({ start: loose.at[p], end: loose.at[p + needle.length - 1] + 1 });
      }
      return found;
    },
    find(quote, near) {
      const needle = normaliseForQuote(quote);
      if (!needle) return [];
      const found = index.occurrences(needle, 0, text.length).filter((c) => c.end > c.start);
      return near === undefined ? found : found.sort((a, b) => Math.abs(a.start - near) - Math.abs(b.start - near));
    },
    inFigure: (span) => index.figures.some((f) => intersects(f, span)),
    pageOf: (offset) => pageIn(index.pages, offset),
  };
}

function anchorItems(text: string, items: AnchorItem[]): AnchorResult {
  const { pages, figures, occurrences } = indexText(text);

  const isHeadingLine = (span: Span): boolean => {
    const lineStart = text.lastIndexOf("\n", span.start - 1) + 1;
    let lineEnd = text.indexOf("\n", span.end);
    if (lineEnd === -1) lineEnd = text.length;
    // Leading #s, emphasis and white space, and a section number ("2 ", "3.1. ") before the span.
    return /^[\s#*_]*(?:\d+(?:\.\d+)*\.?\s+[\s*_]*)?$/.test(text.slice(lineStart, span.start)) && /^[\s*_]*$/.test(text.slice(span.end, lineEnd));
  };

  const accepted: Array<AnchoredPassage> = [];
  const dropped: AnchorResult["dropped"] = [];

  items.forEach((item, index) => {
    const drop = (reason: DropReason) => dropped.push({ index, reason, quote: cut80(item.quote) });
    if (!isFocusColour(item.colour)) return drop("bad_colour");
    const needle = normaliseForQuote(item.quote);
    const shortHeading = item.colour === "purple" && needle.length >= 3 && needle.length < FOCUS_LIMITS.minQuote;
    if (needle.length < FOCUS_LIMITS.minQuote && !shortHeading) return drop("too_short");

    // Candidate spans, best region first.
    let candidates: Span[] = [];
    if (item.near !== undefined) {
      const near = item.near;
      candidates = occurrences(needle, 0, text.length).sort((a, b) => Math.abs(a.start - near) - Math.abs(b.start - near));
    } else {
      const page = item.page ?? null;
      if (page !== null && pages.length) {
        const range = (p: number) => pages.filter((r) => r.page === p);
        const here = range(page);
        const around = [...range(page - 1), ...here, ...range(page + 1)];
        for (const r of here) candidates.push(...occurrences(needle, r.start, r.end));
        if (around.length) {
          candidates.push(...occurrences(needle, Math.min(...around.map((r) => r.start)), Math.max(...around.map((r) => r.end))));
        }
      }
      candidates.push(...occurrences(needle, 0, text.length));
    }
    candidates = candidates.filter((c) => c.end > c.start);
    if (shortHeading) {
      candidates = candidates.filter(isHeadingLine);
      if (!candidates.length) return drop("too_short");
    } else if (item.colour === "purple") {
      // A heading quote prefers a heading line to the same words in the prose.
      candidates = [...candidates.filter(isHeadingLine), ...candidates.filter((c) => !isHeadingLine(c))];
    }
    if (!candidates.length) return drop("not_found");

    const free = (c: Span) => !accepted.some((a) => intersects(a, c));
    const clean = (c: Span) => c.end - c.start <= FOCUS_LIMITS.maxQuote && !figures.some((f) => intersects(f, c));
    const chosen = candidates.find((c) => free(c) && clean(c)) ?? candidates.find(free) ?? candidates[0];

    if (chosen.end - chosen.start > FOCUS_LIMITS.maxQuote) return drop("too_long");
    if (figures.some((f) => intersects(f, chosen))) return drop("in_figure");
    if (!free(chosen)) return drop("overlap");

    accepted.push({
      seq: 0,
      start: chosen.start,
      end: chosen.end,
      colour: item.colour,
      quote: text.slice(chosen.start, chosen.end),
      why: cleanWhy(item.why),
      page: pageIn(pages, chosen.start),
    });
  });

  accepted.sort((a, b) => a.start - b.start);
  accepted.forEach((a, i) => (a.seq = i));
  return { anchored: accepted, dropped, coverage: coverageOf(text, accepted) };
}

/** Non-purple highlighted characters as a share of the text. */
export function coverageOf(text: string, passages: Array<{ start: number; end: number; colour: string }>): number {
  if (!text.length) return 0;
  const covered = passages.filter((p) => p.colour !== "purple").reduce((n, p) => n + (p.end - p.start), 0);
  return covered / text.length;
}

/** Anchor a model's passages on the reader text (spec section 4.3). */
export function anchorPassages(text: string, passages: FocusPassageInput[]): AnchorResult {
  return anchorItems(
    text,
    passages.map((p) => ({ quote: p.quote, colour: p.colour, why: p.why, page: p.page ?? null }))
  );
}

/** Re-anchor stored passages on a changed text, using each old start as the position hint. */
export function reanchorPassages(text: string, prior: AnchoredPassage[]): AnchorResult {
  return anchorItems(
    text,
    prior.map((p) => ({ quote: p.quote, colour: p.colour, why: p.why, near: p.start }))
  );
}
