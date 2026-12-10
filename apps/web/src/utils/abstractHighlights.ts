// Highlights on abstracts made in the viewer (/api/abstract-highlights): the palette as it is offered
// on an abstract, re-anchoring a highlight on an abstract whose text has changed, and the segments an
// abstract is drawn in. Same colours and meanings as the owner's Zotero annotations (highlights.ts), so the
// two can be read and exported side by side.
//
// Pure functions only (no React), so that `npm test` can run them directly. Hex values are Zotero's own,
// from @lit-workbench/core/highlights.
import { ZOTERO_HEX } from "@lit-workbench/core/highlights";
import type { ColourClass } from "./highlights";

export interface AbstractHighlight {
  /** Made by the viewer (random), so a highlight shows before the server has it. */
  id: string;
  paper_id: string;
  /** Character range of the abstract, [start, end). */
  start: number;
  end: number;
  /** The text the range covered when the highlight was made. */
  quote: string;
  colour: ColourClass;
  comment?: string;
  /** Where it stands in Zotero (set by the server; absent in browser mode). */
  zotero?: ZoteroState;
  created_at: string;
  updated_at: string;
}

export type ZoteroState = {
  state: "pending" | "synced" | "no_pdf" | "wrong_pdf" | "pdf_unavailable" | "not_found" | "changed_in_zotero" | "failed";
  page?: number;
};

/** One line on where a highlight stands in Zotero. */
export function zoteroText(z: ZoteroState | undefined): string | null {
  if (!z) return null;
  switch (z.state) {
    case "synced":
      return z.page ? `In Zotero, on page ${z.page} of the PDF` : "In Zotero";
    case "pending":
      return "Goes to Zotero at the next Zotero sync";
    case "no_pdf":
      return "Not in Zotero yet: the paper has no PDF in Zotero";
    case "wrong_pdf":
      return "Not in Zotero: the paper's PDF is marked as a different work";
    case "pdf_unavailable":
      return "Not in Zotero yet: the PDF is not in Zotero's cloud storage";
    case "not_found":
      return "Not in Zotero: this text was not found in the PDF";
    case "changed_in_zotero":
      return "Changed in Zotero since, so left as it is there";
    case "failed":
      return "Not in Zotero: the last Zotero sync could not add it";
  }
}

export interface PaletteEntry {
  cls: ColourClass;
  hex: string;
  /** The number key that applies it. */
  key: string;
  /** One character drawn at the start of each highlight, so colour is never the only cue. */
  chip: string;
  label: string;
  meaning: string;
  /** A second cue for the colours that are easiest to confuse. */
  underline?: "wavy" | "dotted" | "dashed";
  /** Open the comment box as soon as a highlight of this colour is made. */
  askComment?: boolean;
}

/** In Zotero 7's palette order, which is also the number key order. Hex values are Zotero's own. */
export const ABSTRACT_PALETTE: PaletteEntry[] = [
  { cls: "yellow", hex: ZOTERO_HEX.yellow, key: "1", chip: "C", label: "Claim", meaning: "Central claim or result to remember" },
  { cls: "red", hex: ZOTERO_HEX.red, key: "2", chip: "!", label: "Issue", meaning: "Disagree, sceptical or debunked", underline: "wavy" },
  { cls: "green", hex: ZOTERO_HEX.green, key: "3", chip: "R", label: "Relevant", meaning: "Agree and relevant to my work; quotable" },
  { cls: "blue", hex: ZOTERO_HEX.blue, key: "4", chip: "L", label: "Link", meaning: "Cited or connected work: say which", askComment: true },
  { cls: "purple", hex: ZOTERO_HEX.purple, key: "5", chip: "H", label: "Heading", meaning: "Section or structured abstract label" },
  { cls: "magenta", hex: ZOTERO_HEX.magenta, key: "6", chip: "?", label: "Confused", meaning: "Not understood, an open question, or its answer", underline: "dotted" },
  { cls: "orange", hex: ZOTERO_HEX.orange, key: "7", chip: "D", label: "Definition", meaning: "The author defines a key term" },
  { cls: "grey", hex: ZOTERO_HEX.grey, key: "8", chip: "M", label: "Methods", meaning: "Design, sample, measures, analysis", underline: "dashed" },
];

export const PALETTE_BY_CLASS = new Map(ABSTRACT_PALETTE.map((p) => [p.cls, p]));
export const PALETTE_BY_KEY = new Map(ABSTRACT_PALETTE.map((p) => [p.key, p]));

