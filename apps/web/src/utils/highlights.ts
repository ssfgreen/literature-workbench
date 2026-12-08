// The owner's Zotero highlights, as /api/annotations serves them: colour meanings, the reconstructed
// document of one paper (nested under its Purple headings), grouping by colour, and the check whether
// a Blue follow-up (a citation to other work) is already in the library.
//
// Pure functions only (no React, no imports at run time), so that `npm test` can run them directly.
import type { PaperNode } from "../types";

export type ColourClass = "purple" | "yellow" | "green" | "red" | "blue" | "magenta" | "orange" | "grey";

export interface Annotation {
  key: string;
  paper_id: string;
  attachment_key: string;
  type: string;
  text: string | null;
  comment: string | null;
  colour_class: ColourClass;
  page_index: number | null;
  page_label: string | null;
  sort_index: string | null;
}

export interface OwnNote {
  key: string;
  markdown: string;
}

export interface ReadingState {
  read_depth: "unread" | "abstract_read" | "skimmed" | "deep_read";
  derived_from: string;
  annotation_count: number;
  note_count: number;
  comment_count: number;
  pages_spanned: number;
  override_tag: string | null;
}

export const COLOURS: Array<{ cls: ColourClass; hex: string; label: string; meaning: string }> = [
  { cls: "purple", hex: "#a28ae5", label: "Purple", meaning: "Section heading" },
  { cls: "yellow", hex: "#ffd400", label: "Yellow", meaning: "Important author claim" },
  { cls: "green", hex: "#5fb236", label: "Green", meaning: "Agree / quotable" },
  { cls: "red", hex: "#ff6666", label: "Red", meaning: "Disagree / sceptical" },
  { cls: "blue", hex: "#2ea8e5", label: "Blue", meaning: "Citation to other work" },
  { cls: "magenta", hex: "#e56eee", label: "Magenta", meaning: "Confusion / open question" },
  { cls: "orange", hex: "#f19837", label: "Orange", meaning: "Definition" },
  { cls: "grey", hex: "#aaaaaa", label: "Grey", meaning: "Methods" },
];

export const COLOUR_BY_CLASS = new Map(COLOURS.map((c) => [c.cls, c]));

/** The palette entry for a colour class; grey for anything unknown (a row written by a newer CLI, say). */
export function colourOf(cls: string | null | undefined): (typeof COLOURS)[number] {
  return COLOUR_BY_CLASS.get(cls as ColourClass) ?? COLOURS[COLOURS.length - 1];
}

export const READ_DEPTH_TEXT: Record<ReadingState["read_depth"], string> = {
  unread: "Unread in Zotero",
  abstract_read: "Abstract read",
  skimmed: "Skimmed",
  deep_read: "Deep read",
};

export function pageOf(a: Pick<Annotation, "page_label" | "page_index">): string | null {
  if (a.page_label) return a.page_label;
  if (a.page_index !== null && a.page_index !== undefined) return String(a.page_index + 1);
  return null;
}

const cmp = (a: string | null | undefined, b: string | null | undefined): number =>
  String(a ?? "") < String(b ?? "") ? -1 : String(a ?? "") > String(b ?? "") ? 1 : 0;

/** Document order: the paper's main PDF first, then any other attachment, each by Zotero's sort index. */
export function documentOrder(anns: Annotation[], mainAttachment?: string): Annotation[] {
  return [...anns].sort(
    (a, b) =>
      Number(b.attachment_key === mainAttachment) - Number(a.attachment_key === mainAttachment) ||
      cmp(a.attachment_key, b.attachment_key) ||
      cmp(a.sort_index, b.sort_index) ||
      cmp(a.key, b.key)
  );
}

export interface Section {
  /** The Purple highlight that opens the section; null for what comes before the first one. */
  heading: Annotation | null;
  items: Annotation[];
}

/**
 * The reconstructed document: annotations in document order, each Purple highlight opening a section
 * that holds the highlights after it. `visible` filters the non-heading items by colour (headings stay,
 * so the structure is kept); sections left empty by the filter are dropped.
 */
export function buildSections(anns: Annotation[], mainAttachment?: string, visible?: Set<ColourClass>): Section[] {
  const sections: Section[] = [{ heading: null, items: [] }];
  let attachment: string | null = null;
  for (const a of documentOrder(anns, mainAttachment)) {
    // A heading does not carry over to another attachment.
    if (attachment !== null && a.attachment_key !== attachment && sections[sections.length - 1].heading) {
      sections.push({ heading: null, items: [] });
    }
    attachment = a.attachment_key;
    if (a.colour_class === "purple" && a.text) {
      sections.push({ heading: a, items: [] });
      continue;
    }
    if (visible && !visible.has(colourOf(a.colour_class).cls)) continue;
    sections[sections.length - 1].items.push(a);
  }
  return sections.filter((s) => s.items.length > 0 || (s.heading && (!visible || visible.has("purple"))));
}

/** Grouped by colour, in palette order, each group in document order. */
export function groupByColour(anns: Annotation[], mainAttachment?: string, visible?: Set<ColourClass>): Array<{ cls: ColourClass; items: Annotation[] }> {
  const ordered = documentOrder(anns, mainAttachment);
  return COLOURS.filter((c) => !visible || visible.has(c.cls))
    .map((c) => ({ cls: c.cls, items: ordered.filter((a) => colourOf(a.colour_class).cls === c.cls) }))
    .filter((g) => g.items.length > 0);
}

export function colourCounts(anns: Annotation[]): Map<ColourClass, number> {
  const m = new Map<ColourClass, number>(COLOURS.map((c) => [c.cls, 0]));
  for (const a of anns) m.set(colourOf(a.colour_class).cls, (m.get(colourOf(a.colour_class).cls) ?? 0) + 1);
  return m;
}

