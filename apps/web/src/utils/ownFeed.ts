// The owner's feed: what it is made of and what each item looks like. Pure: no network, no storage, no
// DOM. Which items come and in what order is feedRank.ts.
//
// An item is one of the owner's highlights (with its comment when it has one) or one section of a note
// they wrote on a work of the list. Nothing of an agent's is in it. A commented highlight also shows in
// its paper's note, but there it is worked out from the highlight and is not part of the note's own text
// (highlightNotes.ts), so it comes once here, as the highlight.
import { paletteOf } from "./abstractHighlights.ts";
import { readableQuote } from "./deskLayout.ts";
import { shortAuthors } from "./feedModel.ts";
import { paperLabel } from "./memoryText.ts";
import { notesPlain } from "./notesText.ts";
import type { PaperNode } from "../types.ts";
import type { CatalogueLink } from "./projectMatch.ts";
import type { ProjectEntry, ProjectSeed } from "./projectTypes.ts";

/** One highlight as /api/own-feed gives it. */
export interface FeedHighlight {
  kind: "abstract" | "zotero" | "text";
  ref: string;
  paper_id: string;
  quote: string;
  comment: string | null;
  /** The palette's colour class, which is its type. */
  colour: string;
  page: number | null;
  /** Last changed. */
  when: string;
  /** Made; for a Zotero highlight, last changed. */
  made: string;
  title?: string;
}

export interface OwnItem {
  /** `<kind>:<ref>` for a highlight, `note:<notes project>:<entry>:<section>` for a note. */
  id: string;
  /** The ids of the same passage marked elsewhere: what happened to those happened to this. */
  also?: string[];
  kind: FeedHighlight["kind"] | "note";
  /** The highlight's own id where it is kept; for a note, its entry. */
  ref: string;
  /** The catalogue's id of the paper where it has one, else the entry's. */
  paperId: string;
  /** The paper can be opened here. */
  inCatalogue: boolean;
  /** The list's entry for the work; null for a highlight on a paper that is not on the list. */
  entry: ProjectEntry | null;
  /** "Okafor and Lindqvist 2021". */
  label: string;
  title: string;
  /** The type of a highlight (Claim, Doubt, ...); "" for a note. */
  type: string;
  /** The authors' words, verbatim; "" for a note. */
  quote: string;
  /** The quotation as it was stored, with what is left out on screen: for finding it in the text. */
  raw?: string;
  /** The owner's words: the highlight's comment, or the section of the note as Markdown. */
  comment: string;
  /** A note's section ("Use to me"); "" for a highlight. */
  heading: string;
  page: number | null;
  /** The day it was made or last changed, YYYY-MM-DD; "" when not known. */
  day: string;
}

/** A note's section shorter than this has nothing to bring back. */
const NOTE_MIN = 25;
const HEADING = /^(?:#{1,6}\s+(.+?)\s*#*|\*\*([^*\n]{2,40}?)\s*:?\s*\*\*\s*:?)\s*$/;
/** "**Method:** a literature synthesis": a heading with its text on the same line. */
const RUN_IN = /^\*\*([^*\n]{2,40}?)\s*:?\s*\*\*\s*:?\s+(\S.*)$/;

export interface NoteSection {
  heading: string;
  text: string;
}

/** A note cut at its headings. Text before the first one has no heading; rules and short leftovers are dropped. */
export function noteSections(md: string): NoteSection[] {
  const out: NoteSection[] = [];
  let heading = "";
  let lines: string[] = [];
  const close = () => {
    const text = lines.join("\n").trim();
    if (text.replace(/[^\p{L}\p{N}]+/gu, " ").trim().length >= NOTE_MIN) out.push({ heading, text });
    lines = [];
  };
  for (const raw of md.replace(/\r\n?/g, "\n").replace(/<\/?u>/gi, "").split("\n")) {
    const line = raw.trimEnd();
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) continue;
    const alone = HEADING.exec(line);
    const runIn = alone ? null : RUN_IN.exec(line);
    if (alone || runIn) {
      close();
      heading = notesPlain((alone ? (alone[1] ?? alone[2]) : runIn![1]).replace(/\*\*/g, "")).replace(/:$/, "").trim();
      if (runIn) lines.push(runIn[2]);
    } else lines.push(line);
  }
  close();
  return out;
}

const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
const dayOf = (when: string): string => (/^\d{4}-\d{2}-\d{2}/.test(when) ? when.slice(0, 10) : "");
/** The same words, whatever case, spaces and punctuation they have. */
const sameWords = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Zotero keeps a comment's bold and italics as tags. */
const plainComment = (s: string): string => s.replace(/<\/?(?:b|i|u|em|strong|sub|sup|span)(?:\s[^<>]*)?>/gi, "").trim();

export interface OwnNotes {
  entry: string;
  notes: string;
  updated_at: string;
}

