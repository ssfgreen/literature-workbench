// When a screening candidate was added: Zotero's dateAdded for a paper the owner saved there,
// otherwise the date its record entered the screening log (its search run or Zotero import).
import type { PaperNode } from "../types";

export interface AddedDate {
  /** Milliseconds since the epoch, for sorting. */
  time: number;
  date: Date;
  from: "zotero" | "imported";
}

const parse = (s: string | undefined): Date | null => {
  if (!s) return null;
  // A bare YYYY-MM-DD is a calendar day: read it as local midnight, not UTC (which shows a day early west of UTC).
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  const d = day ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3])) : new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
};

export function addedOf(n: Pick<PaperNode, "zotero_added_at" | "imported_at">): AddedDate | null {
  const z = parse(n.zotero_added_at);
  if (z) return { time: z.getTime(), date: z, from: "zotero" };
  const i = parse(n.imported_at);
  if (i) return { time: i.getTime(), date: i, from: "imported" };
  return null;
}

/** "12 Dec", or "12 Dec 2025" outside the current year. */
export function shortAddedLabel(d: Date, now: Date = new Date()): string {
  return d.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: d.getFullYear() === now.getFullYear() ? undefined : "numeric",
  });
}
