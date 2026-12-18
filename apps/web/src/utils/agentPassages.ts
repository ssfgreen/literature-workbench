// Focus reading in the PDF reader: the agent's passages (agent_highlights, quoted from the paper's
// reader text) placed on the PDF's own text as PdfPane highlights, by their words.
//
// A passage carries its page, from the page markers of the text it was quoted from. The PDF in Zotero
// may be another version of the paper, or break pages elsewhere, so a passage not on its page is
// looked for on the pages either side and then on every page. A long passage that is not found whole
// (a column or page break inside it, a running head in the middle) is placed by its first and last
// words, and failing that by its first words alone. A passage crossing a page marker is placed as one
// piece per page.
//
// The result only ever goes to PdfPane as read-only highlights: nothing here writes paper_marks,
// abstract_highlights or Zotero.
import { pageAt } from "@lit-workbench/core/focusReading";
import { findRange, squash, type Anchor, type PdfTextItem } from "./learnAnchors.ts";
import type { TextBlock } from "./learnText.ts";
import type { FocusHighlight } from "./readerBlocks.ts";

/** A highlight for PdfPane (the same shape as its PdfHighlight). */
export interface PlacedHighlight extends Anchor {
  id: string;
  colour: string;
}

/** The id of a passage's first piece; later pieces of the same passage add ":1", ":2". */
export const agentId = (seq: number, piece = 0): string => (piece ? `agent:${seq}:${piece}` : `agent:${seq}`);

/** The passage's seq from a highlight id made by agentId, or null for any other id. */
export function seqOfAgentId(id: string): number | null {
  const m = /^agent:(\d+)(?::\d+)?$/.exec(id);
  return m ? Number(m[1]) : null;
}

const PAGE_MARK = /<!--\s*page\s+(\d+)[^>]*-->/gi;

/** Reader text markup that is not the paper's words: comments, tags, link targets, figure lines. */
export function plainQuote(s: string): string {
  return s
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/?[a-zA-Z][a-zA-Z0-9]*(?:\s[^<>\n]{0,200})?\/?>/g, " ")
    .replace(/\]\([^)\s]*\)/g, "]")
    .replace(/\s+/g, " ")
    .trim();
}

/** The passage cut at the page markers inside it, each piece with the page it is on. */
export function passagePieces(h: Pick<FocusHighlight, "quote" | "page" | "start">, body?: string): Array<{ page: number | null; text: string }> {
  const first = h.page ?? (body ? pageAt(body, h.start) : null);
  const out: Array<{ page: number | null; text: string }> = [];
  let page = first;
  let last = 0;
  for (const m of h.quote.matchAll(PAGE_MARK)) {
    out.push({ page, text: h.quote.slice(last, m.index) });
    page = Number(m[1]);
    last = (m.index ?? 0) + m[0].length;
  }
  out.push({ page, text: h.quote.slice(last) });
  return out.map((p) => ({ page: p.page, text: plainQuote(p.text) })).filter((p) => squash(p.text).length >= 3);
}

/** Words from the start (or the end) of a text, at least `min` letters and digits of them. */
function wordsFrom(text: string, min: number, fromEnd: boolean): string {
  const words = text.split(" ");
  if (fromEnd) words.reverse();
  const got: string[] = [];
  let n = 0;
  for (const w of words) {
    got.push(w);
    n += squash(w).length;
    if (n >= min) break;
  }
  if (fromEnd) got.reverse();
  return got.join(" ");
}

/** Letters and digits at each end used when a passage is not found whole. */
export const END_WORDS = 40;

/** The ways to look for a piece, best first: whole, by its first and last words, by its first words. */
export function anchorsFor(text: string): Array<Pick<Anchor, "from" | "to">> {
  const out: Array<Pick<Anchor, "from" | "to">> = [{ from: text }];
  if (squash(text).length > END_WORDS * 2) {
    const head = wordsFrom(text, END_WORDS, false);
    const tail = wordsFrom(text, END_WORDS, true);
    out.push({ from: head, to: tail }, { from: head });
  }
  return out;
}

/** Letters and digits a piece needs before it is looked for beyond its own page and the ones beside it. */
export const MIN_ROAM = 30;

/**
 * Pages to try for a piece on page `hint` of `n`: that page, the ones either side, then the rest. With
 * `near` only, the rest are left out (a short piece, a heading say, would be found by chance elsewhere).
 */
export function pageOrder(hint: number | null, n: number, nearOnly = false): number[] {
  const all = Array.from({ length: n }, (_, i) => i + 1);
  if (!hint || hint < 1 || hint > n) return all;
  const near = [hint, hint - 1, hint + 1].filter((p) => p >= 1 && p <= n);
  return nearOnly ? near : [...near, ...all.filter((p) => !near.includes(p))];
}

export interface Placement {
  highlights: PlacedHighlight[];
  /** Passages with at least one piece placed. */
  placed: number;
  total: number;
  /** Seqs of the passages not placed (so far, when not every page is read yet). */
  missing: number[];
}