/**
 * Every item of a list: the highlights on its works, wherever they were made, and the sections of the
 * owner's notes on them. The same passage marked twice (in Zotero and here, say) comes once: the one with
 * a comment, else the newest. For the whole list (no `section`), highlights on papers that are not on it
 * come too, without an entry, when the catalogue knows the paper.
 */
export function ownItems(
  seed: ProjectSeed,
  links: ReadonlyMap<string, CatalogueLink>,
  nodes: ReadonlyMap<string, PaperNode>,
  highlights: readonly FeedHighlight[],
  notes: readonly OwnNotes[],
  section: string | null = null
): OwnItem[] {
  type Paper = Pick<OwnItem, "entry" | "paperId" | "inCatalogue" | "label" | "title">;
  const byId = new Map<string, Paper>();
  for (const entry of seed.entries) {
    const node = links.get(entry.id)?.node;
    const at = { entry, paperId: node?.id ?? entry.id, inCatalogue: !!node, label: `${shortAuthors(entry.authors)} ${entry.year || ""}`.trim(), title: entry.title };
    // A list may name a work twice: the first stands for it.
    for (const id of [entry.id, at.paperId]) if (!byId.has(id)) byId.set(id, at);
  }
  const paperOf = (id: string): Paper | undefined => {
    const known = byId.get(id);
    if (known) return !section || known.entry?.theme === section ? known : undefined;
    const node = section ? undefined : nodes.get(id);
    if (!node) return undefined;
    const at = { entry: null, paperId: id, inCatalogue: true, label: node.authors?.length ? paperLabel(node) : String(node.year ?? ""), title: node.title };
    byId.set(id, at);
    return at;
  };
  const kept = new Map<string, OwnItem>();
  for (const h of highlights) {
    const at = paperOf(h.paper_id);
    const quote = at ? readableQuote(h.quote) : "";
    if (!at || !quote) continue;
    const item: OwnItem = { id: `${h.kind}:${h.ref}`, kind: h.kind, ref: h.ref, ...at, type: paletteOf(h.colour).cls, quote, raw: h.quote, comment: plainComment(h.comment ?? ""), heading: "", page: h.page, day: dayOf(h.made || h.when) };
    const key = `${at.paperId}\n${sameWords(quote)}`;
    const had = kept.get(key);
    if (!had || (item.comment && !had.comment) || (!!item.comment === !!had.comment && item.day > had.day)) kept.set(key, had ? { ...item, also: [had.id, ...(had.also ?? [])] } : item);
    else kept.set(key, { ...had, also: [...(had.also ?? []), item.id] });
  }
  const out = [...kept.values()];
  const project = seed.notes_from ?? seed.id;
  for (const n of notes) {
    const at = byId.get(n.entry);
    if (at?.entry?.id !== n.entry || (section && at.entry.theme !== section)) continue;
    const seen = new Map<string, number>();
    for (const s of noteSections(n.notes)) {
      const name = slug(s.heading) || "start";
      const nth = (seen.get(name) ?? 0) + 1;
      seen.set(name, nth);
      out.push({ id: `note:${project}:${n.entry}:${name}${nth > 1 ? `-${nth}` : ""}`, kind: "note", ref: n.entry, ...at, type: "", quote: "", comment: s.text, heading: s.heading, page: null, day: dayOf(n.updated_at) });
    }
  }
  return out;
}

/**
 * The layouts, chosen from how long the quotation and the comment are:
 * - term: a few words, set as an entry in a glossary;
 * - pull: a short quotation alone, set large;
 * - reply: a short quotation set large, with a comment answering it;
 * - thought: the comment leads, and the quotation it is about stands small under it;
 * - margin: a longer quotation with a short comment beside it, as in a margin;
 * - plain: a quotation of middle length alone;
 * - passage: a long one, folded, with the comment before it;
 * - note: a section of a note.
 */
export type OwnLayout = "term" | "pull" | "reply" | "thought" | "margin" | "plain" | "passage" | "note";
export const TERM_MAX = 42;
export const PULL_MAX = 130;
export const PASSAGE_MIN = 340;
/** A comment this long leads, and so does one longer than the quotation it is about. */
export const THOUGHT_MIN = 110;
const WORTH_LEADING = 50;

export function layoutOf(item: Pick<OwnItem, "kind" | "quote" | "comment">): OwnLayout {
  if (item.kind === "note") return "note";
  const q = item.quote.length;
  const c = item.comment.length;
  if (c >= THOUGHT_MIN || (c >= WORTH_LEADING && c > q)) return "thought";
  if (q >= PASSAGE_MIN) return "passage";
  if (q <= TERM_MAX) return "term";
  if (q <= PULL_MAX) return c ? "reply" : "pull";
  return c ? "margin" : "plain";
}

/** "Abstract", "p. 4", "Your note". */
export const placeOfItem = (item: Pick<OwnItem, "kind" | "page">): string => (item.kind === "note" ? "Your note" : item.kind === "abstract" ? "Abstract" : item.page ? `p. ${item.page}` : "Full text");
