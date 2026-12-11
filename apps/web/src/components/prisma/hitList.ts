import type { SearchRunHit } from "../../types";

// Sorting and grouping for the hits of one search run (PRISMA Log). Pure, so it can be unit tested.

export type HitSortField = "rank" | "year" | "author" | "citations" | "venue";
export type HitGroupBy = "none" | "year" | "venue";

/** A case and whitespace insensitive venue key; "" when the work has no venue. */
export const venueKey = (h: SearchRunHit): string => (h.venue ?? "").trim().replace(/\s+/g, " ").toLowerCase();

/** The default direction when a field is first chosen: rank #1 to N, author and venue A to Z, year and citations high to low. */
export const defaultSortAsc = (field: HitSortField): boolean => field === "rank" || field === "author" || field === "venue";

export function sortHits(list: SearchRunHit[], hitSortField: HitSortField, hitSortAsc: boolean): SearchRunHit[] {
  const arr = [...list];
  const dir = hitSortAsc ? 1 : -1;
  arr.sort((a, b) => {
    if (hitSortField === "year") {
      const ya = a.year ?? (hitSortAsc ? 9999 : -9999);
      const yb = b.year ?? (hitSortAsc ? 9999 : -9999);
      if (ya !== yb) return (ya - yb) * dir;
      return a.rank - b.rank;
    }
    if (hitSortField === "author") {
      const aa = (a.authors[0] || "zzzz").toLowerCase();
      const ab = (b.authors[0] || "zzzz").toLowerCase();
      const cmp = aa.localeCompare(ab);
      if (cmp !== 0) return cmp * dir;
      return (b.year ?? 0) - (a.year ?? 0);
    }
    if (hitSortField === "venue") {
      const va = venueKey(a);
      const vb = venueKey(b);
      // Works with no venue always sink to the bottom, whichever direction.
      if (!va !== !vb) return va ? -1 : 1;
      const cmp = va.localeCompare(vb);
      if (cmp !== 0) return cmp * dir;
      return a.rank - b.rank;
    }
    if (hitSortField === "citations") {
      const ca = a.citation_count ?? -1;
      const cb = b.citation_count ?? -1;
      if (ca !== cb) return (ca - cb) * dir;
      return a.rank - b.rank;
    }
    return (a.rank - b.rank) * dir;
  });
  return arr;
}

export interface HitGroup {
  key: string;
  label: string;
  hits: SearchRunHit[];
}

/** Split an already sorted list into Year or Venue groups, keeping the sort order inside each group. */
export function groupHits(list: SearchRunHit[], hitGroupBy: HitGroupBy, hitSortField: HitSortField, hitSortAsc: boolean): HitGroup[] {
  if (hitGroupBy === "none") return [{ key: "all", label: "", hits: list }];
  const groups = new Map<string, HitGroup>();
  for (const h of list) {
    let key: string;
    let label: string;
    if (hitGroupBy === "year") {
      key = h.year != null ? String(h.year) : "";
      label = h.year != null ? String(h.year) : "Unknown year";
    } else {
      key = venueKey(h);
      label = key ? (h.venue ?? "").trim() : "Unknown venue";
    }
    const g = groups.get(key);
    if (g) g.hits.push(h);
    else groups.set(key, { key, label, hits: [h] });
  }
  const arr = [...groups.values()];
  arr.sort((a, b) => {
    // The unknown bucket always goes last.
    if (!a.key !== !b.key) return a.key ? -1 : 1;
    if (hitGroupBy === "year") {
      // Newest first, unless the list is sorted by year oldest first.
      const asc = hitSortField === "year" && hitSortAsc;
      return (Number(a.key) - Number(b.key)) * (asc ? 1 : -1);
    }
    // Venues A to Z, unless the list is sorted by venue Z to A.
    const desc = hitSortField === "venue" && !hitSortAsc;
    return a.key.localeCompare(b.key) * (desc ? -1 : 1);
  });
  return arr;
}
