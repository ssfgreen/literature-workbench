// Author citation graph: who cites whom, counted from paper pairs inside the works shown.
// One citation is one paper pair (P cites Q); every author of P cites every author of Q once.
// Pure functions only, so they can be unit tested without a browser.
import { DISCIPLINE_ORDER, stageOf, type Discipline, type GraphEdge, type PaperNode } from "../types.ts";
import type { AuthorIndex } from "./authorIdentity.ts";
import { graphIndexOf } from "./graphIndex.ts";

export interface AuthorStat {
  id: string;
  name: string;
  ambiguous: boolean;
  papers: number;
  /** Paper pairs in which another author's paper cites a paper of this author (this author not on the citing paper). */
  cited: number;
  /** Like cited, but each citation is shared out among the cited paper's authors (1/n each). */
  citedSplit: number;
  /** Like cited, but only the cited paper's lead authors are credited: its first author, or its joint first authors. */
  citedLead: number;
  /** Sum of the global (OpenAlex or Semantic Scholar) citation counts of this author's works in scope. */
  globalCited: number;
  /** Paper pairs in which a paper of this author cites a paper they are not on. */
  citing: number;
  /** Paper pairs with this author on both papers. */
  selfCited: number;
  discipline: Discipline;
  /** The author's works in scope, in the order of the works array. */
  workIds: string[];
}

export interface AuthorLink {
  source: string;
  target: string;
  weight: number;
}

export interface AuthorGraphOptions {
  topN: number;
  minPapers: number;
  /** Infinity = all */
  linksPerAuthor: number;
  minWeight: number;
  /** Authors added to the shown set whatever their rank (a selected author outside the top). */
  extra?: string[];
}

export interface AuthorGraph {
  /** sorted by cited desc, then id */
  shown: AuthorStat[];
  /** authors passing minPapers with cited >= 1 */
  eligible: number;
  /** cited of the last shown author (of the ranked top, not counting extras) */
  citedFloor: number;
  /** drawn by default (backbone) */
  links: AuthorLink[];
  /** every link among shown authors with weight >= 1 */
  allLinks: AuthorLink[];
  /** stage 2 works in scope with exactly 6 authors: their lists may have been cut */
  truncatedWorks: number;
}

export interface Ranked {
  id: string;
  name: string;
  weight: number;
}

export const DEFAULT_AUTHOR_OPTIONS: AuthorGraphOptions = { topN: 150, minPapers: 2, linksPerAuthor: 3, minWeight: 2 };
export const TOP_CHOICES = [50, 100, 150, 300, 600];
export const PAPERS_CHOICES = [1, 2, 3, 5];
export const LINKS_CHOICES = [1, 3, 5, Infinity];
/** Candidate author lists are cut to this many names by the search pipeline. */
export const CANDIDATE_AUTHOR_CUT = 6;

interface Scope {
  edges: GraphEdge[];
  byId: Map<string, PaperNode>;
  /** distinct citing pairs with both works in scope, as [citing, cited] work ids */
  pairs: Array<[string, string]>;
}

const scopeCache = new WeakMap<PaperNode[], Scope>();

/** Works in scope by id and their citation pairs (cites edges only, no self loops, no repeats). Cached per works array. */
function scopeOf(works: PaperNode[], edges: GraphEdge[]): Scope {
  const hit = scopeCache.get(works);
  if (hit && hit.edges === edges) return hit;
  const byId = new Map(works.map((w) => [w.id, w]));
  const pairs: Array<[string, string]> = [];
  const seen = new Set<string>();
  for (const e of edges) {
    if (e.edge_type !== "cites" || e.source_id === e.target_id) continue;
    if (!byId.has(e.source_id) || !byId.has(e.target_id)) continue;
    const key = e.source_id + "\u0000" + e.target_id;
    if (seen.has(key)) continue;
    seen.add(key);
    pairs.push([e.source_id, e.target_id]);
  }
  const scope = { edges, byId, pairs };
  scopeCache.set(works, scope);
  return scope;
}

