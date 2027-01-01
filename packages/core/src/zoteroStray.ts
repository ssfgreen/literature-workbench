// A "stray": a PDF in Zotero with no parent item. Zotero makes one when a PDF is dropped in, or saved from
// its own page, and it cannot tell what the paper is. Nothing else in the workbench can see such a PDF:
// the sync, Screening and the reading loop all start from the entry a PDF is filed under.
//
// This module holds the rules, for the worker (`lit zotero strays`) and the site (/api/zotero-strays):
//
//   identifyStray   what paper the PDF is: the arXiv id or DOI printed on it, else its title, looked up in
//                   arXiv and Crossref. Whatever is found must be named on the PDF's own first pages (title
//                   and first author), so that a DOI the paper merely cites is never taken for its own.
//   planStray       where it belongs: under the entry Zotero already has, else a new one; and whether that
//                   is `sure` enough to do without asking.
//   fileStray       does it, by changing the attachment's parent and nothing else: the file, its key and the
//                   highlights on it stay as they are. undoStray puts everything back.
//
// Only a match with two kinds of evidence is `sure`. Anything that would leave a choice to the owner (an
// entry that has a PDF already, two published versions, a book known by its title only) is not.
import { cleanAbstract } from "./abstractPolicy.ts";
import { clean, crossrefItem, type CrossrefFull } from "./crossrefItem.ts";
import { firstSurname, isPreprintDoi, surnameMatches, titleDice, titleTokens } from "./match.ts";
import { normalizeArxivId, normalizeDoi } from "./normalize.ts";
import { doiFromUrl, formatCreators, isPdfAttachment, matchStrength, parseYear, zoteroCopyPreference, zoteroItemArxivId, zoteroItemDoi } from "./zoteroItem.ts";

export type ZoteroData = Record<string, any>;
export interface ZoteroEntry {
  key: string;
  version?: number;
  data: ZoteroData;
  meta?: { numChildren?: number };
}

/** What can be read off the PDF and its attachment. */
export interface StrayEvidence {
  url?: string;
  /** The attachment's title and file name in Zotero. */
  title?: string;
  filename?: string;
  /** The PDF's own properties. */
  metaTitle?: string;
  metaAuthor?: string;
  metaSubject?: string;
  /** The largest text on the first page: usually the title. */
  headline?: string;
  /** The text of the first pages. */
  pages: string[];
  pageCount?: number;
  /** The text was read from a scan. */
  ocr?: boolean;
}

/** Lookups: null for "no such record"; they throw when the service could not be asked. */
export interface StraySources {
  getJson(url: string): Promise<any>;
  getText(url: string): Promise<string | null>;
}

export interface StrayFound {
  /** Zotero items for the papers it may be, the likeliest first. */
  records: ZoteroData[];
  sure: boolean;
  reasons: string[];
}

export interface StrayTarget {
  key: string;
  title: string;
  authors: string[];
  year: number | null;
  itemType: string;
  hasPdf: boolean;
}

export interface StrayProposal {
  /** attach: under `target`. create: a new entry from `item`. duplicate: the same file is filed already. null: not known. */
  action: "attach" | "create" | "duplicate" | null;
  sure: boolean;
  /** Why it is not sure, in words for the owner. */
  reasons: string[];
  target?: StrayTarget;
  item?: ZoteroData;
  /** duplicate: the attachment with the same file, under `target`. */
  copyOf?: string;
  /** Other papers it may be. */
  options: ZoteroData[];
}

// ---------------------------------------------------------------------------------------------
// Reading the pages
// ---------------------------------------------------------------------------------------------

const fold = (s: string) => s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const letters = (s: string) => fold(s).replace(/[^a-z0-9]+/g, "");
const wordsOf = (s: string) => fold(s).replace(/[^a-z0-9]+/g, " ").trim();

/** How far down the first page a title, and its authors, may stand. */
const TITLE_ZONE = 1500;
const AUTHOR_ZONE = 3000;

/** The title stands in the text: letter for letter (line breaks and hyphens aside), or nine in ten words of a long one. */
export function quotesTitle(text: string, title: string): boolean {
  const main = title.split(/[:?!]\s/)[0];
  const wanted = [title, ...(titleTokens(main).length >= 4 ? [main] : [])];
  for (const t of wanted) {
    const plain = letters(t);
    if (!plain) continue;
    if (plain.length >= 12 ? letters(text).includes(plain) : ` ${wordsOf(text)} `.includes(` ${wordsOf(t)} `)) return true;
  }
  const tokens = [...new Set(titleTokens(title))];
  if (tokens.length < 5) return false;
  const said = titleTokens(text);
  const room = Math.ceil(tokens.length * 1.25);
  for (let i = 0; i < said.length; i++) {
    const near = new Set(said.slice(i, i + room));
    if (tokens.filter((t) => near.has(t)).length >= tokens.length * 0.9) return true;
  }
  return false;
}