export function paletteOf(cls: string): PaletteEntry {
  return PALETTE_BY_CLASS.get(cls as ColourClass) ?? ABSTRACT_PALETTE[ABSTRACT_PALETTE.length - 1];
}

export function labelOf(h: Pick<AbstractHighlight, "colour">): string {
  return paletteOf(h.colour).label;
}

/** The longest selection that can be highlighted (the server's limit on a quote). */
export const MAX_QUOTE = 8000;
export const MAX_COMMENT = 4000;

export interface Anchored {
  h: AbstractHighlight;
  start: number;
  end: number;
}

/**
 * Where each highlight sits in `text`. A highlight whose range still holds its quote stays put; one
 * whose quote has moved (the abstract was corrected or re-fetched) goes to the occurrence nearest its
 * old start; one whose quote is gone is returned in `detached`, so it is listed rather than lost.
 */
export function anchor(text: string, highlights: AbstractHighlight[]): { anchored: Anchored[]; detached: AbstractHighlight[] } {
  const anchored: Anchored[] = [];
  const detached: AbstractHighlight[] = [];
  for (const h of highlights) {
    if (h.end <= text.length && text.slice(h.start, h.end) === h.quote) {
      anchored.push({ h, start: h.start, end: h.end });
      continue;
    }
    let best = -1;
    for (let i = text.indexOf(h.quote); i !== -1; i = text.indexOf(h.quote, i + 1)) {
      if (best === -1 || Math.abs(i - h.start) < Math.abs(best - h.start)) best = i;
    }
    if (best === -1) detached.push(h);
    else anchored.push({ h, start: best, end: best + h.quote.length });
  }
  anchored.sort((a, b) => a.start - b.start || a.end - b.end || a.h.created_at.localeCompare(b.h.created_at) || a.h.id.localeCompare(b.h.id));
  return { anchored, detached };
}

export interface Segment {
  start: number;
  end: number;
  text: string;
  /** The highlight drawn over this stretch: the most recently made of those covering it. */
  top?: AbstractHighlight;
  /** Every highlight covering this stretch, oldest first. */
  covering: AbstractHighlight[];
  /** True on the first stretch where `top` is drawn: its chip goes here. */
  first: boolean;
}

const newer = (a: AbstractHighlight, b: AbstractHighlight) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id);

/** Cut `text` at every highlight boundary. Overlaps are allowed: the newest highlight is drawn on top. */
export function segments(text: string, anchored: Anchored[]): Segment[] {
  const cuts = new Set<number>([0, text.length]);
  for (const a of anchored) {
    cuts.add(Math.max(0, Math.min(text.length, a.start)));
    cuts.add(Math.max(0, Math.min(text.length, a.end)));
  }
  const points = [...cuts].sort((x, y) => x - y);
  const seen = new Set<string>();
  const out: Segment[] = [];
  for (let i = 0; i < points.length - 1; i++) {
    const s = points[i];
    const e = points[i + 1];
    if (e <= s) continue;
    const covering = anchored.filter((a) => a.start <= s && a.end >= e).map((a) => a.h).sort(newer);
    const top = covering[covering.length - 1];
    const first = Boolean(top && !seen.has(top.id));
    if (top) seen.add(top.id);
    out.push({ start: s, end: e, text: text.slice(s, e), top, covering, first });
  }
  return out;
}

/** Trim a selected range so it neither starts nor ends on white space. Null when nothing is left. */
export function trimRange(text: string, start: number, end: number): { start: number; end: number } | null {
  let s = Math.max(0, Math.min(start, end));
  let e = Math.min(text.length, Math.max(start, end));
  while (s < e && /\s/.test(text[s])) s++;
  while (e > s && /\s/.test(text[e - 1])) e--;
  return e > s ? { start: s, end: e } : null;
}

/** A random id the API accepts (/^[a-z0-9-]{8,64}$/). */
export function newHighlightId(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `h-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** The highlights of one paper as Markdown, in abstract order, in the shape Zotero exports annotations. */
export function toMarkdown(text: string, highlights: AbstractHighlight[]): string {
  const { anchored, detached } = anchor(text, highlights);
  const line = (h: AbstractHighlight) =>
    `- **${labelOf(h)}**: "${h.quote.replace(/\s+/g, " ")}"${h.comment ? `\n  - ${h.comment.replace(/\n+/g, " ")}` : ""}`;
  return [...anchored.map((a) => a.h), ...detached].map(line).join("\n");
}
