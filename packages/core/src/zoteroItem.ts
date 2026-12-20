// Reading the fields of a Zotero Web API item that matching needs (authors, year, DOI, arXiv id),
// and the match rule between a Zotero item and a corpus record. The CLI worker (zoteroIngest.ts) and
// the viewer's resync endpoint (apps/web/api/_zotero.js) both go through these, so they link the
// same items.
import { isPreprintDoi, zoteroMatchStrength, type MatchableRecord, type MatchableZoteroItem } from "./match.ts";
import { normalizeArxivId, normalizeAuthors, normalizeDoi } from "./normalize.ts";

export interface ZoteroCreator {
  firstName?: string;
  lastName?: string;
  name?: string;
  creatorType?: string;
}

/** The fields of a Zotero item's `data` that these helpers read. */
export interface ZoteroMatchData {
  itemType?: string;
  title?: string;
  creators?: ZoteroCreator[];
  date?: string;
  DOI?: string;
  url?: string;
  extra?: string;
  archiveID?: string;
  tags?: Array<{ tag: string }>;
}

export function parseYear(dateStr?: string | null): number | null {
  if (!dateStr) return null;
  const m = dateStr.match(/\b(19\d{2}|20\d{2})\b/);
  return m ? Number(m[1]) : null;
}

/** Author (and editor) names of a Zotero item, as "First Last". */
export function formatCreators(creators?: ZoteroCreator[]): string[] {
  if (!creators) return [];
  return normalizeAuthors(
    creators
      .filter((c) => !c.creatorType || c.creatorType === "author" || c.creatorType === "editor")
      .map((c) => (c.name ? c.name : [c.firstName, c.lastName].filter(Boolean).join(" ").trim()))
      .filter(Boolean)
  );
}

export const isPdfAttachment = (d: { itemType?: string; contentType?: string; filename?: string } | null | undefined): boolean =>
  d?.itemType === "attachment" && (d.contentType === "application/pdf" || /\.pdf$/i.test(d.filename ?? ""));

/** The arXiv id a Zotero item carries in its URL, Extra field, archive id, tags or DOI. */
export function zoteroItemArxivId(d: ZoteroMatchData | null | undefined): string | undefined {
  if (!d) return undefined;
  return normalizeArxivId(`${d.url ?? ""} ${d.extra ?? ""} ${d.archiveID ?? ""} ${(d.tags ?? []).map((t) => t.tag).join(" ")}`) ?? normalizeArxivId(d.DOI);
}

/** Item types for a saved web page rather than a work: a copy of a paper saved this way has no PDF. */
const WEB_ITEM_TYPES = new Set(["webpage", "blogPost", "document", "forumPost"]);

/** Whether a Zotero item is a saved web page (or blog post, or bare document) rather than a work's own record. */
export function isWebPageItem(d: { itemType?: string } | null | undefined): boolean {
  return WEB_ITEM_TYPES.has(d?.itemType ?? "");
}

/**
 * How much to prefer one Zotero copy of a work over another that matches as well: the published
 * record (0.01), then a preprint record (0.005), then a saved web page of it (0), which has no PDF of
 * its own. A tie-break only: small next to a match strength or a PDF bonus.
 */
export function zoteroCopyPreference(d: { itemType?: string; DOI?: string } | null | undefined): number {
  if (!d || isWebPageItem(d)) return 0;
  return d.itemType !== "preprint" && !isPreprintDoi(d.DOI) ? 0.01 : 0.005;
}

/**
 * A Zotero item's DOI: its DOI field, else one on a "DOI:" line of Extra, else one in a publisher's
 * /doi/ link (journals.sagepub.com/doi/epub/10.1177/..., dl.acm.org/doi/10.1145/...). A paper saved
 * from the publisher's reader often arrives as a web page whose DOI field is empty. A chapter's link
 * often points at its book, so a book section takes a DOI from its own fields only.
 */
export function zoteroItemDoi(d: (Pick<ZoteroMatchData, "DOI" | "url" | "extra"> & { itemType?: string }) | null | undefined): string | undefined {
  if (!d) return undefined;
  const fromField = normalizeDoi(d.DOI);
  if (fromField) return fromField;
  const fromExtra = normalizeDoi(d.extra?.match(/^\s*DOI:\s*(\S+)/im)?.[1]);
  if (fromExtra) return fromExtra;
  if (d.itemType === "bookSection") return undefined;
  return doiFromUrl(d.url);
}

/** The DOI in a doi.org link or a publisher's /doi/ link, without the view the link names after it (/full, /abstract, /html, ...). */
export function doiFromUrl(url: string | null | undefined): string | undefined {
  const resolver = url?.match(/^\s*https?:\/\/(?:dx\.)?doi\.org\/(10\.\d{4,9}\/[^?#\s]+)/i);
  const m = resolver ?? url?.match(/\/doi\/(?:(?:abs|full|pdf|epdf|epub|reader|pdfdirect)\/)?(10\.\d{4,9}\/[^?#\s]+)/i);
  if (!m) return undefined;
  let raw = m[1];
  try {
    raw = decodeURIComponent(raw);
  } catch {
    // A stray % in the link: use it as it is.
  }
  for (;;) {
    const next = raw.replace(/\/+$/, "").replace(/\/(?:full|abstract|abs|html|pdf|epdf|epub|references|figures|summary|meta|info)$/i, "");
    if (next === raw) break;
    raw = next;
  }
  return normalizeDoi(raw);
}

/** What `zoteroMatchStrength` needs from a Zotero item. */
export function matchableZoteroItem(d: ZoteroMatchData | null | undefined): MatchableZoteroItem {
  return {
    title: d?.title ?? "",
    authors: formatCreators(d?.creators),
    year: parseYear(d?.date),
    doi: zoteroItemDoi(d),
    arxivId: zoteroItemArxivId(d),
  };
}

/** How well a Zotero item's data matches a record (see `zoteroMatchStrength`). */
export function matchStrength(
  rec: { title?: string | null; authors?: string[] | null; year?: number | null; doi?: string | null; arxiv_id?: string | null },
  d: ZoteroMatchData | null | undefined
): number {
  const record: MatchableRecord = {
    title: rec.title ?? "",
    authors: rec.authors ?? undefined,
    year: rec.year ?? null,
    doi: normalizeDoi(rec.doi),
    arxiv_id: rec.arxiv_id || undefined,
  };
  return zoteroMatchStrength(record, matchableZoteroItem(d));
}
