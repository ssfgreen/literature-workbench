// Books, chapters and awards: what the viewer marks on a work's title, and how it points the owner at
// the parts of a book worth reading (chapters to get through the library, or papers that stand in for it).
import type { Award, GuideChapter, ReadingGuide } from "@lit-workbench/core/schema";

export type BookKind = "book" | "chapter" | null;

/** "book" for a whole book or edited volume, "chapter" for a chapter in one, otherwise null. */
export function bookKind(work: { work_type?: string | null }): BookKind {
  if (work.work_type === "book") return "book";
  if (work.work_type === "chapter") return "chapter";
  return null;
}

/** The highest tier among a work's awards: "top" (best paper, outstanding paper) wins over "mention". */
export function awardTier(awards: Award[] | undefined | null): Award["tier"] | null {
  if (!awards || awards.length === 0) return null;
  return awards.some((a) => a.tier === "top") ? "top" : "mention";
}

/** One award as a phrase: "Best Paper, CHI 2024". */
export function formatAward(a: Award): string {
  const where = [a.venue, a.year].filter((x) => x !== undefined && x !== null && String(x).trim() !== "").join(" ");
  return where ? `${a.name}, ${where}` : a.name;
}

/** All of a work's awards for a tooltip, one per line. */
export function formatAwards(awards: Award[] | undefined | null): string {
  return (awards ?? []).map(formatAward).join("\n");
}

/** The chapters to read first: the core ones, or all of them when none is marked. */
export function coreChapters(guide: ReadingGuide | undefined | null): GuideChapter[] {
  const all = guide?.chapters ?? [];
  const core = all.filter((c) => c.priority !== "optional");
  return core.length > 0 ? core : all;
}

/**
 * What to type into library discovery for a chapter: its title with the book's title, so the search lands
 * on the book record (Primo seldom indexes chapter titles alone). Commas are field separators in Primo.
 */
export function chapterSearchWork(
  chapter: Pick<GuideChapter, "title">,
  book: { title: string; authors: string[] }
): { title: string; authors: string[] } {
  return { title: `${chapter.title} ${book.title}`.replace(/,/g, " ").replace(/\s+/g, " ").trim(), authors: book.authors };
}

/** True when a work has guidance worth showing. */
export function hasGuide(guide: ReadingGuide | undefined | null): guide is ReadingGuide {
  return !!guide && (!!guide.summary?.trim() || (guide.chapters?.length ?? 0) > 0 || (guide.proxies?.length ?? 0) > 0);
}

/** "Hutchins 1995", "Weick, Sutcliffe and Obstfeld 2005", "Nass et al. 1994". */
export function shortCite(p: { authors: string[]; year: number | null }): string {
  const surname = (a: string) => (a.includes(",") ? a.split(",")[0].trim() : a.trim().split(/\s+/).pop() || a);
  const names = p.authors.map(surname).filter(Boolean);
  const who =
    names.length === 0 ? "Unknown" : names.length === 1 ? names[0] : names.length === 2 ? `${names[0]} and ${names[1]}` : names.length === 3 ? `${names[0]}, ${names[1]} and ${names[2]}` : `${names[0]} et al.`;
  return `${who} ${p.year ?? "n.d."}`;
}

/** A work as the reading list needs it to tell books, chapters and papers apart. */
export interface ListWork {
  id: string;
  title: string;
  authors: string[];
  year: number | null;
  work_type?: string;
  doi?: string;
  zotero_item_key?: string;
  reading_guide?: ReadingGuide;
}

/** One chapter on the reading list: an entry that is itself a chapter, or a chapter a listed book's guide names. */
export interface ChapterLineData<E> {
  key: string;
  /** "Ch. 4", when it comes from a guide. */
  label?: string;
  title: string;
  pages?: string;
  doi?: string;
  /** The book it belongs to, when it comes from a guide. */
  book?: { id: string; title: string; authors: string[]; year: number | null };
  /** The catalogue work for the chapter, when there is one (an entry, or a guide chapter matched by DOI). */
  work?: ListWork;
  /** The reading list entry, when the chapter is on the list itself. */
  entry?: E;
  /** Its PDF can be had from Zotero: the matched work has a Zotero item. */
  inZotero: boolean;
}

/**
 * Split reading list entries into books, papers (anything not a book or a chapter) and chapters. Chapter
 * entries and the core chapters named by each listed book's guide become one-line chapter items; a guide
 * chapter whose DOI matches a chapter entry, or another guide chapter, is listed once.
 */
export function splitReadingList<E extends { item_id: string }>(
  entries: E[],
  works: Map<string, ListWork>
): { books: E[]; papers: E[]; chapters: Array<ChapterLineData<E>> } {
  const books: E[] = [];
  const papers: E[] = [];
  const chapters: Array<ChapterLineData<E>> = [];
  const byDoi = new Map<string, ListWork>();
  for (const w of works.values()) if (w.doi) byDoi.set(w.doi.toLowerCase(), w);
  // Chapter lines by DOI, so a chapter on the list and the same chapter in a book's guide make one line.
  const seen = new Map<string, ChapterLineData<E>>();
  const chapterEntries: E[] = [];
  for (const e of entries) {
    const w = works.get(e.item_id);
    const kind = w ? bookKind(w) : null;
    if (kind === "book") books.push(e);
    else if (kind === "chapter") chapterEntries.push(e);
    else papers.push(e);
  }
  for (const e of chapterEntries) {
    const w = works.get(e.item_id)!;
    const line: ChapterLineData<E> = { key: `entry:${e.item_id}`, title: w.title, doi: w.doi, work: w, entry: e, inZotero: !!w.zotero_item_key };
    if (w.doi) seen.set(w.doi.toLowerCase(), line);
    chapters.push(line);
  }
  for (const e of books) {
    const book = works.get(e.item_id)!;
    for (const c of coreChapters(book.reading_guide)) {
      const doi = c.doi?.toLowerCase();
      const bookRef = { id: book.id, title: book.title, authors: book.authors, year: book.year };
      const listed = doi ? seen.get(doi) : undefined;
      if (listed) {
        // Already a line: name the book it comes from, unless another listed book did first.
        if (!listed.book) Object.assign(listed, { label: c.label, pages: listed.pages ?? c.pages, book: bookRef });
        continue;
      }
      const matched = doi ? byDoi.get(doi) : undefined;
      const line: ChapterLineData<E> = {
        key: `guide:${book.id}:${c.label}:${c.title}`,
        label: c.label,
        title: c.title,
        pages: c.pages,
        doi: c.doi,
        book: bookRef,
        work: matched,
        inZotero: !!matched?.zotero_item_key,
      };
      if (doi) seen.set(doi, line);
      chapters.push(line);
    }
  }
  return { books, papers, chapters };
}
