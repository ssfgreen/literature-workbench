import type { PaperNode } from "../types.ts";

/**
 * Rank for sorting by the Source column, most in need of a link first: not in Zotero and no DOI (0),
 * not in Zotero with a DOI (1), in Zotero without a PDF (2), in Zotero (3). Unknown works sort last.
 */
export function sourceRank(work: Pick<PaperNode, "doi" | "zotero_item_key" | "zotero_status"> | null | undefined): number {
  if (!work) return 4;
  if (!work.zotero_item_key) return work.doi ? 1 : 0;
  return work.zotero_status === "in_zotero_no_pdf" ? 2 : 3;
}
