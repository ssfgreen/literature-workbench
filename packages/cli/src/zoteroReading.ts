// The Zotero-anchored reading loop: the owner's annotations and child notes, and the read depth
// derived from them.
//
// Zotero is the single reader and the single source of truth for read depth. `lit zotero sync` copies
// every annotation on every attachment (PDF, EPUB, snapshot) of each catalogue paper, and every child
// note of its parent item, into data/zotero_annotations.jsonl and data/zotero_notes.jsonl (tables
// zotero_annotations and zotero_notes, kept in step by `lit db pull` / `lit db push`). It reads only
// what changed since the annotation watermark (zoteroSyncState.ts), with `since=`, and removes what
// `/deleted?since=` lists.
//
// Read depth is then derived for every paper from that copy (deriveReadingState below), written to
// data/paper_reading_state.jsonl, and mapped onto papers.read_depth (paperReadDepthFor). It is NOT
// monotonic: it follows Zotero, so a manual mark that Zotero does not back is reset.
import fs from "node:fs";
import path from "node:path";
import { PATHS } from "./config.ts";
import { readJsonl, writeJsonl } from "./store.ts";
import type { Paper, ReadDepth } from "./schema.ts";
import { htmlToMarkdown, parseHtml, textContent, type HtmlNode } from "./htmlToMarkdown.ts";
import {
  fetchAllZoteroParallel,
  fetchZoteroChildren,
  fetchZoteroItemsByKeys,
  getZoteroHeaders,
  minLibraryVersion,
  zoteroApiBase,
  ZoteroNotFoundError,
  ZoteroUnavailableError,
  type ZoteroApiItem,
} from "./zotero.ts";
import { sleep } from "./apis/http.ts";
import { readZoteroAnnotationState, writeZoteroAnnotationState } from "./zoteroSyncState.ts";
import { loadLitConfig, type LitConfig } from "./litConfig.ts";

// ---------------------------------------------------------------------------------------------
// Colours
// ---------------------------------------------------------------------------------------------

export type ColourClass = "purple" | "yellow" | "green" | "red" | "blue" | "magenta" | "orange" | "grey";

/** Zotero's eight annotation colours and what the owner uses each for. */
export const PALETTE: Array<{ cls: ColourClass; hex: string; meaning: string }> = [
  { cls: "purple", hex: "#a28ae5", meaning: "section heading" },
  { cls: "yellow", hex: "#ffd400", meaning: "important author claim" },
  { cls: "green", hex: "#5fb236", meaning: "agree / quotable" },
  { cls: "red", hex: "#ff6666", meaning: "disagree / sceptical" },
  { cls: "blue", hex: "#2ea8e5", meaning: "citation to other work" },
  { cls: "magenta", hex: "#e56eee", meaning: "confusion / open question" },
  { cls: "orange", hex: "#f19837", meaning: "definition" },
  { cls: "grey", hex: "#aaaaaa", meaning: "other" },
];

export const COLOUR_ORDER: ColourClass[] = PALETTE.map((p) => p.cls);

export function effectivePalette(config: LitConfig = loadLitConfig()): Array<{ cls: ColourClass; hex: string; meaning: string }> {
  const overrides = config.zotero?.highlight_palette;
  if (!overrides) return PALETTE;
  return PALETTE.map((p) => {
    const ov = overrides[p.cls];
    if (!ov) return p;
    return {
      cls: p.cls,
      hex: ov.hex ?? p.hex,
      meaning: ov.label ?? p.meaning,
    };
  });
}