// ---------------------------------------------------------------------------------------------
// Blue follow-ups: is the cited work in the library?
// ---------------------------------------------------------------------------------------------

/**
 * in_library / candidate: matched by DOI, arXiv id or a quoted title (the only matches certain enough to
 * claim). likely: exactly one work by that first author in that year. ambiguous: several such works.
 */
export type FollowUpStatus = "in_library" | "candidate" | "likely" | "ambiguous" | "missing";

export interface FollowUpMatch {
  status: FollowUpStatus;
  /** Matching works, best first (catalogue works before candidates). */
  ids: string[];
  /** How the match was made. */
  by?: "doi" | "arxiv" | "author_year" | "title";
}

const fold = (s: string): string =>
  s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();

const normTitle = (s: string): string => fold(s).replace(/[^a-z0-9]+/g, " ").trim();

function surnameOf(author: string): string {
  const a = author.trim();
  if (a.includes(",")) return fold(a.split(",")[0].trim());
  const parts = a.split(/\s+/);
  return fold(parts[parts.length - 1] ?? "");
}

/** "Smith (2020)", "Smith et al., 2020", "Smith & Jones 2020", "Smith and Jones (2020a)", "(Smith, 2020; Lee 2019)". */
export function authorYearCitations(text: string): Array<{ surname: string; year: number }> {
  const out: Array<{ surname: string; year: number }> = [];
  const re = /([A-ZÀ-ſ][\p{L}'’-]+)(?:\s+(?:et\s+al\.?|(?:and|&)\s+[A-ZÀ-ſ][\p{L}'’-]+))?,?\s*\(?((?:19|20)\d{2})[a-z]?\)?/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) out.push({ surname: fold(m[1]), year: Number(m[2]) });
  return out;
}

export interface FollowUpIndex {
  byDoi: Map<string, PaperNode[]>;
  byArxiv: Map<string, PaperNode[]>;
  bySurnameYear: Map<string, PaperNode[]>;
  titles: Array<{ title: string; node: PaperNode }>;
}

const push = <K, V>(m: Map<K, V[]>, k: K, v: V) => (m.get(k) ?? m.set(k, []).get(k)!).push(v);

export function buildFollowUpIndex(nodes: Iterable<PaperNode>): FollowUpIndex {
  const idx: FollowUpIndex = { byDoi: new Map(), byArxiv: new Map(), bySurnameYear: new Map(), titles: [] };
  for (const n of nodes) {
    if (n.doi) push(idx.byDoi, n.doi.toLowerCase(), n);
    if (n.arxiv_id) push(idx.byArxiv, n.arxiv_id.toLowerCase().replace(/v\d+$/, ""), n);
    if (n.year && n.authors?.length) {
      // First author only: "Smith (2020)" and "Smith et al. 2020" cite by the first author.
      push(idx.bySurnameYear, `${surnameOf(n.authors[0])}|${n.year}`, n);
    }
    const t = normTitle(n.title ?? "");
    if (t.split(" ").length >= 4) idx.titles.push({ title: t, node: n });
  }
  return idx;
}

/**
 * Whether the work a Blue annotation cites is held. A DOI, arXiv id or a title quoted in the highlight
 * or its comment is a match that can claim "in library" (or "in Screening" for a candidate). First author
 * and year alone only says "likely" (one work) or "ambiguous" (several); common surnames make it weak.
 * `isLibrary` says whether a node is a catalogue work (stage 3+) rather than a screening candidate.
 */
export function matchFollowUp(a: Pick<Annotation, "text" | "comment">, idx: FollowUpIndex, isLibrary: (n: PaperNode) => boolean): FollowUpMatch {
  const text = `${a.text ?? ""}\n${a.comment ?? ""}`;
  const unique = (nodes: PaperNode[]) => {
    const u = [...new Map(nodes.map((n) => [n.id, n])).values()];
    u.sort((x, y) => Number(isLibrary(y)) - Number(isLibrary(x)) || cmp(x.id, y.id));
    return u;
  };
  const certain = (nodes: PaperNode[], by: FollowUpMatch["by"]): FollowUpMatch | null => {
    const u = unique(nodes);
    if (!u.length) return null;
    return { status: isLibrary(u[0]) ? "in_library" : "candidate", ids: u.map((n) => n.id), by };
  };
  const dois = [...text.matchAll(/\b10\.\d{4,9}\/[^\s"'<>)\]]+/gi)].map((m) => m[0].replace(/[.,;:]+$/, "").toLowerCase());
  const byDoi = certain(dois.flatMap((d) => idx.byDoi.get(d) ?? []), "doi");
  if (byDoi) return byDoi;
  const arxiv = [...text.matchAll(/\b(?:arxiv:\s*)?(\d{4}\.\d{4,5})(?:v\d+)?\b/gi)].map((m) => m[1].toLowerCase());
  const byArxiv = certain(arxiv.flatMap((x) => idx.byArxiv.get(x) ?? []), "arxiv");
  if (byArxiv) return byArxiv;
  const t = ` ${normTitle(text)} `;
  const byTitle = certain(idx.titles.filter((x) => t.includes(` ${x.title} `)).map((x) => x.node), "title");
  if (byTitle) return byTitle;
  const byAuthor = unique(authorYearCitations(text).flatMap((c) => idx.bySurnameYear.get(`${c.surname}|${c.year}`) ?? []));
  if (byAuthor.length === 1) return { status: "likely", ids: [byAuthor[0].id], by: "author_year" };
  if (byAuthor.length > 1) return { status: "ambiguous", ids: byAuthor.map((n) => n.id), by: "author_year" };
  return { status: "missing", ids: [] };
}
