// Links project entries to catalogue works. Pure: no network, no storage.
// Rules, first that yields a node wins: hand override, DOI, arXiv id, title (with year and author checks).
import type { PaperNode } from "../types.ts";
import type { ProjectCompanion, ProjectEntry, ProjectSeed } from "./projectTypes.ts";

export type MatchHow = "override" | "doi" | "arxiv" | "title";
export interface CatalogueLink {
  node: PaperNode;
  how: MatchHow;
}
export type Availability = "library" | "candidate" | "none";

const fold = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "");

/** NFKD, marks stripped, lower case, every run of other characters to one space. */
export function normaliseTitle(s: string): string {
  return fold(s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** Lower case, no resolver prefix, no trailing full stop. */
export function normaliseDoi(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\/(dx\.)?doi\.org\//, "")
    .replace(/^doi:\s*/, "")
    .replace(/\.$/, "");
}

/** An arXiv id without a version suffix or an "arXiv:" prefix. */
export function normaliseArxiv(s: string): string {
  return s.trim().toLowerCase().replace(/^arxiv:\s*/, "").replace(/v\d+$/, "");
}

const ARXIV_DOI = /^10\.48550\/arxiv\.(.+)$/;

const stageOf = (n: PaperNode): number => n.stage ?? 3;

/** Last name of an entry's first author, as printed in the list ("Biesta, G." gives "Biesta"). */
export function firstSurname(authors: string): string {
  const first = authors.split(",")[0].trim();
  return first.includes(" ") && !authors.includes(",") ? first.split(/\s+/)[0] : first;
}

function surnameInAuthor(surname: string, author: string | undefined): boolean {
  if (!author) return false;
  const s = fold(surname).toLowerCase().replace(/[^a-z\s-]/g, "").trim();
  if (!s) return false;
  const a = fold(author).toLowerCase().replace(/[^a-z\s-]/g, " ");
  return new RegExp(`(^|[\\s-])${s.replace(/[-\s]+/g, "[-\\s]+")}($|[\\s-])`).test(a);
}

interface Index {
  byDoi: Map<string, PaperNode[]>;
  byArxiv: Map<string, PaperNode[]>;
  byTitle: Map<string, PaperNode[]>;
  byId: Map<string, PaperNode>;
}

const push = (m: Map<string, PaperNode[]>, k: string, n: PaperNode) => {
  const l = m.get(k);
  if (l) l.push(n);
  else m.set(k, [n]);
};

const indexes = new WeakMap<readonly PaperNode[], Index>();

function indexOf(nodes: readonly PaperNode[]): Index {
  let ix = indexes.get(nodes);
  if (ix) return ix;
  ix = { byDoi: new Map(), byArxiv: new Map(), byTitle: new Map(), byId: new Map() };
  for (const n of nodes) {
    ix.byId.set(n.id, n);
    if (n.doi) {
      const d = normaliseDoi(n.doi);
      push(ix.byDoi, d, n);
      const a = ARXIV_DOI.exec(d);
      if (a) push(ix.byArxiv, normaliseArxiv(a[1]), n);
    }
    if (n.arxiv_id) push(ix.byArxiv, normaliseArxiv(n.arxiv_id), n);
    if (n.title) push(ix.byTitle, normaliseTitle(n.title), n);
  }
  indexes.set(nodes, ix);
  return ix;
}

/** 0: the titles are equal. 1: one begins with the other ("... (Science)" added to a title). 2: neither. */
function titleTier(nodeTitle: string, t: string): number {
  const n = normaliseTitle(nodeTitle);
  if (n === t) return 0;
  return t && (n.startsWith(`${t} `) || t.startsWith(`${n} `)) ? 1 : 2;
}

/** Several nodes: the closest title (equal, then one beginning with the other), then the highest stage, then the lowest id. */
function pick(nodes: PaperNode[], title: string): PaperNode {
  const t = normaliseTitle(title);
  return [...nodes].sort((a, b) => {
    const ta = titleTier(a.title, t);
    const tb = titleTier(b.title, t);
    if (ta !== tb) return ta - tb;
    if (stageOf(a) !== stageOf(b)) return stageOf(b) - stageOf(a);
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  })[0];
}

type Citable = Pick<ProjectEntry, "authors" | "year" | "title" | "doi"> & { arxiv?: string; match?: ProjectEntry["match"] };

function link(c: Citable, ix: Index): CatalogueLink | null {
  if (c.match) {
    const n = ix.byId.get(c.match.catalogue_id);
    if (n) return { node: n, how: "override" };
  }
  if (c.doi) {
    const l = ix.byDoi.get(normaliseDoi(c.doi));
    if (l?.length) return { node: pick(l, c.title), how: "doi" };
  }
  if (c.arxiv) {
    const l = ix.byArxiv.get(normaliseArxiv(c.arxiv));
    if (l?.length) return { node: pick(l, c.title), how: "arxiv" };
  }
  const cands = (ix.byTitle.get(normaliseTitle(c.title)) ?? []).filter(
    (n) => n.year != null && Math.abs(n.year - c.year) <= 1 && surnameInAuthor(firstSurname(c.authors), n.authors?.[0]),
  );
  if (cands.length) return { node: pick(cands, c.title), how: "title" };
  return null;
}

const memo = new WeakMap<readonly PaperNode[], WeakMap<ProjectSeed, Map<string, CatalogueLink>>>();

/** Entry id to catalogue link, for the entries that have one. Memoised per `nodes` array and seed. */
export function resolveEntries(seed: ProjectSeed, nodes: readonly PaperNode[]): Map<string, CatalogueLink> {
  let perSeed = memo.get(nodes);
  if (!perSeed) memo.set(nodes, (perSeed = new WeakMap()));
  const hit = perSeed.get(seed);
  if (hit) return hit;
  const ix = indexOf(nodes);
  const out = new Map<string, CatalogueLink>();
  for (const e of seed.entries) {
    const l = link(e, ix);
    if (l) out.set(e.id, l);
  }
  perSeed.set(seed, out);
  return out;
}

/** A companion work is matched the same way, for a link only. */
export function resolveCompanion(c: ProjectCompanion, nodes: readonly PaperNode[]): CatalogueLink | null {
  return link(c, indexOf(nodes));
}

export function availabilityOf(l: CatalogueLink | undefined | null): Availability {
  if (!l) return "none";
  return stageOf(l.node) >= 3 ? "library" : "candidate";
}

export const AVAILABILITY_LABELS: Record<Availability, string> = {
  library: "In library",
  candidate: "Candidate",
  none: "Not in catalogue",
};

/** Every DOI that more than one node carries, with the nodes (for the match report). */
export function duplicateDois(nodes: readonly PaperNode[]): Array<{ doi: string; nodes: PaperNode[] }> {
  const out: Array<{ doi: string; nodes: PaperNode[] }> = [];
  for (const [doi, l] of indexOf(nodes).byDoi) if (l.length > 1) out.push({ doi, nodes: l });
  return out.sort((a, b) => (a.doi < b.doi ? -1 : 1));
}

/** The identifier to search a store for: DOI link, arXiv link, URL, or the title. */
export function entryIdentifier(e: ProjectEntry): string {
  if (e.doi) return `https://doi.org/${e.doi}`;
  if (e.arxiv) return `https://arxiv.org/abs/${e.arxiv}`;
  if (e.url) return e.url;
  return e.title;
}