/** The title heads the PDF. A short one ("Plans") must have a line of the first page to itself, or up to its "by": it is else found inside another's title. */
function headedBy(e: StrayEvidence, title: string): boolean {
  if (titleTokens(title).length >= 4) return e.pages.slice(0, 2).some((p) => quotesTitle(p.slice(0, TITLE_ZONE), title));
  const plain = wordsOf(title);
  return Boolean(plain) && (e.pages[0] ?? "").slice(0, TITLE_ZONE).split("\n").some((l) => wordsOf(l) === plain || wordsOf(l).startsWith(`${plain} by `));
}

function namesPerson(text: string, name: string): boolean {
  const surname = firstSurname([name]);
  if (!surname) return false;
  const plain = letters(surname);
  return plain.length >= 5 ? letters(text).includes(plain) : ` ${wordsOf(text)} `.includes(` ${wordsOf(surname)} `);
}

/** Words that make a document one about a paper, or beside it, rather than the paper. */
const ABOUT = /\b(comments? on|commentary on|reply to|response to|(?:book )?review of|erratum|corrigendum|correction to|supplement(?:ary|al)?|appendix|poster|slides|keynote|lecture notes|syllabus)\b/i;

/** The papers' own details against the PDF's first pages. */
function onPages(e: StrayEvidence, item: ZoteroData): { title: boolean; firstAuthor: boolean; allAuthors: boolean } {
  // A cover sheet may come before the first page proper.
  const titlePages = e.pages.slice(0, 2);
  const title = titlePages.some((p) => quotesTitle(p.slice(0, TITLE_ZONE), String(item.title ?? "")));
  const authors = formatCreators(item.creators);
  const zone = titlePages.map((p) => p.slice(0, AUTHOR_ZONE)).join("\n");
  const found = authors.filter((a) => namesPerson(zone, a));
  return { title, firstAuthor: authors.length > 0 && found.includes(authors[0]), allAuthors: authors.length > 0 && found.length === authors.length };
}

/** The numbers in a title, which tell "Part 1" from "Part 2" where the words do not. */
const numbersIn = (t: string) => (wordsOf(t).match(/\b(\d+|i{1,3}|iv|vi{0,3}|ix|x|one|two|three|four|five)\b/g) ?? []).join(" ");

/** One work's title, give or take a word; never one that only contains the other ("... ten years on", "Part 2"). */
export const sameTitle = (a: unknown, b: unknown): boolean =>
  titleDice(String(a ?? ""), String(b ?? "")) >= 0.95 && numbersIn(String(a ?? "")) === numbersIn(String(b ?? ""));

export const sameFirstAuthor = (a: ZoteroData["creators"], b: ZoteroData["creators"]): boolean => surnameMatches(firstSurname(formatCreators(b)), formatCreators(a));

/** On the page the whole title is followed by its first author: no more of a longer title stands between. */
function thenAuthor(e: StrayEvidence, item: ZoteroData): boolean {
  const plain = letters(String(item.title ?? ""));
  const first = (item.creators ?? []).find((c: ZoteroData) => c.creatorType !== "editor");
  const surname = letters(firstSurname(formatCreators(item.creators).slice(0, 1)) ?? "");
  if (!plain || !surname) return false;
  const initial = letters(first?.firstName ?? "")[0];
  return e.pages.slice(0, 2).some((p) => {
    const text = letters(p.slice(0, AUTHOR_ZONE));
    const lines = p.slice(0, AUTHOR_ZONE).split("\n").map(letters);
    for (let i = text.indexOf(plain); i >= 0; i = text.indexOf(plain, i + 1)) {
      const rest = text.slice(i + plain.length);
      const at = rest.indexOf(surname);
      const between = at < 0 ? "-" : rest.slice(0, at).replace(/^\d+/, "").replace(/^by/, "");
      // First names stand on the surname's line; a subtitle ("A replication") has its own.
      if (between === "" || (between.length <= 20 && between[0] === initial && lines.some((l) => l.includes(between + surname)))) return true;
    }
    return false;
  });
}