function hexToRgb(hex: string): [number, number, number] | null {
  let h = hex.trim().replace(/^#/, "").toLowerCase();
  if (/^[0-9a-f]{3}$/.test(h)) h = h.split("").map((c) => c + c).join("");
  if (/^[0-9a-f]{8}$/.test(h)) h = h.slice(0, 6);
  if (!/^[0-9a-f]{6}$/.test(h)) return null;
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function hueSat(rgb: [number, number, number]): { h: number; s: number; l: number } {
  const [r, g, b] = rgb.map((v) => v / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return { h: 0, s: 0, l };
  const s = d / (1 - Math.abs(2 * l - 1));
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h *= 60;
  if (h < 0) h += 360;
  return { h, s, l };
}

/**
 * The palette colour nearest to `hex`. Nearest by hue (the way the colours are told apart by eye):
 * a washed-out colour (low saturation, or nearly black or white) is grey; anything else takes the
 * chromatic palette colour with the closest hue. Grey also when the colour cannot be read.
 */
export function colourClassOf(hex: string | null | undefined, config?: LitConfig): ColourClass {
  const rgb = hex ? hexToRgb(hex) : null;
  if (!rgb) return "grey";
  const { h, s, l } = hueSat(rgb);
  if (s < 0.2 || l < 0.08 || l > 0.95) return "grey";
  const palette = effectivePalette(config);
  let best: ColourClass = "grey";
  let bestD = Infinity;
  for (const p of palette) {
    if (p.cls === "grey") continue;
    const pRgb = hexToRgb(p.hex);
    if (!pRgb) continue;
    const ph = hueSat(pRgb).h;
    const d = Math.min(Math.abs(h - ph), 360 - Math.abs(h - ph));
    if (d < bestD) {
      bestD = d;
      best = p.cls;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------------------------

export interface ZoteroAnnotation {
  key: string;
  paper_id: string;
  attachment_key: string;
  type: string;
  text: string | null;
  comment: string | null;
  color: string | null;
  colour_class: ColourClass;
  /** 0-based page from Zotero; null for EPUB and snapshot annotations. */
  page_index: number | null;
  page_label: string | null;
  sort_index: string | null;
  date_modified: string | null;
  version: number;
  /** Made by `lit zotero push-highlights` from a highlight on the abstract in the viewer (tag lit-abstract). */
  from_abstract?: boolean;
}

export interface ZoteroNote {
  key: string;
  paper_id: string;
  html: string;
  markdown: string;
  /** Made by Zotero's "Add Note from Annotations": quoted highlights only, not the owner's own note. */
  is_generated_from_annotations: boolean;
  date_modified: string | null;
  version: number;
}

export type ZoteroReadDepth = "unread" | "abstract_read" | "skimmed" | "deep_read";

export interface PaperReadingState {
  paper_id: string;
  read_depth: ZoteroReadDepth;
  derived_from: "zotero_activity" | "override_tag";
  annotation_count: number;
  note_count: number;
  comment_count: number;
  pages_spanned: number;
  override_tag: string | null;
  /** 0-based page of the primary PDF that holds the abstract (1 on PDFs with a cover page). */
  abstract_page_index: number;
  /**
   * The Zotero item whose children (attachments' annotations, child notes) have been read in full for
   * this paper. A linked paper whose item key differs (or that has no row) is read in full by the next
   * sync, however it came to be linked (an incremental sync, a --full run, the viewer's resync).
   */
  zotero_item_key: string | null;
  /**
   * Consecutive syncs on which the derived depth has been deep_read (0 otherwise). Agent artifacts are
   * unsealed only from 2 on (or at once for a #deep tag), so that one sync's false positive cannot
   * unseal anything: unsealing cannot be undone.
   */
  deep_read_syncs: number;
  /** papers.read_depth before Zotero raised it to a human_* value, restored when Zotero no longer backs it. */
  machine_read_depth: ReadDepth | null;
  updated_at: string;
}

/** SQL condition on paper_reading_state (alias-free) under which a paper's agent artifacts are unsealed. */
export const UNSEAL_CONDITION =
  "read_depth = 'deep_read' AND (derived_from = 'override_tag' OR COALESCE(json_extract(data, '$.deep_read_syncs'), 0) >= 2)";

/** Zotero item data fields of annotations and notes (beyond those zotero.ts declares). */
interface ZoteroChildData {
  key: string;
  itemType: string;
  parentItem?: string;
  deleted?: number | boolean;
  annotationType?: string;
  annotationText?: string;
  annotationComment?: string;
  annotationColor?: string;
  annotationPageLabel?: string;
  annotationSortIndex?: string;
  annotationPosition?: string | Record<string, unknown>;
  note?: string;
  dateModified?: string;
  tags?: Array<{ tag: string }>;
  contentType?: string;
  linkMode?: string;
}

const nonEmpty = (s: string | undefined | null): string | null => {
  const t = (s ?? "").trim();
  return t ? (s as string) : null;
};

/** The 0-based page of an annotation, from annotationPosition (null when it has none: EPUB, snapshot, broken JSON). */
export function pageIndexOf(position: unknown): number | null {
  let pos = position;
  if (typeof pos === "string") {
    try {
      pos = JSON.parse(pos);
    } catch {
      return null;
    }
  }
  const v = (pos as { pageIndex?: unknown } | null)?.pageIndex;
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null;
}

export function annotationFromItem(item: ZoteroApiItem, paperId: string): ZoteroAnnotation {
  const d = item.data as unknown as ZoteroChildData;
  return {
    key: item.key,
    paper_id: paperId,
    attachment_key: d.parentItem ?? "",
    type: d.annotationType ?? "highlight",
    text: nonEmpty(d.annotationText),
    comment: nonEmpty(d.annotationComment),
    color: nonEmpty(d.annotationColor),
    colour_class: colourClassOf(d.annotationColor),
    page_index: pageIndexOf(d.annotationPosition),
    page_label: nonEmpty(d.annotationPageLabel),
    sort_index: nonEmpty(d.annotationSortIndex),
    date_modified: nonEmpty(d.dateModified),
    version: item.version,
    ...(d.tags?.some((t) => t.tag === LIT_ABSTRACT_TAG) ? { from_abstract: true } : {}),
  };
}

/** The tag `lit zotero push-highlights` puts on the annotations it makes (zoteroHighlights.ts LIT_TAG). */
export const LIT_ABSTRACT_TAG = "lit-abstract";

export function noteFromItem(item: ZoteroApiItem, paperId: string, comments: Iterable<string>): ZoteroNote {
  const d = item.data as unknown as ZoteroChildData;
  const html = d.note ?? "";
  return {
    key: item.key,
    paper_id: paperId,
    html,
    markdown: htmlToMarkdown(html),
    is_generated_from_annotations: isGeneratedAnnotationNote(html, comments),
    date_modified: nonEmpty(d.dateModified),
    version: item.version,
  };
}

// ---------------------------------------------------------------------------------------------
// Generated notes ("Add Note from Annotations")
// ---------------------------------------------------------------------------------------------

const norm = (s: string): string =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s ]+/g, " ")
    .replace(/^[\s"'“”‘’().,;:-]+|[\s"'“”‘’().,;:-]+$/g, "")
    .trim();

function isAnnotationMarkup(n: HtmlNode): boolean {
  if (n.tag === "#text") return false;
  const cls = ` ${n.attrs.class ?? ""} `;
  if (n.tag === "span" && (/ (highlight|underline|citation) /.test(cls) || "data-annotation" in n.attrs || "data-citation" in n.attrs)) return true;
  if (n.tag === "img" && ("data-annotation" in n.attrs || "data-attachment-key" in n.attrs)) return true;
  return false;
}

/**
 * True when a note holds nothing but what Zotero's "Add Note from Annotations" writes: headings, and
 * paragraphs made of quoted highlights (or annotation images) with their citations, each followed at
 * most by the text Zotero copied from the annotation's comment. That trailing text is accepted whatever
 * it says (the comment may have been edited, or the annotation deleted, since the note was made).
 * A paragraph with no annotation markup must be one of the paper's comments, whole or one of its lines
 * (Zotero may set a multi-line comment as several paragraphs). Anything else (text before a highlight,
 * a paragraph of the owner's own) makes it the owner's note.
 */
export function isGeneratedAnnotationNote(html: string, annotationComments: Iterable<string> = []): boolean {
  if (!html || !/data-annotation|class="[^"]*\b(highlight|underline|citation)\b/.test(html)) return false;
  const comments = new Set<string>();
  for (const c of annotationComments) {
    comments.add(norm(c));
    for (const line of c.split(/\r?\n/)) comments.add(norm(line));
  }
  comments.delete("");
  let sawAnnotation = false;
  let pure = true;
  const text = (nodes: HtmlNode[]): string =>
    nodes.map((c) => (c.tag === "#text" ? (c.text ?? "") : c.tag === "br" ? " " : isAnnotationMarkup(c) ? " " : text(c.children))).join("");
  const checkUnit = (nodes: HtmlNode[]) => {
    const marks = nodes.map((n, i) => (isAnnotationMarkup(n) ? i : -1)).filter((i) => i >= 0);
    if (marks.length) {
      sawAnnotation = true;
      // Before the first highlight and between the markup: nothing of substance. After the last: the comment.
      if (norm(text(nodes.slice(0, marks[marks.length - 1]))) !== "") pure = false;
      return;
    }
    const rest = norm(text(nodes));
    if (rest && !comments.has(rest)) pure = false;
  };
  const walk = (nodes: HtmlNode[]) => {
    let inlineRun: HtmlNode[] = [];
    const flush = () => {
      if (inlineRun.length) checkUnit(inlineRun);
      inlineRun = [];
    };
    for (const n of nodes) {
      if (/^h[1-6]$/.test(n.tag)) {
        flush();
        continue; // headings ("Annotations", attachment titles) are Zotero's own
      }
      if (n.tag === "div" || n.tag === "ul" || n.tag === "ol" || n.tag === "blockquote") {
        flush();
        walk(n.children);
        continue;
      }
      if (n.tag === "p" || n.tag === "li") {
        flush();
        checkUnit(n.children);
        continue;
      }
      inlineRun.push(n);
    }
    flush();
  };
  walk(parseHtml(html).children);
  return sawAnnotation && pure;
}

// ---------------------------------------------------------------------------------------------
// Local store (files, synced with the database by `lit db pull` / `lit db push`)
// ---------------------------------------------------------------------------------------------

const cmp = (a: string | number | null | undefined, b: string | number | null | undefined): number =>
  String(a ?? "") < String(b ?? "") ? -1 : String(a ?? "") > String(b ?? "") ? 1 : 0;

export function loadAnnotations(): ZoteroAnnotation[] {
  return fs.existsSync(PATHS.zoteroAnnotationsJsonl) ? readJsonl<ZoteroAnnotation>(PATHS.zoteroAnnotationsJsonl) : [];
}

export function saveAnnotations(rows: ZoteroAnnotation[]): void {
  const sorted = [...rows].sort(
    (a, b) => cmp(a.paper_id, b.paper_id) || cmp(a.attachment_key, b.attachment_key) || cmp(a.sort_index, b.sort_index) || cmp(a.key, b.key)
  );
  writeJsonl(PATHS.zoteroAnnotationsJsonl, sorted);
}

export function loadNotes(): ZoteroNote[] {
  return fs.existsSync(PATHS.zoteroNotesJsonl) ? readJsonl<ZoteroNote>(PATHS.zoteroNotesJsonl) : [];
}

export function saveNotes(rows: ZoteroNote[]): void {
  writeJsonl(PATHS.zoteroNotesJsonl, [...rows].sort((a, b) => cmp(a.paper_id, b.paper_id) || cmp(a.key, b.key)));
}

export function loadReadingStates(): PaperReadingState[] {
  return fs.existsSync(PATHS.paperReadingStateJsonl) ? readJsonl<PaperReadingState>(PATHS.paperReadingStateJsonl) : [];
}

export function saveReadingStates(rows: PaperReadingState[]): void {
  writeJsonl(PATHS.paperReadingStateJsonl, [...rows].sort((a, b) => cmp(a.paper_id, b.paper_id)));
}

// ---------------------------------------------------------------------------------------------
// Read depth
// ---------------------------------------------------------------------------------------------

/** Zotero tags on the parent item that override the derived depth. */
export const OVERRIDE_TAGS: Record<string, ZoteroReadDepth> = { "#deep": "deep_read", "#skimmed": "skimmed", "#unread": "unread" };

export function overrideTagOf(tags: Array<{ tag: string }> | undefined): string | null {
  const present = new Set((tags ?? []).map((t) => t.tag.trim().toLowerCase()));
  // The deepest wins when several are present.
  for (const t of ["#deep", "#skimmed", "#unread"]) if (present.has(t)) return t;
  return null;
}

/** Colours whose commented annotations on body pages mark engaged, deep reading. */
const DEEP_COLOURS = new Set<ColourClass>(["red", "blue", "magenta", "green"]);
export const DEEP_MIN_PAGES = 2;
export const DEEP_MIN_COMMENTS = 3;
/** Snapshot (HTML) annotations have no page: every this many characters counts as one page. */
const SNAPSHOT_CHARS_PER_PAGE = 5000;

/**
 * Where an annotation sits, for counting pages: the attachment and the PDF page, else the EPUB section
 * (first part of the sort index "spine|offset"), else a slice of a snapshot ("offset"), else the label.
 */
export function pageKeyOf(a: Pick<ZoteroAnnotation, "attachment_key" | "page_index" | "sort_index" | "page_label">): string {
  if (a.page_index !== null && a.page_index !== undefined) return `${a.attachment_key}:p${a.page_index}`;
  const parts = (a.sort_index ?? "").split("|");
  if (parts.length >= 2 && /^\d+$/.test(parts[0])) return `${a.attachment_key}:s${Number(parts[0])}`;
  if (parts.length === 1 && /^\d+$/.test(parts[0])) return `${a.attachment_key}:c${Math.floor(Number(parts[0]) / SNAPSHOT_CHARS_PER_PAGE)}`;
  return `${a.attachment_key}:l${a.page_label ?? ""}`;
}

export interface ReadingInputs {
  annotations: ZoteroAnnotation[];
  ownNoteCount: number;
  overrideTag: string | null;
  /** 0-based page of the abstract on PDF attachments (see abstractPageIndex). */
  abstractPageIndex: number;
}

export interface DerivedReading {
  read_depth: ZoteroReadDepth;
  derived_from: PaperReadingState["derived_from"];
  annotation_count: number;
  note_count: number;
  comment_count: number;
  pages_spanned: number;
}

/**
 * Derive a paper's read depth from its Zotero activity.
 *   unread         no annotations and no own child note
 *   abstract_read  every annotation on the abstract page (and no own note)
 *   skimmed        annotations on 2+ pages, no own note, fewer than 3 comments, no commented
 *                  Red/Blue/Magenta/Green annotation on a body page. Also the cases the rules above
 *                  leave open: annotations on a single body page, or an own note with fewer than 2 pages.
 *   deep_read      annotations on 2+ pages AND (an own child note OR 3+ comments OR a commented
 *                  Red/Blue/Magenta/Green annotation on a body page)
 * A Zotero tag #deep, #skimmed or #unread on the item overrides all of this.
 */
export function deriveReadingState(input: ReadingInputs): DerivedReading {
  // Highlights made on the abstract in the viewer are reading of the abstract, wherever in the PDF they
  // were placed: they count as on the abstract page, and their comments do not count towards a deep read.
  const absSort = `${String(input.abstractPageIndex).padStart(5, "0")}|000000|00000`;
  const anns = input.annotations.map((a) =>
    a.from_abstract ? { ...a, page_index: input.abstractPageIndex, sort_index: absSort, comment: null } : a
  );
  const comments = anns.filter((a) => (a.comment ?? "").trim() !== "");
  const pages = new Set(anns.map(pageKeyOf));
  const base = {
    annotation_count: anns.length,
    note_count: input.ownNoteCount,
    comment_count: input.annotations.filter((a) => (a.comment ?? "").trim() !== "").length,
    pages_spanned: pages.size,
  };
  if (input.overrideTag && OVERRIDE_TAGS[input.overrideTag]) {
    return { ...base, read_depth: OVERRIDE_TAGS[input.overrideTag], derived_from: "override_tag" };
  }
  const onAbstractPage = (a: ZoteroAnnotation) => a.page_index !== null && a.page_index === input.abstractPageIndex;
  let depth: ZoteroReadDepth;
  if (anns.length === 0 && input.ownNoteCount === 0) depth = "unread";
  else if (pages.size >= DEEP_MIN_PAGES) {
    const engagedComment = comments.some((a) => DEEP_COLOURS.has(a.colour_class) && !onAbstractPage(a));
    depth = input.ownNoteCount > 0 || comments.length >= DEEP_MIN_COMMENTS || engagedComment ? "deep_read" : "skimmed";
  } else if (input.ownNoteCount === 0 && anns.length > 0 && anns.every(onAbstractPage)) depth = "abstract_read";
  else depth = "skimmed";
  return { ...base, read_depth: depth, derived_from: "zotero_activity" };
}

/**
 * The 0-based PDF page that holds the abstract, from the paper's converted Markdown (`<!-- page N -->`
 * markers written by pdf_to_markdown.py). A cover page (publisher or repository front sheet) pushes the
 * abstract to page 2, so the page is where an "Abstract" heading, or else the start of the paper's known
 * abstract, first appears. Falls back to 0 when there is no Markdown or no match.
 */
export function abstractPageIndex(markdown: string | null, abstract?: string | null): number {
  if (!markdown) return 0;
  const parts = markdown.split(/<!--\s*page\s+(\d+)\b[^>]*-->/i);
  // parts: [before, n1, text1, n2, text2, ...]
  const pages: Array<{ n: number; text: string }> = [];
  for (let i = 1; i < parts.length; i += 2) pages.push({ n: Number(parts[i]), text: parts[i + 1] ?? "" });
  if (!pages.length) return 0;
  const heading = /^\s{0,3}(#{1,6}\s*)?[*_]*\s*abstract\b/im;
  const probe = abstract ? norm(abstract).replace(/[^a-z0-9 ]/g, "").slice(0, 80) : "";
  for (const p of pages.slice(0, 4)) {
    if (heading.test(p.text)) return Math.max(0, p.n - 1);
    if (probe.length >= 40 && norm(p.text).replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").includes(probe)) return Math.max(0, p.n - 1);
  }
  return 0;
}

function readPaperMarkdown(p: Paper): string | null {
  if (!p.markdown_path) return null;
  const file = path.join(PATHS.repoRoot, p.markdown_path);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
}

const HUMAN_DEPTHS = new Set<ReadDepth>(["human_skimmed", "human_read_deep"]);

/**
 * papers.read_depth for a Zotero-derived depth. The viewer knows five values; the mapping is:
 *   deep_read      -> human_read_deep
 *   skimmed        -> human_skimmed
 *   abstract_read  -> the machine value (abstract_only, fulltext_unread or agent_extracted): an
 *   unread         -> abstract-page highlight is not a reading of the paper. A human_* mark that
 *                     Zotero does not back is reset to fulltext_unread (Markdown held) or abstract_only.
 * The fine grained value (including abstract_read) is in paper_reading_state.
 */
export function paperReadDepthFor(
  p: Pick<Paper, "read_depth" | "markdown_path">,
  depth: ZoteroReadDepth,
  machineDepth: ReadDepth | null = null,
  hasAgentExtraction = false
): ReadDepth {
  if (depth === "deep_read") return "human_read_deep";
  if (depth === "skimmed") return "human_skimmed";
  if (!HUMAN_DEPTHS.has(p.read_depth)) return p.read_depth;
  // An agent extraction made before Zotero raised the mark is still there. Marks set before the
  // reading state existed have no machine_read_depth: an extraction on disk stands in for it.
  if (machineDepth === "agent_extracted") return "agent_extracted";
  if (machineDepth === null && hasAgentExtraction) return "agent_extracted";
  return p.markdown_path ? "fulltext_unread" : "abstract_only";
}

/** An agent card (library/cards/<id>.json) or an exported extraction for the paper is on disk. */
export function hasAgentExtractionOnDisk(paperId: string): boolean {
  return (
    fs.existsSync(path.join(PATHS.cardsDir, `${paperId}.json`)) ||
    fs.existsSync(path.join(PATHS.extractionsDir, `${paperId}.extraction.json`))
  );
}

/** A note counts as the owner's own only when it is not generated and has some text. */
export const isOwnNote = (n: Pick<ZoteroNote, "is_generated_from_annotations" | "markdown">): boolean =>
  !n.is_generated_from_annotations && n.markdown.replace(/[\s#>*_\-`|]+/g, "") !== "";

export interface ReadingStateResult {
  papers_in_zotero: number;
  by_depth: Record<ZoteroReadDepth, number>;
  read_depth_changed: Array<{ id: string; from: ReadDepth; to: ReadDepth }>;
  highlights_flag_changed: number;
  states_changed: number;
}

/**
 * Derive the reading state of every paper from the local copy of the owner's Zotero activity, write
 * data/paper_reading_state.jsonl, and update papers.read_depth and has_human_highlights. Mutates
 * `papers` (the caller saves them). Rows for papers no longer linked to Zotero are dropped.
 */
export function recomputeReadingStates(
  papers: Paper[],
  opts: {
    now?: string;
    overrides?: Map<string, string | null>;
    dryRun?: boolean;
    /** Papers whose item's children were read in full in this sync (paper id -> item key). */
    childrenRead?: Map<string, string>;
    /** True when called by a sync (counts towards deep_read_syncs); false for a local re-derivation. */
    isSync?: boolean;
    /** Papers queued for a full read at the next sync (some of their changes were not read in this one). */
    requeue?: Set<string>;
  } = {}
): ReadingStateResult {
  const now = opts.now ?? new Date().toISOString();
  const annotations = loadAnnotations();
  const notes = loadNotes();
  const previous = new Map(loadReadingStates().map((s) => [s.paper_id, s]));
  const annsBy = new Map<string, ZoteroAnnotation[]>();
  for (const a of annotations) (annsBy.get(a.paper_id) ?? annsBy.set(a.paper_id, []).get(a.paper_id)!).push(a);
  const ownNotesBy = new Map<string, number>();
  for (const n of notes) if (isOwnNote(n)) ownNotesBy.set(n.paper_id, (ownNotesBy.get(n.paper_id) ?? 0) + 1);

  const states: PaperReadingState[] = [];
  const result: ReadingStateResult = {
    papers_in_zotero: 0,
    by_depth: { unread: 0, abstract_read: 0, skimmed: 0, deep_read: 0 },
    read_depth_changed: [],
    highlights_flag_changed: 0,
    states_changed: 0,
  };
  for (const p of papers) {
    const inZotero = Boolean(p.zotero_item_key);
    const prev = previous.get(p.id);
    let depth: ZoteroReadDepth = "unread";
    // A paper whose item's children have not been read in full (newly linked, linked to another item,
    // or queued) has only partial data: its read depth, streak and marks stay as they were until then.
    const readKey = opts.requeue?.has(p.id) ? null : (opts.childrenRead?.get(p.id) ?? prev?.zotero_item_key ?? null);
    if (inZotero && readKey !== p.zotero_item_key) {
      result.papers_in_zotero++;
      if (prev) {
        // Requeued: pending again (null key), but only when the stored key is the current one. A paper that is
        // already pending for a relink keeps the old key, so that its full read still sees the relink.
        const requeued = readKey === null && prev.zotero_item_key === p.zotero_item_key;
        const kept = { ...prev, zotero_item_key: requeued ? null : prev.zotero_item_key, deep_read_syncs: requeued ? 0 : prev.deep_read_syncs };
        if (kept.zotero_item_key !== prev.zotero_item_key) {
          kept.updated_at = now;
          result.states_changed++;
        }
        states.push(kept);
        result.by_depth[prev.read_depth]++;
      }
      continue;
    }
    if (inZotero) {
      result.papers_in_zotero++;
      const anns = annsBy.get(p.id) ?? [];
      const overrideTag = opts.overrides?.has(p.id) ? opts.overrides.get(p.id)! : (prev?.override_tag ?? null);
      // Only the abstract page needs the Markdown, and only when there are annotations to place.
      const absPage = anns.length ? abstractPageIndex(readPaperMarkdown(p), p.abstract) : (prev?.abstract_page_index ?? 0);
      const derived = deriveReadingState({ annotations: anns, ownNoteCount: ownNotesBy.get(p.id) ?? 0, overrideTag, abstractPageIndex: absPage });
      depth = derived.read_depth;
      const newKey = opts.childrenRead?.get(p.id) ?? prev?.zotero_item_key ?? null;
      // A paper relinked to a different item starts its streak again: the old one was another item's.
      const relinked = !!prev?.zotero_item_key && !!newKey && prev.zotero_item_key !== newKey;
      const prevSyncs = relinked ? 0 : (prev?.deep_read_syncs ?? 0);
      // Capped at 2 (all that unsealing asks), so that the row stops changing once it is reached.
      const deepReadSyncs = depth !== "deep_read" ? 0 : Math.min(2, opts.isSync ? prevSyncs + 1 : Math.max(prevSyncs, 1));
      const next: PaperReadingState = {
        paper_id: p.id,
        ...derived,
        override_tag: overrideTag,
        abstract_page_index: absPage,
        zotero_item_key: newKey,
        deep_read_syncs: deepReadSyncs,
        machine_read_depth: HUMAN_DEPTHS.has(p.read_depth) ? (prev?.machine_read_depth ?? null) : p.read_depth,
        updated_at: prev?.updated_at ?? now,
      };
      // A streak that only counts up is not a change of state (it would touch every row on every sync).
      const same = prev && JSON.stringify({ ...prev, updated_at: "", deep_read_syncs: 0 }) === JSON.stringify({ ...next, updated_at: "", deep_read_syncs: 0 });
      if (!same) {
        next.updated_at = now;
        result.states_changed++;
      }
      states.push(next);
      result.by_depth[depth]++;
    } else if (prev) {
      result.states_changed++;
    }
    const machine = prev?.machine_read_depth ?? null;
    const to = paperReadDepthFor(p, depth, machine, machine === null && HUMAN_DEPTHS.has(p.read_depth) && hasAgentExtractionOnDisk(p.id));
    if (to !== p.read_depth) {
      result.read_depth_changed.push({ id: p.id, from: p.read_depth, to });
      if (!opts.dryRun) {
        p.read_depth = to;
        p.updated_at = now;
      }
    }
    const hasHighlights = inZotero && (annsBy.get(p.id)?.length ?? 0) > 0;
    if (Boolean(p.has_human_highlights) !== hasHighlights) {
      result.highlights_flag_changed++;
      if (!opts.dryRun) {
        if (hasHighlights) p.has_human_highlights = true;
        else delete p.has_human_highlights;
        p.updated_at = now;
      }
    }
  }
  if (!opts.dryRun) saveReadingStates(states);
  return result;
}

// ---------------------------------------------------------------------------------------------
// Sync from the Zotero Web API
// ---------------------------------------------------------------------------------------------

async function fetchDeletedKeys(userId: string, since: number): Promise<{ keys: string[]; libraryVersion: number }> {
  const url = `${zoteroApiBase()}/users/${userId}/deleted?since=${since}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(url, { headers: getZoteroHeaders() });
    if (res.status === 429 || res.status >= 500) {
      await sleep(Number(res.headers.get("Retry-After") || "2") * 1000);
      continue;
    }
    if (!res.ok) throw new Error(`Zotero API error HTTP ${res.status} on ${url}`);
    const body = (await res.json()) as { items?: string[] };
    return { keys: body.items ?? [], libraryVersion: Number(res.headers.get("Last-Modified-Version") || "0") };
  }
  throw new Error(`Zotero API failed after retries on ${url}`);
}

const isTrashed = (it: ZoteroApiItem): boolean => Boolean((it.data as unknown as ZoteroChildData).deleted);

export interface ReadingSyncOptions {
  userId: string;
  /** Read every annotation and note in the library (the first run, or a repair). */
  backfill?: boolean;
  /** Papers as saved by the item sync; updated in place (read_depth) and saved by the caller. */
  papers: Paper[];
}

export interface ReadingSyncResult {
  mode: "backfill" | "incremental" | "skipped";
  reason?: string;
  library_version?: number;
  annotations_upserted: number;
  annotations_deleted: number;
  notes_upserted: number;
  notes_deleted: number;
  generated_notes: number;
  skipped_unlinked: number;
  /** Papers whose item's children were read in full (newly linked), and those left for the next sync. */
  items_read_in_full: number;
  items_left_for_next_sync: number;
  /** Newly linked items that Zotero no longer has (deleted for good): read as empty. */
  items_missing: number;
  /** Items whose children could not be read (an error other than 404): tried again next sync. */
  items_failed: number;
  /** Changed attachments beyond the per-sync cap: their papers are read in full next sync. */
  papers_requeued: number;
  reading?: ReadingStateResult;
}

/**
 * Per-sync caps on extra reads: newly linked items read in full (the rest wait, keeping their marks),
 * failed reads (an error tied to one item, such as a 403, counts towards `failedReadsPerSync` and does
 * not use up the read limit; throttling or server errors that outlast the retries, and network errors,
 * stop the whole loop and leave the remaining papers pending), and changed attachments re-read (beyond
 * it their papers are queued for a full read next sync). A trashed item is not read and stays pending
 * without using up either cap. Mutable only so that tests can lower them.
 */
export const READING_LIMITS = { fullReadsPerSync: 25, attachmentReadsPerSync: 50, failedReadsPerSync: 25 };

/**
 * Copy the owner's annotations and child notes from Zotero, then derive read depth. Incremental from
 * the annotation watermark; with `backfill` (or `lit zotero sync --annotations-backfill`) the whole
 * library's annotations and notes are read once. Without a watermark and without backfill nothing is
 * read and read depth is left alone, so that a half-filled copy never resets anyone's marks.
 *
 * Everything is read relative to the annotation watermark, never the item watermark (which the viewer's
 * resync may advance on its own): annotations, notes, deletions, changed top level items (their
 * #deep / #skimmed / #unread tags) and changed attachments (trashed ones drop their annotations,
 * restored or changed ones are re-read). A linked paper whose stored item key differs from its current
 * one (or that has no reading state yet) has its item's children read in full.
 */
export async function syncZoteroReading(opts: ReadingSyncOptions): Promise<ReadingSyncResult> {
  const { userId, papers } = opts;
  const prev = readZoteroAnnotationState();
  const since = prev && prev.userId === userId && !opts.backfill ? prev.libraryVersion : undefined;
  const empty: ReadingSyncResult = {
    mode: "skipped",
    annotations_upserted: 0,
    annotations_deleted: 0,
    notes_upserted: 0,
    notes_deleted: 0,
    generated_notes: 0,
    skipped_unlinked: 0,
    items_read_in_full: 0,
    items_left_for_next_sync: 0,
    items_missing: 0,
    items_failed: 0,
    papers_requeued: 0,
  };
  if (since === undefined && !opts.backfill) {
    return {
      ...empty,
      reason:
        "No annotation watermark yet: annotations, notes and read depth were not synced. Run `lit zotero sync --annotations-backfill` once (locally, Tier 3).",
    };
  }
  const backfill = since === undefined;
  const base = `${zoteroApiBase()}/users/${userId}`;
  const sinceQ = backfill ? "" : `&since=${since}`;
  // A backfill pages through the whole library: pages after the first must come from the same version.
  const paged = { consistent: backfill };
  process.stderr.write(`Zotero annotations and notes (${backfill ? "backfill" : `since v${since}`})...\n`);
  const [annRes, noteRes, delRes, topRes, attRes] = await Promise.all([
    fetchAllZoteroParallel<ZoteroApiItem>(`${base}/items?itemType=annotation${sinceQ}`, "annotations", 4, paged),
    fetchAllZoteroParallel<ZoteroApiItem>(`${base}/items?itemType=note&includeTrashed=1${sinceQ}`, "notes", 4, paged),
    backfill ? Promise.resolve({ keys: [] as string[], libraryVersion: 0 }) : fetchDeletedKeys(userId, since!),
    backfill
      ? // Every top level item, not a tag query: Zotero's tag filter is exact, and #Deep counts as #deep.
        fetchAllZoteroParallel<ZoteroApiItem>(`${base}/items/top`, "top level items (tags)", 4, paged)
      : fetchAllZoteroParallel<ZoteroApiItem>(`${base}/items/top?includeTrashed=1${sinceQ}`, "changed items (tags)"),
    backfill
      ? fetchAllZoteroParallel<ZoteroApiItem>(`${base}/items/trash?itemType=attachment`, "trashed attachments")
      : fetchAllZoteroParallel<ZoteroApiItem>(`${base}/items?itemType=attachment&includeTrashed=1${sinceQ}`, "changed attachments"),
  ]);
  let libraryVersion = minLibraryVersion(annRes.libraryVersion, noteRes.libraryVersion, delRes.libraryVersion, topRes.libraryVersion, attRes.libraryVersion);

  const byItemKey = new Map(papers.filter((p) => p.zotero_item_key).map((p) => [p.zotero_item_key!, p]));
  const linkedPapers = papers.filter((p) => p.zotero_item_key);
  const prevAnnotations = loadAnnotations();
  const prevNotes = loadNotes();
  let annotations = backfill ? [] : [...prevAnnotations];
  let notes = backfill ? [] : [...prevNotes];
  const result: ReadingSyncResult = { ...empty, mode: backfill ? "backfill" : "incremental" };

  // Attachments in the trash: their annotations go, and none are taken from them.
  const trashedAttachments = new Set(attRes.items.filter(isTrashed).map((a) => a.key));
  // Attachments marked as a different work (a paper's `wrong_pdf`), keyed to the paper whose marker names
  // them. While such an attachment sits under that paper's item, its annotations are not about the paper:
  // none are stored and they count towards no read depth or unsealing. Moved to another item (the work it
  // really is), its annotations count for that item's paper as usual.
  const wrongFor = new Map(papers.flatMap((p) => (p.wrong_pdf ? [[p.wrong_pdf.zotero_pdf_key, p.id] as const] : [])));
  const isWrongFor = (attachmentKey: string, paperId: string | undefined) => Boolean(paperId) && wrongFor.get(attachmentKey) === paperId;
  // Papers whose stored annotations, notes and override tag are kept as they are (see the backfill below).
  const frozen = new Set<string>();

  // Items whose children are read in full: linked papers whose stored item key is not their current one.
  const childrenRead = new Map<string, string>();
  const extraAnnotations: ZoteroApiItem[] = [];
  const extraNotes: ZoteroApiItem[] = [];
  const attachmentPaper = new Map<string, string>();
  const replaceAnnotationsOf = new Set<string>(); // paper ids whose stored annotations are replaced
  const replaceAttachments = new Set<string>(); // attachment keys whose stored annotations are replaced
  const requeue = new Set<string>(); // paper ids read in full at the next sync
  // Override tags (#deep / #skimmed / #unread) by paper id, from the items read below and topRes.
  const overrides = new Map<string, string | null>();
  if (backfill) {
    // Every linked paper is read in full, except one whose top level item is in the trash: like the
    // incremental path, it stays pending until it is restored. /items/top leaves trashed items out, so
    // linked items missing from it are looked up (a trashed one is found, one deleted for good is not).
    const listed = new Set(topRes.items.map((it) => it.key));
    const unlisted = linkedPapers.filter((p) => !listed.has(p.zotero_item_key!)).map((p) => p.zotero_item_key!);
    const trashedParents = new Set<string>();
    if (unlisted.length) {
      for (const it of await fetchZoteroItemsByKeys(userId, unlisted, "linked items not listed", { includeTrashed: true })) {
        if (isTrashed(it)) trashedParents.add(it.key);
      }
    }
    // A trashed item that an earlier sync already read in full keeps what that sync stored: it is not read
    // again, its override tag stays, and it is not pending. One never read stays pending.
    const states = new Map(loadReadingStates().map((r) => [r.paper_id, r]));
    for (const p of linkedPapers) {
      if (!trashedParents.has(p.zotero_item_key!)) childrenRead.set(p.id, p.zotero_item_key!);
      else if (states.get(p.id)?.zotero_item_key === p.zotero_item_key) frozen.add(p.id);
      else result.items_left_for_next_sync++;
    }
    if (frozen.size) {
      annotations = prevAnnotations.filter((a) => frozen.has(a.paper_id));
      notes = prevNotes.filter((n) => frozen.has(n.paper_id));
    }
  } else {
    const states = new Map(loadReadingStates().map((r) => [r.paper_id, r]));
    const pending = linkedPapers.filter((p) => states.get(p.id)?.zotero_item_key !== p.zotero_item_key);
    // Failures do not use up the limit: a paper that keeps failing stays pending at the front, and
    // would otherwise block every newly linked paper behind it. So pending papers are taken in chunks
    // until enough reads have succeeded; failures have their own cap per sync (`failedReadsPerSync`).
    const limit = READING_LIMITS.fullReadsPerSync;
    const failureCap = READING_LIMITS.failedReadsPerSync;
    let examined = 0;
    let failed = 0;
    let halted = false; // Zotero is unavailable (not tied to one item): stop reading, the rest stay pending
    let trashedPending = 0;
    for (let start = 0; start < pending.length && childrenRead.size < limit && failed < failureCap && !halted; start += limit) {
      const batch = pending.slice(start, start + limit);
      // The items themselves first: their tags (an old #unread must count before anything unseals), and
      // which of them Zotero still has. A missing one is read as empty, never fails the run.
      const parents = new Map((await fetchZoteroItemsByKeys(userId, batch.map((p) => p.zotero_item_key!), "newly linked items", { includeTrashed: true })).map((it) => [it.key, it]));
      for (const p of batch) {
        if (childrenRead.size >= limit || failed >= failureCap || halted) break;
        examined++;
        const itemKey = p.zotero_item_key!;
        const parent = parents.get(itemKey);
        const notes: ZoteroApiItem[] = [];
        const anns: ZoteroApiItem[] = [];
        const atts: string[] = [];
        const trashed: string[] = [];
        // A trashed parent is not read: it stays pending (its row keeps the old key, or it has none), without
        // using up the limit, so that once it is restored (which may bump only the parent's version) its
        // children are read in full.
        if (parent && isTrashed(parent)) {
          trashedPending++;
          continue;
        }
        try {
          if (parent) {
            for (const child of await fetchZoteroChildren(userId, itemKey)) {
              if (child.data.itemType === "note") {
                if (!isTrashed(child)) notes.push(child);
              } else if (child.data.itemType === "attachment") {
                if (isTrashed(child)) {
                  trashed.push(child.key);
                  continue;
                }
                if (isWrongFor(child.key, p.id)) continue; // a misfiled PDF under this paper's item: not read
                try {
                  const childAnns = (await fetchZoteroChildren(userId, child.key)).filter((ann) => ann.data.itemType === "annotation");
                  atts.push(child.key);
                  anns.push(...childAnns);
                } catch (err) {
                  // Only this attachment is gone (deleted for good between the two requests): skip it.
                  if (!(err instanceof ZoteroNotFoundError)) throw err;
                }
              }
            }
          }
        } catch (err) {
          if (!(err instanceof ZoteroNotFoundError)) {
            // Left pending (its row keeps the old key), so the next sync tries again.
            process.stderr.write(`  could not read the children of ${itemKey} (${p.id}): ${err instanceof Error ? err.message : String(err)}\n`);
            result.items_failed++;
            // Only an error tied to this item (a 403, say) counts towards the cap. Throttling or server errors
            // that outlast the retries, and network errors, say nothing about the item: stop the whole loop.
            if (err instanceof ZoteroUnavailableError || !(err instanceof Error && /^Zotero API error HTTP \d+/.test(err.message))) {
              halted = true;
              break;
            }
            failed++;
            continue;
          }
          // The parent's own children request 404ed: it was deleted between the two requests, read as empty.
          notes.length = anns.length = atts.length = trashed.length = 0;
          result.items_missing++;
        }
        if (!parent) result.items_missing++;
        const present = parent && !isTrashed(parent);
        overrides.set(p.id, present ? overrideTagOf(parent.data.tags) : null);
        extraNotes.push(...notes);
        extraAnnotations.push(...anns);
        for (const k of trashed) trashedAttachments.add(k);
        for (const k of atts) attachmentPaper.set(k, p.id);
        childrenRead.set(p.id, itemKey);
        replaceAnnotationsOf.add(p.id);
      }
    }
    result.items_left_for_next_sync = pending.length - examined + trashedPending;
    result.items_read_in_full = childrenRead.size;
    // Changed attachments of linked papers that are not in the trash (restored from it, say): re-read.
    // Beyond the cap, their papers are queued for a full read next sync rather than dropped.
    const changed = attRes.items.filter(
      (a) => !isTrashed(a) && a.data.parentItem && byItemKey.has(a.data.parentItem) && !isWrongFor(a.key, byItemKey.get(a.data.parentItem)!.id)
    );
    let reads = 0;
    for (const att of changed) {
      const p = byItemKey.get(att.data.parentItem!)!;
      if (childrenRead.has(p.id) || requeue.has(p.id)) continue;
      // Zotero is unavailable (here or in the full-read loop above): fetch nothing more, but queue the rest,
      // since the watermark still moves past these changes.
      if (halted || reads >= READING_LIMITS.attachmentReadsPerSync) {
        requeue.add(p.id);
        continue;
      }
      reads++;
      try {
        const anns = (await fetchZoteroChildren(userId, att.key)).filter((ann) => ann.data.itemType === "annotation");
        attachmentPaper.set(att.key, p.id);
        extraAnnotations.push(...anns);
        replaceAttachments.add(att.key);
      } catch (err) {
        if (!(err instanceof ZoteroNotFoundError)) {
          process.stderr.write(`  could not read the annotations of ${att.key}: ${err instanceof Error ? err.message : String(err)}\n`);
          // Throttling, server errors past the retries or network errors say nothing about this attachment.
          if (err instanceof ZoteroUnavailableError || !(err instanceof Error && /^Zotero API error HTTP \d+/.test(err.message))) halted = true;
        }
        requeue.add(p.id);
      }
    }
    result.papers_requeued = requeue.size;
  }

  // annotation -> attachment -> parent item -> paper. Known attachments first (earlier rows, the
  // papers' PDF keys), then the rest are looked up by key, 50 per request.
  for (const a of annotations) if (!attachmentPaper.has(a.attachment_key)) attachmentPaper.set(a.attachment_key, a.paper_id);
  // Not from a key the paper's own wrong_pdf marker names: after a move, Zotero sync may leave the key on
  // the marked paper too, and the attachment's real parent must decide (looked up below).
  for (const p of papers) {
    if (p.zotero_pdf_key && !attachmentPaper.has(p.zotero_pdf_key) && !isWrongFor(p.zotero_pdf_key, p.id)) attachmentPaper.set(p.zotero_pdf_key, p.id);
  }
  const allAnnItems = [...annRes.items, ...extraAnnotations];
  const unknownAttachments = [...new Set(allAnnItems.map((a) => a.data.parentItem ?? "").filter((k) => k && !attachmentPaper.has(k) && !trashedAttachments.has(k)))];
  if (unknownAttachments.length) {
    for (const att of await fetchZoteroItemsByKeys(userId, unknownAttachments, "annotated attachments")) {
      if (isTrashed(att)) {
        trashedAttachments.add(att.key);
        continue;
      }
      const p = att.data.parentItem ? byItemKey.get(att.data.parentItem) : undefined;
      if (p) attachmentPaper.set(att.key, p.id);
    }
  }

  // Deletions first, so that an item deleted and listed in the same delta is gone.
  const deleted = new Set(delRes.keys);
  for (const it of [...annRes.items, ...noteRes.items]) if (isTrashed(it)) deleted.add(it.key);
  annotations = annotations.filter(
    (a) =>
      !deleted.has(a.key) &&
      !deleted.has(a.attachment_key) &&
      !trashedAttachments.has(a.attachment_key) &&
      !isWrongFor(a.attachment_key, a.paper_id) &&
      !replaceAnnotationsOf.has(a.paper_id) &&
      !replaceAttachments.has(a.attachment_key)
  );
  notes = notes.filter((n) => !deleted.has(n.key) && !replaceAnnotationsOf.has(n.paper_id));

  const annByKey = new Map(annotations.map((a) => [a.key, a]));
  for (const it of allAnnItems) {
    const parent = it.data.parentItem ?? "";
    if (isTrashed(it) || deleted.has(it.key) || trashedAttachments.has(parent)) continue;
    const paperId = attachmentPaper.get(parent);
    if (!paperId) {
      result.skipped_unlinked++;
      continue;
    }
    if (frozen.has(paperId) || isWrongFor(parent, paperId)) continue;
    annByKey.set(it.key, annotationFromItem(it, paperId));
  }
  annotations = [...annByKey.values()];

  const commentsBy = new Map<string, string[]>();
  for (const a of annotations) if (a.comment) (commentsBy.get(a.paper_id) ?? commentsBy.set(a.paper_id, []).get(a.paper_id)!).push(a.comment);
  const noteByKey = new Map(notes.map((n) => [n.key, n]));
  for (const it of [...noteRes.items, ...extraNotes]) {
    if (isTrashed(it) || deleted.has(it.key)) continue;
    const p = it.data.parentItem ? byItemKey.get(it.data.parentItem) : undefined;
    if (!p) {
      if (!noteByKey.delete(it.key)) result.skipped_unlinked++; // moved off a catalogue item, or made standalone
      continue;
    }
    if (frozen.has(p.id)) continue;
    noteByKey.set(it.key, noteFromItem(it, p.id, commentsBy.get(p.id) ?? []));
  }
  // Generated-note detection depends on the paper's comments, which may have changed: re-check all.
  notes = [...noteByKey.values()].map((n) => ({ ...n, is_generated_from_annotations: isGeneratedAnnotationNote(n.html, commentsBy.get(n.paper_id) ?? []) }));
  result.generated_notes = notes.filter((n) => n.is_generated_from_annotations).length;

  // Rows of papers no longer linked to Zotero go.
  const linked = new Set(linkedPapers.map((p) => p.id));
  annotations = annotations.filter((a) => linked.has(a.paper_id));
  notes = notes.filter((n) => linked.has(n.paper_id));

  // Counts against what the files held before this sync.
  const beforeAnn = new Map(prevAnnotations.map((x) => [x.key, JSON.stringify(x)]));
  const beforeNote = new Map(prevNotes.map((x) => [x.key, JSON.stringify(x)]));
  const nowA = new Set(annotations.map((x) => x.key));
  const nowN = new Set(notes.map((x) => x.key));
  result.annotations_deleted = [...beforeAnn.keys()].filter((k) => !nowA.has(k)).length;
  result.notes_deleted = [...beforeNote.keys()].filter((k) => !nowN.has(k)).length;
  result.annotations_upserted = annotations.filter((x) => beforeAnn.get(x.key) !== JSON.stringify(x)).length;
  result.notes_upserted = notes.filter((x) => beforeNote.get(x.key) !== JSON.stringify(x)).length;

  saveAnnotations(annotations);
  saveNotes(notes);

  // Override tags: from the tag listing on a backfill (every other paper has none), else from every top
  // level item changed since the annotation watermark (a tag edit changes the item's version).
  if (backfill) for (const p of linkedPapers) if (!frozen.has(p.id)) overrides.set(p.id, null);
  for (const it of topRes.items) {
    const p = byItemKey.get(it.key);
    if (p && !isTrashed(it)) overrides.set(p.id, overrideTagOf(it.data.tags));
  }
  result.reading = recomputeReadingStates(papers, { overrides, childrenRead, requeue, isSync: true });
  if (libraryVersion > 0) {
    writeZoteroAnnotationState({ userId, libraryVersion, syncedAt: new Date().toISOString() });
    result.library_version = libraryVersion;
  } else {
    libraryVersion = 0;
  }
  return result;
}