const NONE: string[] = [];
const NO_EDGES: number[] = [];

/** One key per paper, shared by duplicate records of it: the DOI, else the normalised title and year. */
function workKey(w: PaperNode): string {
  const doi = (w.doi ?? "").trim().toLowerCase().replace(/^https?:\/\/(dx\.)?doi\.org\//, "");
  if (doi) return `doi:${doi}`;
  const t = (w.title ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return t ? `t:${t}|${w.year ?? ""}` : `id:${w.id}`;
}

/** A work's lead authors as identity ids: its joint first authors where it marks them, else its first author. */
function leadIds(w: PaperNode, ids: string[], index: AuthorIndex): string[] {
  const out: string[] = [];
  for (const raw of w.lead_authors ?? []) {
    const id = index.idOfRaw.get(raw);
    if (id && ids.includes(id) && !out.includes(id)) out.push(id);
  }
  if (out.length === 0 && ids.length > 0) out.push(ids[0]);
  return out;
}

/** Pass 1: per author totals for the works in scope. */
export function authorStats(works: PaperNode[], edges: GraphEdge[], index: AuthorIndex): Map<string, AuthorStat> {
  const scope = scopeOf(works, edges);
  const stats = new Map<string, AuthorStat>();
  const discs = new Map<string, Map<Discipline, { n: number; best: number }>>();
  const globalByWork = new Map<string, Map<string, number>>();
  for (const w of works) {
    for (const id of index.byWork.get(w.id) ?? NONE) {
      let s = stats.get(id);
      if (!s) {
        const ident = index.authors.get(id);
        s = {
          id,
          name: ident?.name ?? id,
          ambiguous: ident?.ambiguous ?? false,
          papers: 0,
          cited: 0,
          citedSplit: 0,
          citedLead: 0,
          globalCited: 0,
          citing: 0,
          selfCited: 0,
          discipline: w.discipline,
          workIds: [],
        };
        stats.set(id, s);
        discs.set(id, new Map());
      }
      s.papers++;
      // The same paper can sit in the corpus under two ids (a library record and a candidate):
      // count it once, at its highest citation count.
      const gk = workKey(w);
      const gm = globalByWork.get(id) ?? new Map<string, number>();
      gm.set(gk, Math.max(gm.get(gk) ?? 0, w.citation_count ?? 0));
      globalByWork.set(id, gm);
      s.workIds.push(w.id);
      const dm = discs.get(id)!;
      const d = dm.get(w.discipline) ?? { n: 0, best: -1 };
      d.n++;
      d.best = Math.max(d.best, w.local_in_degree ?? 0);
      dm.set(w.discipline, d);
    }
  }
  for (const [id, gm] of globalByWork) {
    let sum = 0;
    for (const v of gm.values()) sum += v;
    stats.get(id)!.globalCited = sum;
  }
  for (const [id, dm] of discs) {
    let best: Discipline | null = null;
    let bestN = -1;
    let bestDeg = -1;
    for (const disc of DISCIPLINE_ORDER) {
      const d = dm.get(disc);
      if (!d) continue;
      if (d.n > bestN || (d.n === bestN && d.best > bestDeg)) {
        best = disc;
        bestN = d.n;
        bestDeg = d.best;
      }
    }
    if (best) stats.get(id)!.discipline = best;
  }
  const leadsOf = new Map<string, string[]>();
  for (const [p, q] of scope.pairs) {
    const P = index.byWork.get(p) ?? NONE;
    const Q = index.byWork.get(q) ?? NONE;
    let L = leadsOf.get(q);
    if (!L) leadsOf.set(q, (L = leadIds(scope.byId.get(q)!, Q, index)));
    for (const b of Q) {
      const s = stats.get(b);
      if (!s) continue;
      if (P.includes(b)) s.selfCited++;
      else {
        s.cited++;
        s.citedSplit += 1 / Q.length;
        if (L.includes(b)) s.citedLead++;
      }
    }
    for (const a of P) {
      if (Q.includes(a)) continue;
      const s = stats.get(a);
      if (s) s.citing++;
    }
  }
  return stats;
}

/**
 * How a citation is credited to the cited paper's authors: one full citation each, shared out among
 * them, or only to its lead authors (the first author, or the joint first authors a paper marks).
 */
export type AuthorCredit = "full" | "split" | "lead";
export const CREDIT_CHOICES: AuthorCredit[] = ["full", "split", "lead"];

const creditCache = new WeakMap<Map<string, AuthorStat>, Map<AuthorCredit, Map<string, AuthorStat>>>();

/**
 * The stats with cited set by the credit choice. With split credit, cited becomes citedSplit, so the
 * ranking, the table, node sizes and the finder all follow it. Cached per stats map.
 */
export function withCredit(stats: Map<string, AuthorStat>, credit: AuthorCredit): Map<string, AuthorStat> {
  if (credit === "full") return stats;
  let byCredit = creditCache.get(stats);
  if (!byCredit) creditCache.set(stats, (byCredit = new Map()));
  const hit = byCredit.get(credit);
  if (hit) return hit;
  const out = new Map<string, AuthorStat>();
  for (const [id, s] of stats) out.set(id, { ...s, cited: credit === "lead" ? s.citedLead : s.citedSplit });
  byCredit.set(credit, out);
  return out;
}

/** A citation count for display: whole numbers as they are, split credit to one decimal place. */
export const fmtCited = (n: number): string => n.toLocaleString("en-GB", { maximumFractionDigits: 1 });

const byCitedThenId = (a: AuthorStat, b: AuthorStat) => b.cited - a.cited || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Selects the shown authors and counts the links among them (pass 2), then picks the backbone. */
export function buildAuthorGraph(
  stats: Map<string, AuthorStat>,
  works: PaperNode[],
  edges: GraphEdge[],
  index: AuthorIndex,
  opts: AuthorGraphOptions,
): AuthorGraph {
  const eligibleList = [...stats.values()].filter((s) => s.papers >= opts.minPapers && s.cited >= 1).sort(byCitedThenId);
  const top = eligibleList.slice(0, Math.max(0, opts.topN));
  const citedFloor = top.length ? top[top.length - 1].cited : 0;
  const shownSet = new Set(top.map((s) => s.id));
  const shown = [...top];
  for (const id of opts.extra ?? []) {
    const s = stats.get(id);
    if (s && !shownSet.has(id)) {
      shownSet.add(id);
      shown.push(s);
    }
  }
  if (shown.length > top.length) shown.sort(byCitedThenId);

  const n = shown.length;
  const pos = new Map(shown.map((s, i) => [s.id, i]));
  const weights = new Map<number, number>();
  const scope = scopeOf(works, edges);
  for (const [p, q] of scope.pairs) {
    const P = index.byWork.get(p) ?? NONE;
    const Q = index.byWork.get(q) ?? NONE;
    for (const a of P) {
      const ia = pos.get(a);
      if (ia === undefined) continue;
      for (const b of Q) {
        if (a === b) continue;
        const ib = pos.get(b);
        if (ib === undefined) continue;
        const key = ia * n + ib;
        weights.set(key, (weights.get(key) ?? 0) + 1);
      }
    }
  }
  const allLinks: AuthorLink[] = [];
  const outOf: AuthorLink[][] = shown.map(() => []);
  const keys = [...weights.keys()].sort((x, y) => x - y);
  for (const key of keys) {
    const ia = Math.floor(key / n);
    const ib = key % n;
    const link = { source: shown[ia].id, target: shown[ib].id, weight: weights.get(key)! };
    allLinks.push(link);
    outOf[ia].push(link);
  }
  const citedOf = (id: string) => stats.get(id)?.cited ?? 0;
  const links: AuthorLink[] = [];
  for (const list of outOf) {
    const strong = list
      .filter((l) => l.weight >= opts.minWeight)
      .sort((x, y) => y.weight - x.weight || citedOf(y.target) - citedOf(x.target) || (x.target < y.target ? -1 : x.target > y.target ? 1 : 0));
    links.push(...strong.slice(0, opts.linksPerAuthor));
  }

  let truncatedWorks = 0;
  for (const w of works) if (stageOf(w) === 2 && (w.authors ?? []).length === CANDIDATE_AUTHOR_CUT) truncatedWorks++;

  return { shown, eligible: eligibleList.length, citedFloor, links, allLinks, truncatedWorks };
}

/** Works in scope that list the author. */
const worksOfAuthor = (id: string, works: PaperNode[], index: AuthorIndex): PaperNode[] =>
  works.filter((w) => (index.byWork.get(w.id) ?? NONE).includes(id));

const ranked = (m: Map<string, number>, index: AuthorIndex): Ranked[] =>
  [...m.entries()]
    .map(([id, weight]) => ({ id, name: index.authors.get(id)?.name ?? id, weight }))
    .sort((a, b) => b.weight - a.weight || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

/** Every author the selected author cites, and every author citing them, with weights. Not limited to shown authors. */
export function authorDetail(id: string, works: PaperNode[], edges: GraphEdge[], index: AuthorIndex): { cites: Ranked[]; citedBy: Ranked[] } {
  const scope = scopeOf(works, edges);
  const gi = graphIndexOf(edges);
  const cites = new Map<string, number>();
  const citedBy = new Map<string, number>();
  for (const w of worksOfAuthor(id, works, index)) {
    const outSeen = new Set<string>();
    for (const i of gi.out.get(w.id) ?? NO_EDGES) {
      const e = edges[i];
      if (e.edge_type !== "cites" || e.target_id === w.id || !scope.byId.has(e.target_id) || outSeen.has(e.target_id)) continue;
      outSeen.add(e.target_id);
      for (const b of index.byWork.get(e.target_id) ?? NONE) if (b !== id) cites.set(b, (cites.get(b) ?? 0) + 1);
    }
    const inSeen = new Set<string>();
    for (const i of gi.inc.get(w.id) ?? NO_EDGES) {
      const e = edges[i];
      if (e.edge_type !== "cites" || e.source_id === w.id || !scope.byId.has(e.source_id) || inSeen.has(e.source_id)) continue;
      inSeen.add(e.source_id);
      for (const a of index.byWork.get(e.source_id) ?? NONE) if (a !== id) citedBy.set(a, (citedBy.get(a) ?? 0) + 1);
    }
  }
  return { cites: ranked(cites, index), citedBy: ranked(citedBy, index) };
}

/** The paper pairs behind the link a → b: a's papers citing b's papers, as work ids. */
export function pairsBetween(
  a: string,
  b: string,
  works: PaperNode[],
  edges: GraphEdge[],
  index: AuthorIndex,
): Array<{ citing: string; cited: string }> {
  if (a === b) return [];
  const scope = scopeOf(works, edges);
  const gi = graphIndexOf(edges);
  const out: Array<{ citing: string; cited: string }> = [];
  for (const w of worksOfAuthor(a, works, index)) {
    const seen = new Set<string>();
    for (const i of gi.out.get(w.id) ?? NO_EDGES) {
      const e = edges[i];
      if (e.edge_type !== "cites" || e.target_id === w.id || !scope.byId.has(e.target_id) || seen.has(e.target_id)) continue;
      seen.add(e.target_id);
      if ((index.byWork.get(e.target_id) ?? NONE).includes(b)) out.push({ citing: w.id, cited: e.target_id });
    }
  }
  return out;
}

/** What node size follows: citations from other authors in the works shown, or global citation counts. */
export type AuthorSizeBy = "local" | "global";

export const sizeValueOf = (s: AuthorStat, by: AuthorSizeBy): number => (by === "global" ? s.globalCited : s.cited);