/** Why the record's title may not be the PDF's own: a longer or a sibling one is easily taken for it. */
function titleDoubts(e: StrayEvidence, item: ZoteroData): string[] {
  const title = String(item.title ?? "");
  const tokens = titleTokens(title);
  const [headline, meta] = [asTitle(e.headline), asTitle(e.metaTitle)];
  const exact = thenAuthor(e, item);
  const holds = (t: string, part: string[]) => part.every((w) => titleTokens(t).includes(w));
  if ([headline, meta].some((t) => t && !sameTitle(t, title) && holds(t, tokens))) return ["The PDF's own title is longer, or differs by a number."];
  const agrees =
    [headline, meta, asTitle(e.filename), asTitle(e.title)].some((t) => sameTitle(t, title)) ||
    // A subtitle set smaller is not in the headline.
    Boolean(exact && headline && titleTokens(headline).length >= 3 && holds(title, titleTokens(headline)));
  if (!agrees) return ["Only the text of its first page gives this title."];
  return exact ? [] : ["Its first page does not give the title and the first author together."];
}

/** The identifiers the PDF carries as its own: in its address, its properties, or on its first page. */
export function printedIds(e: StrayEvidence): { arxivId?: string; dois: string[] } {
  const first = e.pages[0] ?? "";
  const arxivId = (/arxiv\.org/i.test(e.url ?? "") ? normalizeArxivId(e.url) : undefined) ?? normalizeArxivId(first.match(/arxiv:\s*\d{4}\.\d{4,5}(?:v\d+)?/i)?.[0]);
  const dois: string[] = [];
  const add = (d: string | undefined) => {
    if (d && !dois.includes(d) && !/^10\.48550\//.test(d)) dois.push(d);
  };
  add(doiFromUrl(e.url));
  for (const text of [e.metaSubject ?? "", e.metaTitle ?? "", first, e.pages[1]?.slice(0, AUTHOR_ZONE) ?? ""]) {
    for (const m of text.matchAll(/10\.\d{4,9}\/[^\s"<>]+/g)) add(normalizeDoi(m[0]));
  }
  return { arxivId, dois: dois.slice(0, 4) };
}

const FILE_WORDS = /^(full ?text|pdf|document|download|untitled|microsoft word|paper|main|article|slide|presentation)\b/i;

function asTitle(raw: string | undefined): string | undefined {
  const t = clean(raw)
    .replace(/\.(pdf|docx?|tex|dvi|indd)$/i, "")
    .replace(/_+/g, " ")
    .replace(/[*∗†‡§¶]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  // An address, a code or a file's working name is no title.
  if (!t || /^(https?:|www\.)|^\S+\.\S+\/\S+/i.test(t) || FILE_WORDS.test(t) || (!/\s/.test(t) && /[\d.-]/.test(t))) return undefined;
  return titleTokens(t).length ? t.slice(0, 250) : undefined;
}

/** What the title may be, the likeliest first. */
export function titleGuesses(e: StrayEvidence): string[] {
  const opening = (e.pages[0] ?? "").split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 5).join(" ");
  const out: string[] = [];
  for (const g of [asTitle(e.metaTitle), asTitle(e.headline), asTitle(e.filename), asTitle(e.title), asTitle(opening.slice(0, 200))]) {
    if (g && !out.some((o) => titleDice(o, g) >= 0.9)) out.push(g);
  }
  return out.slice(0, 4);
}

// ---------------------------------------------------------------------------------------------
// Looking papers up
// ---------------------------------------------------------------------------------------------

function arxivItems(xml: string | null): ZoteroData[] {
  const out: ZoteroData[] = [];
  for (const [, entry] of (xml ?? "").matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const tag = (name: string) => unescape(clean(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`).exec(entry)?.[1]));
    const id = normalizeArxivId(tag("id"));
    if (!id || !tag("title")) continue;
    out.push({
      itemType: "preprint",
      title: tag("title"),
      creators: [...entry.matchAll(/<name>([\s\S]*?)<\/name>/g)].map((m) => splitName(unescape(clean(m[1])))),
      date: tag("published").slice(0, 10),
      repository: "arXiv",
      archiveID: `arXiv:${id}`,
      DOI: `10.48550/arXiv.${id}`,
      url: `https://arxiv.org/abs/${id}`,
      abstractNote: cleanAbstract(tag("summary")) ?? "",
      libraryCatalog: "arXiv.org",
    });
  }
  return out;
}

const unescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&amp;/g, "&");

export function splitName(name: string): ZoteroData {
  const t = name.trim();
  if (t.includes(",")) return { creatorType: "author", firstName: t.slice(t.indexOf(",") + 1).trim(), lastName: t.slice(0, t.indexOf(",")).trim() };
  const at = t.lastIndexOf(" ");
  return at < 0 ? { creatorType: "author", name: t } : { creatorType: "author", firstName: t.slice(0, at), lastName: t.slice(at + 1) };
}

async function byArxivId(id: string, src: StraySources): Promise<ZoteroData | null> {
  return arxivItems(await src.getText(`https://export.arxiv.org/api/query?id_list=${encodeURIComponent(id)}&max_results=1`))[0] ?? null;
}

async function byDoi(doi: string, src: StraySources): Promise<ZoteroData | null> {
  return crossrefItem((await src.getJson(`https://api.crossref.org/works/${encodeURIComponent(doi)}`))?.message as CrossrefFull);
}

async function byWords(words: string, src: StraySources, rows = 20): Promise<ZoteroData[]> {
  const res = await src.getJson(`https://api.crossref.org/works?rows=${rows}&query.bibliographic=${encodeURIComponent(words.slice(0, 300))}`);
  return ((res?.message?.items ?? []) as CrossrefFull[]).map(crossrefItem).filter((x): x is Record<string, unknown> => x !== null);
}

/** The papers for what the owner typed: a DOI, an arXiv id or link, else the words of a title. */
export async function findRecords(typed: string, src: StraySources): Promise<ZoteroData[]> {
  const text = typed.trim();
  const arxiv = normalizeArxivId(/^\d{4}\.\d{4,5}(v\d+)?$/.test(text) ? `arXiv:${text}` : text);
  if (arxiv) return [await byArxivId(arxiv, src)].filter((x): x is ZoteroData => x !== null);
  const doi = doiFromUrl(text) ?? normalizeDoi(text.match(/10\.\d{4,9}\/\S+/)?.[0]);
  if (doi) return [await byDoi(doi, src)].filter((x): x is ZoteroData => x !== null);
  return (await byWords(text, src)).slice(0, 5);
}

/** The published record first, then a report, then a preprint. */
const standing = (d: ZoteroData) => (d.itemType === "preprint" || isPreprintDoi(d.DOI) ? 0 : ["report", "document", "thesis"].includes(d.itemType) ? 1 : 2);

export async function identifyStray(e: StrayEvidence, src: StraySources): Promise<StrayFound> {
  const unreadable = !e.pages.some((p) => titleTokens(p).length > 5);
  const beside = [e.pages[0]?.slice(0, 600), asTitle(e.filename), asTitle(e.title), asTitle(e.metaTitle)].map((t) => t?.match(ABOUT)?.[0]).find(Boolean);
  const isBeside = (d: ZoteroData) => Boolean(beside) && !fold(String(d.title)).includes(fold(beside!));
  const besideReason = `It reads like something about the paper, or beside it ("${beside}").`;

  const { arxivId, dois } = printedIds(e);
  const named: ZoteroData[] = [];
  // Named by an identifier on the page, but perhaps as a work it builds on, or the book it is a chapter of.
  const printed: ZoteroData[] = [];
  for (const look of [...(arxivId ? [() => byArxivId(arxivId, src)] : []), ...dois.map((d) => () => byDoi(d, src))]) {
    const d = await look();
    if (!d) continue;
    const at = onPages(e, d);
    if (at.title && (at.firstAuthor || !formatCreators(d.creators).length)) {
      const fromAddress = (arxivId && zoteroItemArxivId(d) === arxivId && /arxiv\.org/i.test(e.url ?? "")) || (d.DOI && doiFromUrl(e.url)?.toLowerCase() === String(d.DOI).toLowerCase());
      if (!isBeside(d) && d.itemType !== "book" && (fromAddress || !titleDoubts(e, d).length)) return { records: [d], sure: true, reasons: [] };
      printed.push(d);
    }
    // The address of an arXiv PDF says what it is even when its pages cannot be read.
    if (unreadable && arxivId) named.push(d);
  }
  if (named.length) return { records: named, sure: false, reasons: ["Its pages could not be read, so only its web address says what it is."] };

  const fits: ZoteroData[] = [...printed];
  const guesses = titleGuesses(e);
  for (const guess of guesses) {
    const author = asTitle(e.metaAuthor);
    for (const d of await byWords(author && !/library|acrobat|admin|user/i.test(author) ? `${guess} ${author}` : guess, src)) {
      if (fits.some((f) => f.DOI === d.DOI)) continue;
      const at = onPages(e, d);
      if (at.title && at.firstAuthor) fits.push(d);
    }
    if (fits.some((d) => titleTokens(d.title).length >= 4)) break;
  }
  if (!fits.length) {
    return { records: [], sure: false, reasons: [unreadable ? "Its pages could not be read." : "No published record matches its title and author."] };
  }
  // Asked again by what was found: another version of it (a journal's beside a working paper's) may not have come up.
  const first = fits[0];
  for (const d of await byWords(`${first.title} ${formatCreators(first.creators).slice(0, 3).join(" ")}`, src)) {
    if (!fits.some((f) => f.DOI === d.DOI) && onPages(e, d).title && onPages(e, d).firstAuthor) fits.push(d);
  }
  // The longest title on the page is the paper's own, not a shorter one inside it.
  const size = (d: ZoteroData) => new Set(titleTokens(d.title)).size;
  fits.sort((a, b) => size(b) - size(a) || standing(b) - standing(a));
  const best = fits[0];
  const reasons: string[] = [];
  if (isBeside(best)) reasons.push(besideReason);
  if (size(best) < 4 && !printed.includes(best)) reasons.push("It was found by a short title only.");
  if (!onPages(e, best).allAuthors) reasons.push("Not all of the authors are named on its first pages.");
  if (best.itemType === "book") reasons.push("It is a book, which has editions and parts.");
  reasons.push(...titleDoubts(e, best));
  if (fits.slice(1).some((d) => titleDice(d.title, best.title) >= 0.95 && standing(d) > 0)) reasons.push("It was published more than once under this title.");
  return { records: fits.slice(0, 5), sure: reasons.length === 0, reasons };
}

// ---------------------------------------------------------------------------------------------
// Where it belongs
// ---------------------------------------------------------------------------------------------

export interface StrayLibrary {
  /** Top level entries: no attachments or notes, none in the bin. */
  entries: ZoteroEntry[];
  attachments: ZoteroEntry[];
}

export const isStray = (i: ZoteroEntry): boolean => isPdfAttachment(i.data) && !i.data.parentItem && !i.data.deleted;

export function strayTarget(entry: ZoteroEntry, lib: StrayLibrary): StrayTarget {
  return {
    key: entry.key,
    title: String(entry.data.title ?? ""),
    authors: formatCreators(entry.data.creators),
    year: parseYear(entry.data.date),
    itemType: String(entry.data.itemType ?? ""),
    hasPdf: lib.attachments.some((a) => a.data.parentItem === entry.key && !a.data.deleted && isPdfAttachment(a.data)),
  };
}

/** The entry Zotero already has for a record, and how well it matches (3: same DOI, 2.5: same arXiv id, else by title). */
export function entryFor(d: ZoteroData, lib: StrayLibrary): { entry: ZoteroEntry; strength: number } | null {
  const rec = { title: d.title, authors: formatCreators(d.creators), year: parseYear(d.date), doi: zoteroItemDoi(d), arxiv_id: zoteroItemArxivId(d) };
  let best: { entry: ZoteroEntry; strength: number } | null = null;
  const rank = (x: { entry: ZoteroEntry; strength: number }) => x.strength + zoteroCopyPreference(x.entry.data);
  for (const entry of lib.entries) {
    const strength = matchStrength(rec, entry.data);
    if (strength && (!best || rank({ entry, strength }) > rank(best))) best = { entry, strength };
  }
  return best;
}

export function planStray(stray: ZoteroEntry, e: StrayEvidence, found: StrayFound, lib: StrayLibrary): StrayProposal {
  const marked = (stray.meta?.numChildren ?? 0) > 0;
  const twin = lib.attachments
    .filter((a) => stray.data.md5 && a.key !== stray.key && a.data.md5 === stray.data.md5 && !a.data.deleted)
    .map((a) => ({ copy: a, entry: lib.entries.find((x) => x.key === a.data.parentItem) }))
    .filter((t): t is { copy: ZoteroEntry; entry: ZoteroEntry } => Boolean(t.entry))
    .sort((a, b) => zoteroCopyPreference(b.entry.data) - zoteroCopyPreference(a.entry.data))[0];
  if (twin) {
    const target = strayTarget(twin.entry, lib);
    return marked
      ? { action: "attach", sure: false, reasons: ["The same file is already under this entry, but you have highlights on this copy."], target, options: found.records }
      : { action: "duplicate", sure: false, reasons: ["The same file is already under this entry."], target, copyOf: twin.copy.key, options: found.records };
  }

  const reasons = [...found.reasons];
  for (const d of found.records) {
    // Other versions of the likeliest paper may be in Zotero in its place; another paper may not.
    if (d !== found.records[0] && !sameTitle(d.title, found.records[0].title)) continue;
    const hit = entryFor(d, lib);
    if (!hit) continue;
    const target = strayTarget(hit.entry, lib);
    const own = zoteroItemDoi(hit.entry.data);
    const otherDoi = own && d.DOI && own.toLowerCase() !== String(d.DOI).toLowerCase();
    if (hit.strength < 2.5 && !sameTitle(hit.entry.data.title, d.title)) reasons.push("This entry's title is not quite the same.");
    else if (d !== found.records[0] || (hit.strength < 2.5 && (otherDoi || standing(hit.entry.data) !== standing(d)))) reasons.push("Zotero has another version of this paper.");
    if (hit.strength < 2.5 && !sameFirstAuthor(hit.entry.data.creators, d.creators)) reasons.push("This entry names another author, or none.");
    if (target.hasPdf) reasons.push("This entry has another PDF already.");
    return { action: "attach", sure: found.sure && reasons.length === 0, reasons, target, options: found.records.filter((r) => r !== d) };
  }
  if (!found.sure) {
    // Zotero may know it where the indexes do not, or hold the original of what they have as a reprint.
    const known = lib.entries
      .filter((x) => headedBy(e, String(x.data.title ?? "")) && onPages(e, x.data).firstAuthor)
      .sort((a, b) => titleTokens(b.data.title).length - titleTokens(a.data.title).length || zoteroCopyPreference(b.data) - zoteroCopyPreference(a.data))[0];
    if (known) {
      const target = strayTarget(known, lib);
      return { action: "attach", sure: false, reasons: ["Its first page names this entry's title and author.", ...(target.hasPdf ? ["This entry has another PDF already."] : [])], target, options: found.records };
    }
  }
  if (found.records.length) return { action: "create", sure: found.sure, reasons, item: found.records[0], options: found.records.slice(1) };
  return { action: null, sure: false, reasons, item: draftItem(e), options: [] };
}

/** What the PDF says of itself, for the owner to complete. */
export function draftItem(e: StrayEvidence): ZoteroData {
  const author = clean(e.metaAuthor);
  const people = author && !/library|acrobat|admin|user|converter/i.test(author) ? author.split(/\s*;\s*|\s+and\s+/).filter(Boolean) : [];
  const slides = e.pages.slice(0, 2).some((p) => /\b(keynote|slides|talk)\b/i.test(p.slice(0, 600))) || /keynote|slides|presentation/i.test(`${e.filename ?? ""} ${e.metaTitle ?? ""}`);
  const year =
    e.pages.join(" ").match(/(?:©|\(c\)|copyright)[^\d]{0,40}((?:19|20)\d{2})\b/i)?.[1] ??
    `${e.pages[0]?.slice(0, AUTHOR_ZONE) ?? ""} ${e.filename ?? ""}`.match(/(?<!\d)(?:19|20)\d{2}(?!\d)/)?.[0];
  // (The opening words run on past the title: only their first line may be it.)
  const line = asTitle((e.pages[0] ?? "").split("\n").find((l) => titleTokens(l).length));
  return {
    itemType: slides ? "presentation" : (e.pageCount ?? 0) > 150 ? "book" : "document",
    title: asTitle(e.metaTitle) ?? asTitle(e.headline) ?? line ?? asTitle(e.filename) ?? "",
    creators: people.map(splitName),
    ...(year ? { date: year } : {}),
    ...(e.url ? { url: e.url } : {}),
  };
}

/** The entry types the owner can choose from when no index knows the paper. */
export const HAND_TYPES = ["document", "journalArticle", "conferencePaper", "book", "bookSection", "report", "presentation", "thesis"] as const;

const TEXT_FIELDS = new Set(
  "title abstractNote publicationTitle journalAbbreviation volume issue pages date DOI ISSN ISBN url libraryCatalog proceedingsTitle conferenceName publisher place series seriesNumber bookTitle repository archiveID institution university".split(" ")
);

/** An item to be created, held to plain fields of sensible length: what a browser sends is not written to Zotero as it comes. */
export function cleanItem(raw: unknown): ZoteroData | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as ZoteroData;
  if (![...HAND_TYPES, "preprint"].includes(d.itemType)) return null;
  const out: ZoteroData = { itemType: d.itemType };
  for (const [k, v] of Object.entries(d)) if (TEXT_FIELDS.has(k) && typeof v === "string" && v.trim()) out[k] = v.trim().slice(0, k === "abstractNote" ? 20_000 : 1000);
  if (!out.title) return null;
  const s = (v: unknown) => (typeof v === "string" ? v.trim().slice(0, 200) : "");
  out.creators = (Array.isArray(d.creators) ? d.creators : [])
    .slice(0, 500)
    .map((c: ZoteroData) => {
      const creatorType = c?.creatorType === "editor" ? "editor" : "author";
      return s(c?.lastName) ? { creatorType, firstName: s(c.firstName), lastName: s(c.lastName) } : s(c?.name) ? { creatorType, name: s(c.name) } : null;
    })
    .filter(Boolean);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Doing it, and undoing it
// ---------------------------------------------------------------------------------------------

/** One request to the owner's Zotero library; `path` follows /users/<id>. */
export type ZoteroCall = (method: "GET" | "POST" | "PATCH", path: string, body?: unknown, version?: number) => Promise<{ status: number; json: any }>;

export type StrayAction = { kind: "attach"; itemKey: string } | { kind: "create"; item: ZoteroData } | { kind: "bin"; copyOf: string };

/** What was done, with what is needed to put it back. */
export interface StrayDone {
  kind: StrayAction["kind"];
  itemKey?: string;
  /** The entry was made for this PDF; its version then, to tell whether it was edited since. */
  created?: boolean;
  itemVersion?: number;
  /** The entry's title, to say where the PDF is. */
  title?: string;
  /** The collections the PDF stood in. */
  collections: string[];
  /** Who it was done for, until that is recorded beside it. */
  by?: "auto" | "owner";
}

/** The PDF is no longer a stray (filed, binned or deleted in Zotero since). */
export class StrayGoneError extends Error {}

const refused = (what: string, r: { status: number; json: unknown }) =>
  new Error(
    r.status === 403
      ? "The Zotero API key may not change the library. Give it write access at https://www.zotero.org/settings/keys."
      : r.status === 412
        ? `Zotero changed while ${what}; try again.`
        : `Zotero refused ${what} (HTTP ${r.status}).`
  );

const putInBin = (call: ZoteroCall, key: string, version?: number) => call("PATCH", `/items/${key}`, { deleted: 1 }, version);

/**
 * `before` is given what is about to be done, just ahead of the first change, for the caller to record: if
 * the run is then cut short, `recoverStray` can tell that it was done. It may throw to call it off.
 */
export async function fileStray(call: ZoteroCall, key: string, action: StrayAction, before?: (intent: StrayDone) => Promise<void>): Promise<StrayDone> {
  const now = await call("GET", `/items/${key}`);
  if (now.status === 404) throw new StrayGoneError("This PDF is no longer in Zotero.");
  if (now.status !== 200) throw refused("reading the PDF's record", now);
  const d = now.json.data as ZoteroData;
  if (!isStray({ key, data: d })) throw new StrayGoneError("This PDF has been filed or removed in Zotero since.");
  const collections: string[] = d.collections ?? [];

  if (action.kind === "bin") {
    // Only ever a second copy: the first must still be there, and nothing may have been marked on this one.
    const [copy, children] = [await call("GET", `/items/${action.copyOf}`), await call("GET", `/items/${key}/children`)];
    const c = copy.json?.data;
    if (copy.status !== 200 || c.deleted || !c.parentItem || !c.md5 || c.md5 !== d.md5) throw new Error("The other copy of this file is no longer in Zotero, so this one was kept.");
    if (children.status !== 200 || !Array.isArray(children.json) || children.json.length) throw new Error("There are highlights or notes on this copy, so it was kept.");
    await before?.({ kind: "bin", collections });
    const r = await putInBin(call, key, now.json.version);
    if (r.status >= 300) throw refused("moving the PDF to the bin", r);
    return { kind: "bin", collections };
  }

  let itemKey: string;
  let itemVersion: number | undefined;
  if (action.kind === "create") {
    await before?.({ kind: "create", collections });
    const r = await call("POST", "/items", [{ ...action.item, tags: [], collections, relations: {} }]);
    const made = r.json?.successful?.["0"];
    if (!made?.key) throw r.status >= 300 ? refused("making the entry", r) : new Error(`Zotero refused the entry: ${r.json?.failed?.["0"]?.message ?? "no reason given"}`);
    itemKey = made.key;
    itemVersion = made.version;
  } else {
    itemKey = action.itemKey;
    const entry = await call("GET", `/items/${itemKey}`);
    const e = entry.json?.data;
    if (entry.status !== 200) throw refused("reading the entry", entry);
    if (e.deleted || e.parentItem || ["attachment", "note", "annotation"].includes(e.itemType)) throw new Error("That entry is no longer in Zotero.");
    await before?.({ kind: "attach", itemKey, collections });
  }
  // A child item stands in no collection of its own: it is where its entry is.
  const moved = await call("PATCH", `/items/${key}`, { parentItem: itemKey, collections: [] }, now.json.version).catch((err: unknown) => err as Error);
  if (moved instanceof Error || moved.status >= 300) {
    // The answer may have been lost after the change was made: then the PDF is filed, and its entry must stay.
    const after = await call("GET", `/items/${key}`);
    if (after.status !== 200 || after.json.data.parentItem !== itemKey) {
      // Leave no empty entry behind.
      if (action.kind === "create") await putInBin(call, itemKey, itemVersion).catch(() => undefined);
      throw moved instanceof Error ? moved : refused("filing the PDF", moved);
    }
  }
  return { kind: action.kind, itemKey, ...(action.kind === "create" ? { created: true, itemVersion } : {}), collections };
}

/** What `before` recorded, and the run was then cut short: what was done of it, or null when the PDF is elsewhere. */
export async function recoverStray(call: ZoteroCall, key: string, intent: StrayDone): Promise<StrayDone | null> {
  const now = await call("GET", `/items/${key}`);
  if (now.status === 404) return null;
  if (now.status !== 200) throw refused("reading the PDF's record", now);
  const d = now.json.data as ZoteroData;
  if (intent.kind === "bin") return d.deleted && !d.parentItem ? intent : null;
  if (d.deleted || !d.parentItem) return null;
  if (intent.kind === "attach") return d.parentItem === intent.itemKey ? intent : null;
  const entry = await call("GET", `/items/${d.parentItem}`);
  if (entry.status !== 200 && entry.status !== 404) throw refused("reading the entry", entry);
  // (Its version at the time is not known, so undoing keeps the entry.)
  return entry.status === 200 && sameTitle(entry.json.data?.title, intent.title) ? { ...intent, itemKey: d.parentItem, created: true } : null;
}

/** Puts a PDF back as it was. An entry made for it goes to the bin, unless it has been used or edited since. */
export async function undoStray(call: ZoteroCall, key: string, done: StrayDone): Promise<{ entryKept: boolean }> {
  const now = await call("GET", `/items/${key}`);
  if (now.status === 404) throw new StrayGoneError("This PDF is no longer in Zotero.");
  if (now.status !== 200) throw refused("reading the PDF's record", now);
  if (done.kind === "bin") {
    const r = await call("PATCH", `/items/${key}`, { deleted: 0 }, now.json.version);
    if (r.status >= 300) throw refused("taking the PDF out of the bin", r);
    return { entryKept: false };
  }
  // Out already: an undo that was cut short, whose entry is still to be cleared away.
  if (now.json.data.parentItem) {
    if (now.json.data.parentItem !== done.itemKey) throw new StrayGoneError("This PDF has been moved in Zotero since, so it was left where it is.");
    const r = await call("PATCH", `/items/${key}`, { parentItem: false, collections: done.collections }, now.json.version);
    if (r.status >= 300) throw refused("taking the PDF out of the entry", r);
  }
  if (!done.created) return { entryKept: false };
  const [entry, children] = [await call("GET", `/items/${done.itemKey}`), await call("GET", `/items/${done.itemKey}/children`)];
  const untouched = entry.status === 200 && entry.json.version === done.itemVersion && children.status === 200 && Array.isArray(children.json) && children.json.length === 0;
  if (!untouched) return { entryKept: entry.status === 200 && !entry.json.data?.deleted };
  const binned = await putInBin(call, done.itemKey!, entry.json.version);
  return { entryKept: binned.status >= 300 };
}

// ---------------------------------------------------------------------------------------------
// The list kept in the database
// ---------------------------------------------------------------------------------------------

/** open: waiting. filed, binned: done, can be undone. left: the owner wants it left alone. gone: no longer a stray. */
export type StrayState = "open" | "filed" | "binned" | "left" | "gone";

export const CREATE_STRAYS_TABLE = `CREATE TABLE IF NOT EXISTS zotero_strays (
  attachment_key TEXT PRIMARY KEY,
  state          TEXT NOT NULL,
  name           TEXT NOT NULL,
  evidence       TEXT NOT NULL,
  found          TEXT NOT NULL,
  proposal       TEXT NOT NULL,
  done           TEXT,
  decided_by     TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
)`;

/** Key in the database's `meta` table: "auto" files the sure ones without asking; anything else asks. */
export const STRAY_MODE_KEY = "zotero_stray_filing";