/**
 * Places the passages on the PDF's pages. `pages[i]` is page i + 1's text items, or undefined while
 * it is not read yet. `colourOf` gives a passage's CSS colour and `labelOf` its name.
 */
export function placePassages(
  passages: FocusHighlight[],
  pages: ReadonlyArray<PdfTextItem[] | undefined>,
  opts: { body?: string; colourOf: (h: FocusHighlight) => string; labelOf?: (h: FocusHighlight) => string },
): Placement {
  const squashed = pages.map((items) => (items ? squash(items.map((it) => it.str).join("")) : null));
  const highlights: PlacedHighlight[] = [];
  const missing: number[] = [];
  let placed = 0;
  for (const h of passages) {
    let pieces = 0;
    const add = (page: number, a: Pick<Anchor, "from" | "to">) => {
      highlights.push({ id: agentId(h.seq, pieces), page, from: a.from, ...(a.to ? { to: a.to } : {}), colour: opts.colourOf(h), label: opts.labelOf?.(h) });
      pieces++;
    };
    const found = (p: number, a: Pick<Anchor, "from" | "to">) => {
      const items = pages[p - 1];
      const flat = squashed[p - 1];
      if (!items || !flat) return false;
      // A cheap test first: the words must be on the page before their place is worked out.
      if (!flat.includes(squash(a.from)) || (a.to && !flat.includes(squash(a.to)))) return false;
      return !!findRange(items, a);
    };
    for (const piece of passagePieces(h, opts.body)) {
      const tries = anchorsFor(piece.text);
      const order = pageOrder(piece.page, pages.length, squash(piece.text).length < MIN_ROAM);
      search: for (const p of order) {
        for (const [t, a] of tries.entries()) {
          if (!found(p, a)) continue;
          add(p, a);
          // Found by its first words alone: the rest may run on to the next page (a page break the
          // reader text puts elsewhere), so its last words are looked for there.
          const tail = tries[1]?.to;
          if (t === 2 && tail && found(p + 1, { from: tail })) add(p + 1, { from: tail });
          break search;
        }
      }
    }
    if (pieces) placed++;
    else missing.push(h.seq);
  }
  return { highlights, placed, total: passages.length, missing };
}

/**
 * The paper's text without its abstract at the start, when the owner's highlighted abstract is shown
 * above it. Only when the text clearly starts with the abstract: blocks on the first two pages whose
 * words are all in the abstract (an "Abstract" heading with them), together most of the abstract.
 * Otherwise the text is left whole.
 */
export function dropLeadingAbstract<T extends Pick<TextBlock, "kind" | "page" | "segments">>(blocks: T[], abstract: string): T[] {
  const whole = squash(abstract);
  if (whole.length < 80) return blocks;
  const drop = new Set<number>();
  // A paragraph that is the abstract and then more (keywords, the first lines of the introduction
  // run into it): only the abstract is left out, the rest is kept.
  const trim = new Map<number, T>();
  let covered = 0;
  let heading = -1;
  for (let i = 0; i < blocks.length && i < 60; i++) {
    const b = blocks[i];
    if (b.page > 2) break;
    const t = squash(b.segments.map((s) => s.text).join(""));
    if (b.kind === "heading" && t === "abstract") {
      heading = i;
      continue;
    }
    if (b.kind !== "paragraph") continue;
    const words = t.replace(/^abstract/, "");
    if (words.length >= 30 && (whole.includes(words) || (words.endsWith(whole) && words.length - whole.length <= 12))) {
      // Part of the abstract, or all of it after a word such as "Summary".
      drop.add(i);
      covered += Math.min(words.length, whole.length);
    } else if (words.startsWith(whole) && words.length < whole.length * 1.3) {
      const segments = segmentsAfter(b.segments, t.length - words.length + whole.length);
      const left = new Set(segments.flatMap((s) => s.marks));
      const starts = (b as { starts?: string[] }).starts;
      trim.set(i, { ...b, segments, ...(starts ? { starts: starts.filter((id) => left.has(id)) } : {}) });
      covered += whole.length;
      break;
    } else if (drop.size) break;
  }
  if (covered < whole.length * 0.6) return blocks;
  if (heading >= 0) drop.add(heading);
  return blocks.flatMap((b, i) => (drop.has(i) ? [] : [trim.get(i) ?? b]));
}

/** The segments after their first `letters` letters and digits, without the space that starts them. */
function segmentsAfter<S extends { text: string }>(segments: S[], letters: number): S[] {
  const out: S[] = [];
  let left = letters;
  for (const s of segments) {
    if (left <= 0) {
      out.push(s);
      continue;
    }
    let cut = 0;
    while (cut < s.text.length && left > 0) {
      left -= squash(s.text[cut]).length;
      cut++;
    }
    if (cut < s.text.length) out.push({ ...s, text: s.text.slice(cut) });
  }
  // The full stop that ends the abstract, and the space after it, go with it.
  while (out.length) {
    const text = out[0].text.replace(/^[.,;:!?\s]+/, "");
    if (text) {
      out[0] = { ...out[0], text };
      break;
    }
    out.shift();
  }
  return out;
}
