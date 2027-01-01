// Whether a work is in the owner's Zotero library: the one answer every part of the workbench shows.
//
// A work is "linked" when a Zotero item is known for it. That item is known in one of three ways, tried
// in this order wherever the question is asked:
//
//   1. the record's own `zotero_item_key` (written by `lit zotero sync` and by /api/zotero-resync);
//   2. another record of the same work, by DOI or arXiv id, that has one (`inheritZoteroLinks`): the
//      database holds more than one record of some works, and the sync links only one of them;
//   3. Zotero itself, asked there and then (`checkPaperInZotero` behind /api/zotero-pdf), for a work
//      shown on its own: the records are only as fresh as the last sync.
//
// Which Zotero item is the work's is decided by `zoteroMatchStrength` (match.ts) on the site and in
// `lit zotero ingest`. `lit zotero sync` looks titles up its own way and applies the same refusal
// (`namesAnotherWork`): a like-titled item with another DOI or arXiv id and another first author.
//
// "absent" is said only when Zotero was asked and had no such item, or, in a long list, of what the last
// sync found. When the question could not be answered (the database or Zotero did not reply) the state
// is "unknown", and the screen says that instead of "Not in Zotero".
import { recordArxivId } from "./match.ts";
import { normalizeDoi } from "./normalize.ts";

/** linked: a Zotero item is known. absent: Zotero has none. unknown: it could not be checked. */
export type ZoteroLinkState = "linked" | "absent" | "unknown";

/** The fields of a record that say where it is in Zotero. */
export interface ZoteroLinkFields {
  zotero_item_key?: string | null;
  zotero_pdf_key?: string | null;
  zotero_pdf_synced?: boolean | null;
  /** The link is another record's of the same work (inheritZoteroLinks), not yet this record's own. */
  zotero_link_inherited?: boolean;
}

/** What names a work, whichever record of it this is. */
export interface WorkIdentity {
  doi?: string | null;
  arxiv_id?: string | null;
}

/** A Zotero item or attachment key. */
export const ZOTERO_KEY_PATTERN = /^[A-Z0-9]{8}$/;

/** The link that opens an item in the Zotero app, or null when the key is not one. */
export function zoteroSelectUrl(key: string | null | undefined): string | null {
  return typeof key === "string" && ZOTERO_KEY_PATTERN.test(key) ? `zotero://select/library/items/${key}` : null;
}

/**
 * The identifiers two records of one work share: "doi:<doi>" and "arxiv:<id>" (without its version, and
 * read from an arXiv DOI too, so a preprint record and a published one with its arXiv id meet).
 */
export function workIdentityKeys(rec: WorkIdentity | null | undefined): string[] {
  if (!rec) return [];
  const out: string[] = [];
  const doi = normalizeDoi(rec.doi);
  if (doi) out.push(`doi:${doi}`);
  const arxiv = recordArxivId({ arxiv_id: rec.arxiv_id, doi });
  if (arxiv) out.push(`arxiv:${arxiv}`);
  return out;
}

/**
 * Gives each record with no Zotero item the item of another record of the same work. Only the link is
 * taken (item key, and the PDF's key and whether it is uploaded): every other field, `zotero_status`
 * among them, stays the record's own, since the fetch queue goes by it. Records that need nothing are
 * returned as they are, and the list itself when none does.
 */
export function inheritZoteroLinks<T extends WorkIdentity & ZoteroLinkFields>(records: readonly T[]): readonly T[] {
  const linked = new Map<string, T>();
  for (const r of records) {
    if (!r.zotero_item_key) continue;
    for (const k of workIdentityKeys(r)) {
      const had = linked.get(k);
      // A record whose PDF is known beats one without, so the inherited link can be read too.
      if (!had || (!had.zotero_pdf_key && r.zotero_pdf_key)) linked.set(k, r);
    }
  }
  if (!linked.size) return records;
  let changed = false;
  const out = records.map((r) => {
    if (r.zotero_item_key) return r;
    const from = workIdentityKeys(r)
      .map((k) => linked.get(k))
      .find(Boolean);
    if (!from) return r;
    changed = true;
    return {
      ...r,
      zotero_item_key: from.zotero_item_key,
      zotero_link_inherited: true,
      ...(from.zotero_pdf_key ? { zotero_pdf_key: from.zotero_pdf_key, zotero_pdf_synced: from.zotero_pdf_synced } : {}),
    };
  });
  return changed ? out : records;
}
