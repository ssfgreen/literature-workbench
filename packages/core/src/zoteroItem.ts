// Reading the fields of a Zotero Web API item that matching needs (authors, year, DOI, arXiv id),
// and the match rule between a Zotero item and a corpus record. The CLI worker (zoteroIngest.ts) and
// the viewer's resync endpoint (apps/web/api/_zotero.js) both go through these, so they link the
// same items.
import { zoteroMatchStrength, type MatchableRecord, type MatchableZoteroItem } from "./match.ts";
import { normalizeArxivId, normalizeAuthors, normalizeDoi } from "./normalize.ts";

export interface ZoteroCreator {
  firstName?: string;
  lastName?: string;
  name?: string;
  creatorType?: string;
}

/** The fields of a Zotero item's `data` that these helpers read. */
export interface ZoteroMatchData {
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

/**
 * A Zotero item's DOI: its DOI field, else one on a "DOI:" line of Extra, else one in a publisher's
 * /doi/ link (journals.sagepub.com/doi/epub/10.1177/..., dl.acm.org/doi/10.1145/...). A paper saved
 * from the publisher's reader often arrives as a web page whose DOI field is empty.
 */
export function zoteroItemDoi(d: Pick<ZoteroMatchData, "DOI" | "url" | "extra"> | null | undefined): string | undefined {
  if (!d) return undefined;
  const fromField = normalizeDoi(d.DOI);
  if (fromField) return fromField;
  const fromExtra = normalizeDoi(d.extra?.match(/^\s*DOI:\s*(\S+)/im)?.[1]);
  if (fromExtra) return fromExtra;
  const fromUrl = d.url?.match(/\/doi\/(?:(?:abs|full|pdf|epdf|epub|book|reader)\/)?(10\.\d{4,9}\/[^?#\s]+)/i)?.[1];
  if (!fromUrl) return undefined;
  let decoded = fromUrl;
  try {
    decoded = decodeURIComponent(fromUrl);
  } catch {
    // A stray % in the link: use it as it is.
  }
  return normalizeDoi(decoded);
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
