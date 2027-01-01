// The Highlights part of a paper's note: the owner's highlights that carry a comment, on the abstract and
// on the full text, grouped by what the colour means (Framing, Claim, ...) and not by where they are in
// the paper. It is always worked out from the highlights themselves and never written into the note's own
// text, so it cannot overwrite what the owner typed, and it follows every edit and removal.
//
// Pure functions only (no React), so that `npm test` can run them directly.
import { PALETTE } from "@lit-workbench/core/highlights";
import type { AbstractHighlight } from "./abstractHighlights.ts";
import type { PaperMark } from "./paperMarks.ts";

export interface NotedHighlight {
  id: string;
  /** Where the passage is: what a click on it has to open. */
  source: "abstract" | "text";
  quote: string;
  comment: string;
  /** The full text's page; none for the abstract. */
  page?: number;
}

export interface NotedGroup {
  cls: string;
  label: string;
  items: NotedHighlight[];
}

/** The commented highlights by type, in the palette's reading order; within a type, the abstract's first, then by page. */
export function notedGroups(abstract: readonly AbstractHighlight[], text: readonly PaperMark[]): NotedGroup[] {
  const groups = new Map<string, NotedGroup>(PALETTE.map((p) => [p.cls, { cls: p.cls, label: p.label, items: [] }]));
  // A colour this version does not know reads as grey, as it is drawn.
  const into = (cls: string) => (groups.get(cls) ?? groups.get("grey")!).items;
  for (const h of [...abstract].sort((a, b) => a.start - b.start || a.end - b.end))
    if (h.comment?.trim()) into(h.colour).push({ id: h.id, source: "abstract", quote: h.quote, comment: h.comment.trim() });
  for (const m of [...text].sort((a, b) => a.page - b.page))
    if (m.comment?.trim()) into(m.color).push({ id: m.id, source: "text", quote: m.quote, comment: m.comment.trim(), page: m.page });
  return [...groups.values()].filter((g) => g.items.length > 0);
}

/** "p. 3", or "Abstract". */
export const placeOf = (h: NotedHighlight): string => (h.source === "abstract" ? "Abstract" : `p. ${h.page}`);

/** The address that opens a paper at one of its highlights. */
export function highlightUrl(base: string, paperId: string, h: Pick<NotedHighlight, "id" | "source">): string {
  const sp = new URLSearchParams({ tab: "paper", paper: paperId });
  if (h.source === "text") sp.set("reader", "1");
  sp.set("mark", h.id);
  return `${base}?${sp.toString()}`;
}

/** A paper's own words are text, whatever Markdown they would make. */
const literal = (s: string): string =>
  s
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\\`*_[\]<>]/g, "\\$&")
    .replace(/^(#{1,6}|[-+])(?=\s)/, "\\$1")
    .replace(/^(\d+)([.)])(?=\s)/, "$1\\$2");

/** The same section as Markdown. `urlOf` gives a passage's address, or null when the paper has none. */
export function notedMarkdown(groups: readonly NotedGroup[], urlOf: (h: NotedHighlight) => string | null): string {
  const out = ["# Highlights"];
  for (const g of groups) {
    out.push(`## ${g.label}`);
    for (const h of g.items) {
      const url = urlOf(h);
      out.push(`> ${literal(h.quote)} (${url ? `[${placeOf(h)}](${url})` : placeOf(h)})`);
      // The comment is the owner's own Markdown; its further lines stay inside the bullet.
      out.push(`* ${h.comment.replace(/\r?\n/g, "\n  ")}`);
    }
  }
  return `${out.join("\n\n")}\n`;
}
