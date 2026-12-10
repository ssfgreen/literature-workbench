// Which record owns each external identifier (DOI, OpenAlex, Semantic Scholar, arXiv).
//
// Enrichment fills a record's identifiers from an API hit. OpenAlex and Semantic Scholar sometimes
// merge two works (a preprint and a different published paper by the same authors), so a hit for
// one record can carry another record's DOI or ids. Filling from such a hit copies one paper's
// identity onto another. `conflictOf` finds that case so the caller can skip the whole hit.
import type { Paper } from "./schema.ts";

/** Writes a line to stderr (console.error) without needing the DOM or Node type libraries. */
const stderrLine = (line: string): void => (globalThis as { console?: { error(msg: string): void } }).console?.error(line);

export const ID_FIELDS = ["doi", "openalex_id", "s2_id", "arxiv_id"] as const;
export type IdField = (typeof ID_FIELDS)[number];
export type IdHit = Partial<Record<IdField, string | undefined | null>>;

export interface IdConflict {
  field: IdField;
  value: string;
  /** Records that already hold this value. */
  owners: string[];
}

export function normalizeId(field: IdField, value: string): string {
  const v = value.trim();
  if (field === "doi") return v.toLowerCase().replace(/^https?:\/\/(dx\.)?doi\.org\//, "");
  if (field === "arxiv_id") return v.toLowerCase().replace(/^arxiv:/, "").replace(/v\d+$/, "");
  if (field === "openalex_id") return v.replace(/^https?:\/\/openalex\.org\//i, "").toUpperCase();
  return v.toLowerCase();
}

export class IdClaims {
  private owners = new Map<string, Set<string>>();

  constructor(papers: Iterable<Paper>) {
    for (const p of papers) this.record(p);
  }

  private key(field: IdField, value: string): string {
    return `${field}:${normalizeId(field, value)}`;
  }

  /** Note every identifier `p` holds now (call again after filling fields on `p`). */
  record(p: Paper): void {
    for (const f of ID_FIELDS) {
      const v = p[f];
      if (!v) continue;
      const k = this.key(f, v);
      const set = this.owners.get(k) ?? new Set<string>();
      set.add(p.id);
      this.owners.set(k, set);
    }
  }

  ownersOf(field: IdField, value: string): string[] {
    return [...(this.owners.get(this.key(field, value)) ?? [])];
  }

  /**
   * The first identifier in `hit` that other records hold and `p` does not, or null.
   * A value `p` already shares with others (an existing duplicate) is not a new conflict.
   */
  conflictOf(p: Paper, hit: IdHit): IdConflict | null {
    for (const f of ID_FIELDS) {
      const v = hit[f];
      if (!v) continue;
      const owners = this.ownersOf(f, v);
      if (owners.length && !owners.includes(p.id)) return { field: f, value: v, owners };
    }
    return null;
  }

  /**
   * True when `hit` may be applied to `p`. Otherwise logs why it was skipped and returns false.
   */
  allow(p: Paper, hit: IdHit, source: string, log: (line: string) => void = stderrLine): boolean {
    const c = this.conflictOf(p, hit);
    if (!c) return true;
    log(`[${source}] skipped hit for ${p.id}: ${c.field} ${c.value} already belongs to ${c.owners.join(", ")}`);
    return false;
  }
}
