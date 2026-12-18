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
