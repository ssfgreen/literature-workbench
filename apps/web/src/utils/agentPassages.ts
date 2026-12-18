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

/** Pages to try for a piece on page `hint` of `n`: that page, the ones either side, then the rest. */
export function pageOrder(hint: number | null, n: number): number[] {
  const all = Array.from({ length: n }, (_, i) => i + 1);
  if (!hint || hint < 1 || hint > n) return all;
  const near = [hint, hint - 1, hint + 1].filter((p) => p >= 1 && p <= n);
  return [...near, ...all.filter((p) => !near.includes(p))];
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
    passagePieces(h, opts.body).forEach((piece, k) => {
      const tries = anchorsFor(piece.text).map((a) => ({ a, from: squash(a.from), to: a.to ? squash(a.to) : "" }));
      for (const p of pageOrder(piece.page, pages.length)) {
        const items = pages[p - 1];
        const flat = squashed[p - 1];
        if (!items || !flat) continue;
        for (const { a, from, to } of tries) {
          // A cheap test first: the words must be on the page before their place is worked out.
          if (!flat.includes(from) || (to && !flat.includes(to))) continue;
          if (!findRange(items, a)) continue;
          highlights.push({ id: agentId(h.seq, k), page: p, from: a.from, ...(a.to ? { to: a.to } : {}), colour: opts.colourOf(h), label: opts.labelOf?.(h) });
          pieces++;
          return;
        }
      }
    });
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
    if (words.length >= 30 && (whole.includes(words) || (words.includes(whole) && words.length < whole.length * 1.3))) {
      drop.add(i);
      covered += Math.min(words.length, whole.length);
    } else if (drop.size) break;
  }
  if (covered < whole.length * 0.6) return blocks;
  if (heading >= 0) drop.add(heading);
  return blocks.filter((_, i) => !drop.has(i));
}
