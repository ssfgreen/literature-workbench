// Find on the graph: which works and authors a search names, for highlighting and the suggestion list.
// The graph keeps every work in place and lights up the matches, where the table filters them out.
import { stageOf, type PaperNode } from "../types.ts";
import type { AuthorIndex } from "./authorIdentity.ts";
import { searchTextOf } from "./unifiedFilters.ts";

/** Lower case, no accents, single spaces: so "Lopez" finds "López". */
export const foldText = (s: string): string =>
  s
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

/** Ids of the works a search matches, over the same fields as every view's search box. Null for no search. */
export function matchingWorkIds(works: PaperNode[], query: string): Set<string> | null {
  const q = query.trim().toLowerCase();
  if (!q) return null;
  const out = new Set<string>();
  for (const n of works) if (searchTextOf(n).includes(q)) out.add(n.id);
  return out;
}

/** Ids of the works one author wrote, among the works given. */
export function worksOfAuthor(works: PaperNode[], index: AuthorIndex, authorId: string): Set<string> {
  const out = new Set<string>();
  for (const n of works) if (index.byWork.get(n.id)?.includes(authorId)) out.add(n.id);
  return out;
}

const authorNameHit = (names: string[], q: string): 0 | 1 | 2 => {
  let best: 0 | 1 | 2 = 0;
  for (const raw of names) {
    const name = foldText(raw);
    if (!name.includes(q)) continue;
    // A word that starts with the search ranks above a hit inside a word.
    if (name.startsWith(q) || name.includes(" " + q)) return 2;
    best = 1;
  }
  return best;
};

/** Ids of the authors whose name, or any way their name is written, contains the search. Null for no search. */
export function matchingAuthorIds(index: AuthorIndex, query: string): Set<string> | null {
  const q = foldText(query);
  if (!q) return null;
  const out = new Set<string>();
  for (const a of index.authors.values()) if (authorNameHit([a.name, ...a.variants], q)) out.add(a.id);
  return out;
}

export interface AuthorSuggestion {
  kind: "author";
  id: string;
  name: string;
  /** works by this author among the works given */
  works: number;
}

export interface PaperSuggestion {
  kind: "paper";
  id: string;
  title: string;
  authors: string[];
  year: number | null;
}

export type FindSuggestion = AuthorSuggestion | PaperSuggestion;

/**
 * The suggestion list under the graph's search box: the best matching authors, then the best matching works.
 * Authors rank by a word-start hit, then by how many of the works shown they wrote. Works rank by a title hit,
 * then an author hit, then any other field; within each, the further along the pipeline and the more cited first.
 */
export function findSuggestions(
  works: PaperNode[],
  index: AuthorIndex | null,
  query: string,
  limits: { authors: number; papers: number } = { authors: 5, papers: 7 },
  /** Ranks authors with equal name hits, higher first (the author view passes citations here); by default their works shown. */
  authorRank?: (id: string) => number,
): FindSuggestion[] {
  const raw = query.trim().toLowerCase();
  const q = foldText(query);
  if (q.length < 2) return [];

  const authors: (AuthorSuggestion & { rank: number })[] = [];
  if (index) {
    const counts = new Map<string, number>();
    for (const n of works) for (const id of index.byWork.get(n.id) ?? []) counts.set(id, (counts.get(id) ?? 0) + 1);
    for (const a of index.authors.values()) {
      const c = counts.get(a.id) ?? 0;
      if (c === 0) continue;
      const hit = authorNameHit([a.name, ...a.variants], q);
      if (hit) authors.push({ kind: "author", id: a.id, name: a.name, works: c, rank: hit });
    }
    authors.sort((x, y) => y.rank - x.rank || (authorRank ? authorRank(y.id) - authorRank(x.id) : 0) || y.works - x.works || x.name.localeCompare(y.name));
  }

  const papers: { n: PaperNode; rank: number }[] = [];
  for (const n of works) {
    if (!searchTextOf(n).includes(raw) && !foldText(n.title).includes(q)) continue;
    const rank = foldText(n.title).includes(q) ? 3 : n.authors.some((a) => foldText(a).includes(q)) ? 2 : 1;
    papers.push({ n, rank });
  }
  papers.sort(
    (x, y) =>
      y.rank - x.rank ||
      stageOf(y.n) - stageOf(x.n) ||
      (y.n.local_in_degree ?? 0) - (x.n.local_in_degree ?? 0) ||
      (y.n.citation_count ?? 0) - (x.n.citation_count ?? 0) ||
      x.n.title.localeCompare(y.n.title),
  );

  return [
    ...authors.slice(0, limits.authors).map(({ rank: _rank, ...a }) => a),
    ...papers.slice(0, limits.papers).map(({ n }) => ({ kind: "paper" as const, id: n.id, title: n.title, authors: n.authors, year: n.year ?? null })),
  ];
}
