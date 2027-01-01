import fs from "node:fs";
import path from "node:path";
import {
  PATHS,
  ensureDir,
  loadEnv,
  normalizeArxivId,
  normalizeAuthors,
  normalizeDoi,
  normalizeTitle,
  slugifyCitekey,
} from "./config.ts";
import { loadPapers, loadScreeningLog, rebuildSqliteIndex, savePapers } from "./store.ts";
import { loadPaperRelevanceMap, tierFromScore } from "./relevance.ts";
import { sleep } from "./apis/http.ts";
import { hasWrongPdf } from "@lit-workbench/core/schema";
import { IdClaims } from "@lit-workbench/core/idClaims";
import type { Paper } from "@lit-workbench/core/schema";
import { NO_AUTHOR_DICE, firstSurname, hasPlaceholderAuthors, namesAnotherWork, surnameMatches, titleDice, titleMatchScore } from "@lit-workbench/core/match";
import { disciplineFromVenue } from "./discipline.ts";
import { MISSING_ABSTRACT_RATIONALE } from "@lit-workbench/core/abstractPolicy";
import {
  ZOTERO_PICK_RATIONALE,
  ZOTERO_SCREENING_RUN_ID,
  queueZoteroItemsForScreening,
  updateScreeningZoteroPdfs,
  stampScreeningZoteroAdded,
  type ZoteroScreeningResult,
} from "./zoteroScreening.ts";
import { readZoteroSyncState, writeZoteroSyncState } from "./zoteroSyncState.ts";
import { formatCreators, isPdfAttachment, parseYear, isWebPageItem, zoteroItemArxivId, zoteroItemDoi, type ZoteroCreator } from "@lit-workbench/core/zoteroItem";

export { formatCreators, isPdfAttachment, parseYear, type ZoteroCreator } from "@lit-workbench/core/zoteroItem";
import { syncZoteroReading, type ReadingSyncResult } from "./zoteroReading.ts";

export interface ZoteroItemData {
  key: string;
  itemType: string;
  title?: string;
  creators?: ZoteroCreator[];
  date?: string;
  /** When the item was added to the library (ISO 8601, UTC). */
  dateAdded?: string;
  DOI?: string;
  url?: string;
  publicationTitle?: string;
  proceedingsTitle?: string;
  bookTitle?: string;
  abstractNote?: string;
  extra?: string;
  tags?: Array<{ tag: string }>;
  collections?: string[];
  parentItem?: string;
  contentType?: string;
  filename?: string;
  linkMode?: string;
  /** Present on an attachment once its file has been uploaded to Zotero's cloud storage. */
  md5?: string | null;
  deleted?: number;
  publisher?: string;
  repository?: string;
  archiveID?: string;
  libraryCatalog?: string;
}

export interface ZoteroApiItem {
  key: string;
  version: number;
  data: ZoteroItemData;
  /** Zotero's own counts; `numChildren` tells whether an item can have an attachment at all. */
  meta?: { numChildren?: number };
}

interface ZoteroCollection {
  key: string;
  data: { key: string; name: string; parentCollection: string | false };
}

/**
 * Base URL of the Zotero Web API. Every Zotero request in this file goes through it, so a test can
 * point the CLI at a stub server with ZOTERO_API_BASE=http://localhost:PORT.
 */
export function zoteroApiBase(): string {
  return (process.env.ZOTERO_API_BASE || "https://api.zotero.org").replace(/\/+$/, "");
}

export function getZoteroHeaders(): Record<string, string> {
  const { zoteroApiKey } = loadEnv();
  if (!zoteroApiKey) {
    throw new Error(
      "ZOTERO_API_KEY is not set. Create a read-only key at https://www.zotero.org/settings/keys/new and add ZOTERO_API_KEY=... to .env.local"
    );
  }
  return {
    "Zotero-API-Version": "3",
    "Zotero-API-Key": zoteroApiKey,
    Accept: "application/json",
  };
}

export async function resolveZoteroUserId(): Promise<{ userId: string; username?: string; access?: unknown }> {
  const { zoteroApiKey, zoteroUserId } = loadEnv();
  if (!zoteroApiKey) {
    throw new Error(
      "ZOTERO_API_KEY is not set. Create a read-only key at https://www.zotero.org/settings/keys/new and add ZOTERO_API_KEY=... to .env.local"
    );
  }
  // /keys/current reads the key from the header, so it never appears in a URL.
  const res = await fetch(`${zoteroApiBase()}/keys/current`, {
    headers: getZoteroHeaders(),
  });
  if (res.ok) {
    const info = (await res.json()) as { userID?: number; username?: string; access?: unknown };
    if (info.userID) {
      return { userId: String(info.userID), username: info.username, access: info.access };
    }
  }
  if (zoteroUserId) {
    return { userId: zoteroUserId };
  }
  throw new Error(
    `Could not verify Zotero API key (HTTP ${res.status}). Check ZOTERO_API_KEY or set ZOTERO_USER_ID in .env.local.`
  );
}

/**
 * The catalogue can hold one book twice, as two editions with their own subtitle, year and DOI, and only
 * the edition saved in Zotero is linked to an item. Maps each paper that has no Zotero item to the linked
 * one with the same title before the colon and the same first author.
 */
export function linkedEditions(papers: Paper[]): Map<string, Paper> {
  const nameOf = (p: Paper): string | null => {
    const [main, subtitle] = p.title.split(/:\s/, 2);
    const surname = firstSurname(p.authors);
    return subtitle && surname && normalizeTitle(main).length >= 10 ? `${normalizeTitle(main)}|${surname}` : null;
  };
  const linked = new Map<string, Paper | null>();
  for (const p of papers) {
    const name = p.zotero_item_key ? nameOf(p) : null;
    // Two linked works of one name: no telling which is meant.
    if (name) linked.set(name, linked.has(name) ? null : p);
  }
  const out = new Map<string, Paper>();
  for (const p of papers) {
    const edition = p.zotero_item_key ? null : linked.get(nameOf(p) ?? "");
    if (edition) out.set(p.id, edition);
  }
  return out;
}

/** Zotero answered 412: the library changed since the version a request named in If-Unmodified-Since-Version. */
export class ZoteroLibraryChangedError extends Error {}

/** Zotero answered 404: the item asked for does not exist (deleted for good, or never there). */
export class ZoteroNotFoundError extends Error {}
/** Zotero kept answering 429 or 5xx: not tied to one item, so callers should stop rather than go on. */
export class ZoteroUnavailableError extends Error {}

async function fetchZoteroPage<T>(url: string, headers: Record<string, string>, retries = 2): Promise<{
  items: T[];
  total: number;
  libraryVersion: number;
}> {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await fetch(url, { headers });
    if (res.status === 429 || res.status >= 500) {
      const waitSec = Number(res.headers.get("Retry-After") || "2");
      await sleep(waitSec * 1000);
      continue;
    }
    if (res.status === 412) throw new ZoteroLibraryChangedError(`Zotero library changed while ${url} was being read`);
    if (res.status === 404) throw new ZoteroNotFoundError(`Zotero has no such item (HTTP 404) on ${url}`);
    if (!res.ok) {
      throw new Error(`Zotero API error HTTP ${res.status} on ${url}`);
    }
    const total = Number(res.headers.get("Total-Results") || "0");
    const libraryVersion = Number(res.headers.get("Last-Modified-Version") || "0");
    const items = (await res.json()) as T[];
    return { items, total, libraryVersion };
  }
  throw new ZoteroUnavailableError(`Zotero API failed after retries on ${url}`);
}

/** Zotero's limit on the keys in one `?itemKey=` request. */
const ITEM_KEYS_PER_REQUEST = 50;

/**
 * Fetch the given items (any type: top level items and attachments alike) by key, 50 keys per request,
 * instead of paging through the whole library. Keys Zotero does not know are simply absent; items in
 * the trash are returned with `data.deleted` set.
 */
export async function fetchZoteroItemsByKeys(userId: string, keys: Iterable<string>, label = "items by key", opts: { includeTrashed?: boolean } = {}): Promise<ZoteroApiItem[]> {
  const unique = [...new Set([...keys].filter(Boolean))];
  if (!unique.length) return [];
  const headers = getZoteroHeaders();
  const out: ZoteroApiItem[] = [];
  for (let i = 0; i < unique.length; i += ITEM_KEYS_PER_REQUEST) {
    const chunk = unique.slice(i, i + ITEM_KEYS_PER_REQUEST);
    const page = await fetchZoteroPage<ZoteroApiItem>(
      `${zoteroApiBase()}/users/${userId}/items?itemKey=${chunk.map(encodeURIComponent).join(",")}${opts.includeTrashed ? "&includeTrashed=1" : ""}&limit=${ITEM_KEYS_PER_REQUEST}`,
      headers
    );
    out.push(...page.items);
  }
  process.stderr.write(`  ${label}: ${out.length}/${unique.length}\n`);
  return out;
}

/**
 * A second PDF under an entry (a stray copy filed there, see zoteroStrays.ts) does not take the place of
 * the one a paper was converted from, while that is still there: its text and highlights go by that file.
 * Changes `parentToPdf`.
 */
async function keepConvertedPdfs(userId: string, papers: Paper[], parentToPdf: Map<string, ZoteroApiItem>, known: ZoteroApiItem[]): Promise<void> {
  const used = papers.filter((p) => p.markdown_path && p.zotero_item_key && p.zotero_pdf_key && !hasWrongPdf(p) && (parentToPdf.get(p.zotero_item_key)?.key ?? p.zotero_pdf_key) !== p.zotero_pdf_key);
  if (!used.length) return;
  const byKey = new Map(known.map((a) => [a.key, a]));
  const missing = used.map((p) => p.zotero_pdf_key!).filter((k) => !byKey.has(k));
  for (const a of await fetchZoteroItemsByKeys(userId, missing, "PDFs in use")) byKey.set(a.key, a);
  for (const p of used) {
    const current = byKey.get(p.zotero_pdf_key!);
    if (current && !current.data.deleted && current.data.parentItem === p.zotero_item_key && current.data.md5) parentToPdf.set(p.zotero_item_key!, current);
  }
}

/** The child items (attachments, notes) of one item. */
export async function fetchZoteroChildren(userId: string, itemKey: string): Promise<ZoteroApiItem[]> {
  const { items } = await fetchAllZoteroParallel<ZoteroApiItem>(
    `${zoteroApiBase()}/users/${userId}/items/${encodeURIComponent(itemKey)}/children`,
    `children of ${itemKey}`,
    1
  );
  return items;
}

/**
 * Combine the Last-Modified-Version of several listing requests into the version they all cover: the
 * lowest one. A change that lands between two requests may be missing from the earlier one, so taking
 * the highest would skip it for good once runs are incremental; re-reading it next time is harmless.
 * A response without the header (0) is left out.
 */
export function minLibraryVersion(...versions: number[]): number {
  const known = versions.filter((v) => Number.isFinite(v) && v > 0);
  return known.length ? Math.min(...known) : 0;
}

/**
 * Page through a listing. With `consistent`, every page after the first is asked with
 * If-Unmodified-Since-Version set to the first page's library version: if the library changes part way
 * (Zotero answers 412), the listing starts again (up to 3 times), so that a long read such as a
 * backfill never mixes two versions of the library.
 */
export async function fetchAllZoteroParallel<T>(
  urlBase: string,
  label: string,
  concurrency = 4,
  opts: { consistent?: boolean } = {}
): Promise<{ items: T[]; libraryVersion: number }> {
  if (!opts.consistent) return fetchListing<T>(urlBase, label, concurrency, false);
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetchListing<T>(urlBase, label, concurrency, true);
    } catch (err) {
      if (!(err instanceof ZoteroLibraryChangedError) || attempt >= 3) throw err;
      process.stderr.write(`  ${label}: the library changed while it was read; starting again\n`);
    }
  }
}

async function fetchListing<T>(
  urlBase: string,
  label: string,
  concurrency: number,
  consistent: boolean
): Promise<{ items: T[]; libraryVersion: number }> {
  const headers = getZoteroHeaders();
  const limit = 100;
  const sep = urlBase.includes("?") ? "&" : "?";

  // Fetch page 0 first to get Total-Results and Last-Modified-Version
  const first = await fetchZoteroPage<T>(`${urlBase}${sep}limit=${limit}&start=0`, headers);
  const all: T[] = [...first.items];
  const total = first.total || first.items.length;
  // The lowest version any page reported (see minLibraryVersion).
  let libraryVersion = first.libraryVersion;

  if (all.length >= total) {
    process.stderr.write(`  ${label}: ${all.length}/${total}\n`);
    return { items: all, libraryVersion };
  }

  const starts: number[] = [];
  for (let s = limit; s < total; s += limit) starts.push(s);
  const pageHeaders =
    consistent && first.libraryVersion > 0 ? { ...headers, "If-Unmodified-Since-Version": String(first.libraryVersion) } : headers;

  let idx = 0;
  const worker = async () => {
    while (idx < starts.length) {
      const s = starts[idx++];
      const page = await fetchZoteroPage<T>(`${urlBase}${sep}limit=${limit}&start=${s}`, pageHeaders);
      libraryVersion = minLibraryVersion(libraryVersion, page.libraryVersion);
      all.push(...page.items);
      process.stderr.write(`  ${label}: ${all.length}/${total}\r`);
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, starts.length) }, () => worker()));
  process.stderr.write(`  ${label}: ${all.length}/${total}\n`);
  return { items: all, libraryVersion };
}

/**
 * Record whether a paper's PDF attachment has reached Zotero's cloud storage. The field is only kept
 * while the answer is "no" (`zotero_pdf_synced: false`), so most records do not carry it. Returns
 * true when the record changed.
 */
export function setPdfSynced(p: Paper, synced: boolean): boolean {
  if (synced) {
    if (p.zotero_pdf_synced === undefined) return false;
    delete p.zotero_pdf_synced;
    return true;
  }
  if (p.zotero_pdf_synced === false) return false;
  p.zotero_pdf_synced = false;
  return true;
}

function parseBbtCitekey(extra?: string): string | undefined {
  if (!extra) return undefined;
  const m = extra.match(/^Citation Key:\s*(\S+)/im);
  return m ? m[1].trim() : undefined;
}

export async function runZoteroCheck(): Promise<{
  userId: string;
  username?: string;
  topLevelItems: number;
  attachmentItems: number;
  collectionsCount: number;
  collectionsSample: Array<{ key: string; name: string }>;
}> {
  const { userId, username } = await resolveZoteroUserId();
  const headers = getZoteroHeaders();
  const [topRes, attRes, colRes] = await Promise.all([
    fetch(`${zoteroApiBase()}/users/${userId}/items/top?limit=1`, { headers }),
    fetch(`${zoteroApiBase()}/users/${userId}/items?itemType=attachment&limit=1`, { headers }),
    fetchAllZoteroParallel<ZoteroCollection>(`${zoteroApiBase()}/users/${userId}/collections`, "collections", 2),
  ]);
  if (!topRes.ok) throw new Error(`Zotero library check failed: HTTP ${topRes.status}`);
  return {
    userId,
    username,
    topLevelItems: Number(topRes.headers.get("Total-Results") || "0"),
    attachmentItems: Number(attRes.headers.get("Total-Results") || "0"),
    collectionsCount: colRes.items.length,
    collectionsSample: colRes.items.slice(0, 20).map((c) => ({ key: c.key, name: c.data.name })),
  };
}

export interface ZoteroSyncOptions {
  collection?: string;
  importMissing?: boolean;
  /**
   * Send Zotero items that match no catalogue work to Screening (default true; ignored with
   * importMissing, which adds them to the catalogue straight away). See zoteroScreening.ts.
   */
  screenMissing?: boolean;
  /** Read the whole library and re-match it (links, PDF keys, statuses). */
  full?: boolean;
  /**
   * With full: also send every unmatched historical item to Screening, not only those newer than
   * the stored watermark. For deliberate local use only.
   */
  screenAll?: boolean;
  /** Full sweep: also send unmatched items added to Zotero on or after this day (YYYY-MM-DD) to Screening. */
  screenSince?: string;
  /** Read every annotation and child note in the library once (the first run of the reading loop, or a repair). */
  annotationsBackfill?: boolean;
  /** Leave annotations, notes and read depth alone in this run. */
  skipReading?: boolean;
}

export async function runZoteroSync(opts: ZoteroSyncOptions = {}): Promise<{
  zoteroUserId: string;
  mode: "incremental" | "full" | "collection";
  libraryVersion: number;
  zoteroTopLevelItems: number;
  zoteroPdfAttachments: number;
  matchedInRepo: number;
  matchedWithPdf: number;
  matchedWithoutPdf: number;
  newlyUpdated: number;
  importedFromZotero: number;
  unmatchedZoteroItems: number;
  /** Screening records tied to a Zotero item whose PDF details changed in this sync. */
  screeningPdfsUpdated: number;
  zoteroDuplicates: Array<{ paper: string; keys: string[] }>;
  /** Unmatched items sent to Screening (absent when screenMissing is off). */
  zoteroScreening?: ZoteroScreeningResult;
  /** Screening records whose Zotero date added was filled in or changed. */
  zoteroAddedStamped?: number;
  /** The owner's annotations and child notes, and the read depth derived from them (zoteroReading.ts). */
  reading?: ReadingSyncResult | { error: string };
}> {
  const { userId } = await resolveZoteroUserId();
  const colRes = await fetchAllZoteroParallel<ZoteroCollection>(
    `${zoteroApiBase()}/users/${userId}/collections`,
    "collections",
    2
  );
  const colKeyToName = new Map(colRes.items.map((c) => [c.key, c.data.name]));

  let collectionKey: string | undefined;
  if (opts.collection) {
    const hit = colRes.items.find(
      (c) => c.key === opts.collection || c.data.name.toLowerCase() === opts.collection!.toLowerCase()
    );
    if (!hit) {
      throw new Error(
        `Collection '${opts.collection}' not found. Sample: ${colRes.items.slice(0, 15).map((c) => c.data.name).join(", ")}`
      );
    }
    collectionKey = hit.key;
  }

  // With a watermark for this library (data/.api_cache/zotero_sync_state.json, which `lit db pull`
  // restores from the database), only the items changed since then are read. A full sweep happens
  // only with --full, or when there is no watermark yet.
  const screening = opts.screenMissing !== false && !opts.importMissing;
  let sinceVersion: number | undefined;
  // The stored watermark for this library, if any. A --full sweep still uses it to tell items new
  // since the last sync (sent to Screening) from historical ones (not sent unless --screen-all).
  let watermarkVersion: number | undefined;
  if (!collectionKey) {
    const prev = readZoteroSyncState();
    if (prev && prev.userId === userId) watermarkVersion = prev.libraryVersion;
    if (prev && prev.userId === userId && !opts.full) {
      sinceVersion = prev.libraryVersion;
      // Corpus records created since the last sync (snowballed stubs etc.) are only matched to Zotero
      // items that change from now on. Matching them against older items needs a full sweep, which is
      // left to the owner rather than run on every worker job.
      const unlinkedSince = prev.syncedAt
        ? loadPapers().filter((p) => !p.zotero_item_key && p.created_at && p.created_at > prev.syncedAt).length
        : 0;
      if (unlinkedSince > 0) {
        process.stderr.write(
          `${unlinkedSince} new corpus records have no zotero_item_key; run 'lit zotero sync --full' locally to match against older Zotero items.\n`
        );
      }
    }
  }

  const sinceQ = sinceVersion ? `&since=${sinceVersion}` : "";
  const mode: "incremental" | "full" | "collection" = collectionKey
    ? "collection"
    : sinceVersion
      ? "incremental"
      : "full";

  process.stderr.write(
    `Zotero sync (${mode}${sinceVersion ? ` since v${sinceVersion}` : ""}) for user ${userId}...\n`
  );

  let topLevelRaw: ZoteroApiItem[] = [];
  let attachmentsRaw: ZoteroApiItem[] = [];
  let libraryVersion = colRes.libraryVersion;

  if (collectionKey) {
    const [t, a] = await Promise.all([
      fetchAllZoteroParallel<ZoteroApiItem>(
        `${zoteroApiBase()}/users/${userId}/collections/${collectionKey}/items/top?itemType=-note`,
        "top-items"
      ),
      fetchAllZoteroParallel<ZoteroApiItem>(
        `${zoteroApiBase()}/users/${userId}/collections/${collectionKey}/items?itemType=attachment`,
        "attachments"
      ),
    ]);
    topLevelRaw = t.items;
    attachmentsRaw = a.items;
    libraryVersion = minLibraryVersion(libraryVersion, t.libraryVersion, a.libraryVersion);
  } else {
    // Skip thousands of PDF highlight annotations & notes at the API level!
    const [t, a] = await Promise.all([
      fetchAllZoteroParallel<ZoteroApiItem>(
        `${zoteroApiBase()}/users/${userId}/items/top?itemType=-note${sinceQ}`,
        "top-items"
      ),
      fetchAllZoteroParallel<ZoteroApiItem>(
        `${zoteroApiBase()}/users/${userId}/items?itemType=attachment${sinceQ}`,
        "attachments"
      ),
    ]);
    topLevelRaw = t.items;
    attachmentsRaw = a.items;
    libraryVersion = minLibraryVersion(libraryVersion, t.libraryVersion, a.libraryVersion);
  }

  // Map parentItem -> PDF attachment key
  const parentToPdf = new Map<string, ZoteroApiItem>();
  for (const att of attachmentsRaw) {
    if (att.data.deleted) continue;
    if (
      att.data.parentItem &&
      (att.data.contentType === "application/pdf" || /\.pdf$/i.test(att.data.filename ?? ""))
    ) {
      // With several PDFs on one item, prefer one whose file is in Zotero's cloud storage (it has an md5).
      const prev = parentToPdf.get(att.data.parentItem);
      if (!prev || (!prev.data.md5 && att.data.md5)) {
        parentToPdf.set(att.data.parentItem, att);
      }
    }
  }

  const topLevel = topLevelRaw.filter(
    (it) => !it.data.deleted && it.data.itemType !== "attachment" && it.data.itemType !== "note"
  );

  // A delta holds an item's attachments only when they changed too. For changed items that have
  // children but no PDF in the delta, read the children, so a match still learns about an older PDF.
  if (mode === "incremental") {
    for (const it of topLevel) {
      if (parentToPdf.has(it.key) || !it.meta?.numChildren) continue;
      for (const child of await fetchZoteroChildren(userId, it.key)) {
        if (child.data.deleted || !isPdfAttachment(child.data)) continue;
        const prev = parentToPdf.get(it.key);
        if (!prev || (!prev.data.md5 && child.data.md5)) parentToPdf.set(it.key, child);
      }
    }
  }

  const papers = loadPapers();
  await keepConvertedPdfs(userId, papers, parentToPdf, attachmentsRaw);
  // A Zotero item's DOI or arXiv id that another record already holds is not copied (see idClaims.ts).
  const claims = new IdClaims(papers);
  const byDoi = new Map<string, Paper>();
  const byArxiv = new Map<string, Paper>();
  const byZotKey = new Map<string, Paper>();
  const byItemKey = new Map<string, Paper>();
  const byNormTitle = new Map<string, Paper>();

  for (const p of papers) {
    if (p.doi) byDoi.set(p.doi.toLowerCase(), p);
    if (p.arxiv_id) byArxiv.set(p.arxiv_id, p);
    if (p.zotero_key) byZotKey.set(p.zotero_key.toLowerCase(), p);
    if (p.zotero_item_key) byItemKey.set(p.zotero_item_key, p);
    byNormTitle.set(normalizeTitle(p.title), p);
  }

  const matchedIds = new Set<string>();
  const originalItemKey = new Map(papers.map((p) => [p.id, p.zotero_item_key]));
  const duplicates: Array<{ paper: string; keys: string[] }> = [];
  let matchedWithPdf = 0;
  let matchedWithoutPdf = 0;
  let newlyUpdated = 0;
  let importedFromZotero = 0;
  let unmatchedZoteroItems = 0;
  const unmatchedItems: ZoteroApiItem[] = [];
  const now = new Date().toISOString();

  // An attachment can change without its parent (a PDF added later to an item already in the
  // catalogue): the delta then holds the attachment alone, so apply it to the paper linked to the parent.
  if (mode === "incremental") {
    for (const [parentKey, att] of parentToPdf.entries()) {
      const p = byItemKey.get(parentKey);
      if (p && (p.zotero_pdf_key !== att.key || setPdfSynced(p, Boolean(att.data.md5)))) {
        p.zotero_pdf_key = att.key;
        p.zotero_status = "in_zotero_pdf";
        setPdfSynced(p, Boolean(att.data.md5));
        p.updated_at = now;
        newlyUpdated++;
      }
    }
  }

  for (const z of topLevel) {
    const d = z.data;
    // The DOI may sit only in a publisher link when the item was saved as a web page.
    const doi = zoteroItemDoi(d);
    // `lit zotero fix` moves the arXiv ID of a converted preprint into an "arXiv:<id>" tag.
    const arxivId = zoteroItemArxivId(d);
    const bbtKey = parseBbtCitekey(d.extra);
    const normTitle = normalizeTitle(d.title ?? "");
    const pdfAtt = parentToPdf.get(z.key);
    const hasPdf = Boolean(pdfAtt);
    const colNames = (d.collections ?? []).map((k) => colKeyToName.get(k)).filter((x): x is string => Boolean(x));

    // The same rule as the site's lookups (core namesAnotherWork): a paper of this title whose DOI or
    // arXiv id differs, and whose first author is not the item's, is another work.
    const asItem = { title: d.title ?? "", authors: formatCreators(d.creators), year: parseYear(d.date), doi, arxivId };
    const another = (p: Paper) => namesAnotherWork({ title: p.title, authors: p.authors, year: p.year, doi: p.doi, arxiv_id: p.arxiv_id }, asItem);
    const sameTitle = normTitle.length >= 12 ? byNormTitle.get(normTitle) : undefined;
    let match =
      byItemKey.get(z.key) ||
      (doi ? byDoi.get(doi.toLowerCase()) : undefined) ||
      (arxivId ? byArxiv.get(arxivId) : undefined) ||
      (bbtKey ? byZotKey.get(bbtKey.toLowerCase()) : undefined) ||
      (sameTitle && !another(sameTitle) ? sameTitle : undefined);

    if (!match && normTitle.length >= 12) {
      // Fuzzy fallback: best abbreviation-aware title score, confirmed by first-author surname.
      // (Previously the first paper sharing a 32-char prefix won, so "Fostering appropriate
      // reliance on LLMs" could bind to any other "Fostering appropriate reliance o..." record.)
      const zYear = parseYear(d.date);
      const zAuthors = formatCreators(d.creators);
      let bestScore = 0;
      for (const p of papers) {
        if (p.zotero_item_key && p.zotero_item_key !== z.key) continue;
        if (zYear && p.year && Math.abs(zYear - p.year) > 2) continue;
        const score = titleMatchScore(d.title ?? "", p.title);
        const authorOk = surnameMatches(firstSurname(p.authors), zAuthors);
        // Without author agreement the titles must be essentially identical, not merely contained.
        const passes = authorOk ? score >= 0.8 : !another(p) && titleDice(d.title ?? "", p.title) >= NO_AUTHOR_DICE;
        if (passes && score > bestScore) {
          bestScore = score;
          match = p;
        }
      }
    }

    if (match && matchedIds.has(match.id)) {
      // Duplicate Zotero items for one paper: keep the best copy rather than whichever came last.
      // A saved web page of the work (no PDF of its own) gets neither the published bonus nor the
      // stickiness of an earlier link, so the work's own record replaces it; a copy with a PDF breaks ties.
      const rank = (key: string, itemDoi?: string, itemType?: string) => {
        const web = isWebPageItem({ itemType });
        return (
          (key === originalItemKey.get(match!.id) && !web ? 4 : 0) +
          (itemDoi && match!.doi && itemDoi.toLowerCase() === match!.doi.toLowerCase() ? 2 : 0) +
          (!web && itemType !== "preprint" && !(itemDoi ?? "").startsWith("10.48550/") ? 1 : 0) +
          (parentToPdf.has(key) ? 0.5 : 0) +
          (web ? 0 : 0.25)
        );
      };
      const current = topLevel.find((t) => t.key === match!.zotero_item_key);
      const currentRank = current ? rank(current.key, zoteroItemDoi(current.data), current.data.itemType) : -1;
      duplicates.push({ paper: match.id, keys: [match.zotero_item_key ?? "", z.key] });
      if (rank(z.key, doi, d.itemType) <= currentRank) continue;
    }

    if (match) {
      matchedIds.add(match.id);
      const effectivePdfKey = pdfAtt?.key ?? match.zotero_pdf_key;
      const newStatus: Paper["zotero_status"] = effectivePdfKey ? "in_zotero_pdf" : "in_zotero_no_pdf";
      // Only a listing that shows the attachment can say whether its file has been uploaded.
      const syncedChanged = pdfAtt ? setPdfSynced(match, Boolean(pdfAtt.data.md5)) : !effectivePdfKey && setPdfSynced(match, true);
      const bbtChanged = Boolean(bbtKey && match.zotero_key !== bbtKey);
      const changed =
        syncedChanged ||
        bbtChanged ||
        match.zotero_item_key !== z.key ||
        match.zotero_pdf_key !== effectivePdfKey ||
        match.zotero_status !== newStatus;

      match.zotero_item_key = z.key;
      match.zotero_pdf_key = effectivePdfKey;
      match.zotero_status = newStatus;
      if (bbtKey) match.zotero_key = bbtKey;
      if (doi && (!match.doi || match.doi.startsWith("10.48550/")) && claims.allow(match, { doi }, "zotero sync")) {
        match.doi = doi;
        claims.record(match);
      }
      if (arxivId && !match.arxiv_id && claims.allow(match, { arxiv_id: arxivId }, "zotero sync")) {
        match.arxiv_id = arxivId;
        claims.record(match);
      }
      if (d.abstractNote && (!match.abstract || d.abstractNote.length > match.abstract.length)) {
        match.abstract = d.abstractNote;
      }
      const venue = d.publicationTitle || d.proceedingsTitle || d.bookTitle;
      if (venue && !match.venue) match.venue = venue;
      // Shorthand stubs ("Bjork and Bjork", "Kim et al.") take the real author list from Zotero.
      const zAuthorList = formatCreators(d.creators);
      let filledAuthors = false;
      if (hasPlaceholderAuthors(match.authors) && zAuthorList.length) {
        match.authors = zAuthorList;
        filledAuthors = true;
      }
      if (changed || filledAuthors) {
        match.updated_at = now;
        newlyUpdated++;
      }
      if (effectivePdfKey) matchedWithPdf++;
      else matchedWithoutPdf++;
    } else if (opts.importMissing && d.title) {
      const authors = formatCreators(d.creators);
      const year = parseYear(d.date);
      let id = bbtKey || slugifyCitekey(authors, year, d.title);
      const existingIds = new Set(papers.map((p) => p.id));
      let n = 2;
      while (existingIds.has(id)) {
        id = `${bbtKey || slugifyCitekey(authors, year, d.title)}_${n++}`;
      }
      const newPaper: Paper = {
        id,
        work_type: d.itemType === "book" ? "book" : d.itemType === "thesis" ? "thesis" : "paper",
        title: d.title,
        authors,
        year,
        venue: d.publicationTitle || d.proceedingsTitle || d.bookTitle || undefined,
        doi,
        arxiv_id: arxivId,
        zotero_key: bbtKey,
        zotero_item_key: z.key,
        zotero_pdf_key: pdfAtt?.key,
        zotero_status: hasPdf ? "in_zotero_pdf" : "in_zotero_no_pdf",
        ...(pdfAtt && !pdfAtt.data.md5 ? { zotero_pdf_synced: false } : {}),
        discipline: disciplineFromVenue({ venue: d.publicationTitle || d.proceedingsTitle || d.bookTitle, doi }) ?? "HCI",
        version_status: doi ? "paywalled" : arxivId ? "preprint_only" : "abstract_only",
        read_depth: "abstract_only",
        reading_tier: "unscreened",
        lenses: [],
        groupings: [],
        tags: [],
        abstract: d.abstractNote || undefined,
        url: d.url || undefined,
        sources: ["zotero_api"],
        created_at: now,
        updated_at: now,
      };
      papers.push(newPaper);
      importedFromZotero++;
    } else {
      unmatchedZoteroItems++;
      unmatchedItems.push(z);
    }
  }

  // On full library sync, mark unmatched works accurately as not_in_zotero
  if (mode === "full") {
    for (const p of papers) {
      if (!matchedIds.has(p.id)) {
        p.zotero_status = "not_in_zotero";
        delete p.zotero_item_key;
        delete p.zotero_pdf_key;
        delete p.zotero_pdf_synced;
      }
    }
  }

  // When the owner added each item to Zotero, on the papers tied to it.
  const addedAt = new Map(topLevel.filter((z) => z.data.dateAdded).map((z) => [z.key, z.data.dateAdded!]));
  for (const p of papers) {
    const at = p.zotero_item_key ? addedAt.get(p.zotero_item_key) : undefined;
    if (at && p.zotero_added_at !== at) p.zotero_added_at = at;
  }

  savePapers(papers);
  rebuildSqliteIndex();

  // The reading loop: annotations and child notes of every attachment of each catalogue paper, and the
  // read depth derived from them. A failure here is reported, not thrown: the item sync above is saved.
  let reading: ReadingSyncResult | { error: string } | undefined;
  if (!collectionKey && !opts.skipReading) {
    try {
      // Newly linked papers, override tags and changed attachments are all found by the reading sync
      // itself, from its own watermark and the stored reading state (zoteroReading.ts).
      reading = await syncZoteroReading({ userId, papers, backfill: Boolean(opts.annotationsBackfill) });
      if (reading.reason) process.stderr.write(`${reading.reason}\n`);
      if (reading.reading && (reading.reading.read_depth_changed.length || reading.reading.highlights_flag_changed)) {
        savePapers(papers);
        rebuildSqliteIndex();
      }
    } catch (err) {
      reading = { error: err instanceof Error ? err.message : String(err) };
      process.stderr.write(`Zotero annotations and notes were not synced: ${reading.error}\n`);
      process.exitCode = 1;
    }
  }

  // Screening records already tied to a Zotero item follow its PDF too (incremental: the attachment
  // may be the only thing in the delta).
  const screeningPdfsUpdated = updateScreeningZoteroPdfs(parentToPdf);

  // Only items new since the stored watermark go to Screening: the delta of an incremental sync, or,
  // on a full sweep, the items whose version is above the watermark. Without a watermark (the first
  // sync on a fresh setup) the newest Zotero screening record stands in for it: items added to Zotero
  // on or after the day it was created count as new (see zoteroAddedSince). With neither, nothing is
  // sent. The owner's historical library goes to Screening only with an explicit --full --screen-all.
  let screenItems = unmatchedItems;
  if (mode === "full" && !opts.screenAll) {
    const addedSince = watermarkVersion ? undefined : zoteroAddedSince();
    const since = opts.screenSince;
    screenItems = unmatchedItems.filter(
      (z) =>
        (watermarkVersion
          ? z.version > watermarkVersion
          : Boolean(addedSince && z.data.dateAdded && z.data.dateAdded.slice(0, 10) >= addedSince)) ||
        // --screen-since: items already behind the watermark, such as papers saved as web pages that
        // an earlier sync passed over.
        Boolean(since && z.data.dateAdded && z.data.dateAdded.slice(0, 10) >= since)
    );
    if (addedSince && screening) {
      process.stderr.write(`No Zotero sync watermark yet: items added to Zotero on or after ${addedSince} (the newest Zotero screening record) count as new.\n`);
    }
    const held = unmatchedItems.length - screenItems.length;
    if (screening && held > 0) {
      process.stderr.write(
        `${held} unmatched historical Zotero items were not sent to Screening; run 'lit zotero sync --full --screen-all' to send them.\n`
      );
    }
  }
  const zoteroScreening = screening ? queueZoteroItemsForScreening(screenItems, (key) => parentToPdf.get(key)) : undefined;
  const zoteroAddedStamped = screening ? stampScreeningZoteroAdded(topLevel) : 0;

  if (!collectionKey && libraryVersion > 0) {
    writeZoteroSyncState({ userId, libraryVersion, syncedAt: now });
  }

  return {
    zoteroUserId: userId,
    mode,
    libraryVersion,
    zoteroTopLevelItems: topLevel.length,
    zoteroPdfAttachments: parentToPdf.size,
    zoteroDuplicates: duplicates,
    matchedInRepo: matchedIds.size,
    matchedWithPdf,
    matchedWithoutPdf,
    newlyUpdated,
    importedFromZotero,
    unmatchedZoteroItems,
    screeningPdfsUpdated,
    ...(zoteroScreening ? { zoteroScreening } : {}),
    ...(zoteroAddedStamped ? { zoteroAddedStamped } : {}),
    ...(reading ? { reading } : {}),
  };
}

/**
 * The day (YYYY-MM-DD, UTC) the newest screening record created from a Zotero item was made, or undefined
 * when there is none. Such a record is `scr-zotero-<item key>` on the standing Zotero run. Its `date`
 * changes whenever its decision or rationale does (abstract re-screen, the owner's decision), so only
 * records still exactly as created (agent_draft, the rationale they were created with) are used: their
 * `date` is the creation day. Every Zotero item added before that day had its chance at Screening then;
 * day granularity can only add items from that same day, an item already in the log is only re-tied,
 * not duplicated, and an older record standing in for a newer one only moves the day earlier.
 */
function zoteroAddedSince(): string | undefined {
  let newest: string | undefined;
  for (const s of loadScreeningLog()) {
    if (s.run_id !== ZOTERO_SCREENING_RUN_ID || !s.id.startsWith("scr-zotero-") || s.decided_by !== "agent_draft") continue;
    if (s.rationale !== ZOTERO_PICK_RATIONALE && s.rationale !== MISSING_ABSTRACT_RATIONALE) continue;
    if (!/^\d{4}-\d{2}-\d{2}/.test(s.date ?? "")) continue;
    const day = s.date.slice(0, 10);
    if (!newest || day > newest) newest = day;
  }
  return newest;
}

export const PDF_NOT_UPLOADED =
  "The PDF is attached in Zotero but its file has not been uploaded to Zotero's cloud storage yet: let Zotero desktop finish syncing.";

/** The file name a paper's PDF (and so its Markdown) is saved under: "First Author - 2024 - Title". */
export function pdfFilenameFor(p: Pick<Paper, "id" | "authors" | "year" | "title">): string {
  const firstAuthor = (p.authors[0] || p.id)
    .split(",")[0]
    .replace(/[^a-zA-Z0-9 ._-]/g, "")
    .trim()
    .slice(0, 32);
  const yr = p.year ? String(p.year) : "nd";
  const shortTitle = p.title
    .replace(/[^a-zA-Z0-9 _-]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return `${firstAuthor} - ${yr} - ${shortTitle}.pdf`;
}

/** Download one attachment file from Zotero's cloud storage. Never throws: the reason is returned. */
export async function downloadZoteroPdf(
  userId: string,
  pdfKey: string,
  outPath: string
): Promise<{ ok: true; kb: number } | { ok: false; reason: string }> {
  const url = `${zoteroApiBase()}/users/${userId}/items/${pdfKey}/file`;
  try {
    let res: Response | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      res = await fetch(url, { headers: getZoteroHeaders(), redirect: "follow", signal: AbortSignal.timeout(120_000) });
      if (res.status !== 429 && res.status < 500) break;
      await sleep(Number(res.headers.get("Retry-After") || "2") * 1000);
    }
    if (!res || !res.ok) {
      return {
        ok: false,
        reason:
          res?.status === 404
            ? "Zotero has no file for this attachment (HTTP 404): it is not in Zotero's cloud storage. Sync Zotero desktop, or check that file syncing is on."
            : `Zotero returned HTTP ${res?.status ?? "?"} for the PDF file`,
      };
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1024 || buf.subarray(0, 5).toString("ascii") !== "%PDF-") {
      return { ok: false, reason: "The file Zotero returned is not a PDF" };
    }
    ensureDir(path.dirname(outPath));
    fs.writeFileSync(outPath, buf);
    return { ok: true, kb: Math.round(buf.length / 1024) };
  } catch (err) {
    return { ok: false, reason: `Download failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export function hasMarkdownOnDisk(p: Pick<Paper, "markdown_path">): boolean {
  return Boolean(p.markdown_path && fs.existsSync(path.join(PATHS.repoRoot, p.markdown_path)));
}

export async function runZoteroPullPdfs(opts: {
  tier?: string;
  paperId?: string;
  limit?: number;
  dryRun?: boolean;
} = {}): Promise<{
  candidates: number;
  downloaded: number;
  failed: Array<{ id: string; pdfKey: string; reason: string }>;
  files: string[];
}> {
  const { userId } = await resolveZoteroUserId();
  const papers = loadPapers();
  const relMap = loadPaperRelevanceMap(papers);
  const scoreOf = (p: Paper) => relMap.get(p.id)?.relevance.score ?? 0;
  const pdfDir = path.join(PATHS.repoRoot, "pdf");

  let candidates = papers.filter((p) => {
    if (hasWrongPdf(p)) return false;
    if (opts.paperId) return p.id === opts.paperId && Boolean(p.zotero_pdf_key);
    if (hasMarkdownOnDisk(p)) return false;
    if (!p.zotero_pdf_key) return false;
    if (opts.tier && tierFromScore(scoreOf(p)) !== opts.tier) return false;
    return true;
  });

  candidates.sort((a, b) => scoreOf(b) - scoreOf(a) || (b.local_in_degree ?? 0) - (a.local_in_degree ?? 0));

  if (opts.limit && opts.limit > 0) {
    candidates = candidates.slice(0, opts.limit);
  }

  if (!opts.dryRun) ensureDir(pdfDir);

  let downloaded = 0;
  const failed: Array<{ id: string; pdfKey: string; reason: string }> = [];
  const files: string[] = [];

  for (const p of candidates) {
    const filename = pdfFilenameFor(p);
    const outPath = path.join(pdfDir, filename);

    if (fs.existsSync(outPath)) continue;
    if (opts.dryRun) {
      files.push(`[dry-run] ${p.id} (zotero:${p.zotero_pdf_key}) -> pdf/${filename}`);
      continue;
    }
    if (p.zotero_pdf_synced === false) {
      failed.push({ id: p.id, pdfKey: p.zotero_pdf_key!, reason: PDF_NOT_UPLOADED });
      continue;
    }

    process.stderr.write(`[zotero-pdf] ${p.id} <- ${p.zotero_pdf_key} ... `);
    const res = await downloadZoteroPdf(userId, p.zotero_pdf_key!, outPath);
    if (!res.ok) {
      failed.push({ id: p.id, pdfKey: p.zotero_pdf_key!, reason: res.reason });
      process.stderr.write("failed\n");
    } else {
      p.pdf_filename = filename;
      p.updated_at = new Date().toISOString();
      downloaded++;
      files.push(`pdf/${filename}`);
      process.stderr.write(`OK (${res.kb} KB)\n`);
    }
    await sleep(200);
  }

  if (!opts.dryRun && downloaded > 0) {
    savePapers(papers);
    rebuildSqliteIndex();
  }

  return { candidates: candidates.length, downloaded, failed, files };
}

/** Record that a paper's full text is held as `_markdown/<file>`. */
export function linkMarkdown(p: Paper, file: string, now: string): void {
  p.markdown_path = `_markdown/${file}`;
  if (p.read_depth === "abstract_only") p.read_depth = "fulltext_unread";
  if (p.version_status === "paywalled" || p.version_status === "abstract_only") {
    p.version_status = "published_fulltext";
  }
  if (!p.sources.includes("_markdown")) p.sources.push("_markdown");
  p.updated_at = now;
}

export function registerConvertedMarkdowns(): { linked: number; linkedIds: string[] } {
  const papers = loadPapers();
  const mdDir = PATHS.legacyMarkdownDir;
  if (!fs.existsSync(mdDir)) return { linked: 0, linkedIds: [] };

  const claimed = new Set(
    papers.map((p) => (p.markdown_path ? path.basename(p.markdown_path).toLowerCase() : "")).filter(Boolean)
  );
  const mdFiles = fs
    .readdirSync(mdDir)
    .filter((f) => f.endsWith(".md") && !["index.md", "tags.md", "ALL_PAPERS.md"].includes(f) && !claimed.has(f.toLowerCase()));
  const stemToFile = new Map<string, string>();
  const normToFile = new Map<string, string>();
  for (const f of mdFiles) {
    const stem = f.replace(/\.md$/i, "");
    stemToFile.set(stem.toLowerCase(), f);
    normToFile.set(normalizeTitle(stem), f);
  }

  const now = new Date().toISOString();
  const linkedIds: string[] = [];

  for (const p of papers) {
    // A file converted from an attachment marked as a different work must not be attached to this paper.
    if (hasMarkdownOnDisk(p) || hasWrongPdf(p)) continue;
    let matchedFile: string | undefined;
    if (p.pdf_filename) {
      const pdfStem = p.pdf_filename.replace(/\.pdf$/i, "");
      matchedFile = stemToFile.get(pdfStem.toLowerCase()) || normToFile.get(normalizeTitle(pdfStem));
    }
    if (!matchedFile) {
      const nt = normalizeTitle(p.title);
      if (nt.length >= 16) {
        for (const f of mdFiles) {
          if (normalizeTitle(f).includes(nt.slice(0, 40))) {
            matchedFile = f;
            break;
          }
        }
      }
    }
    if (matchedFile) {
      linkMarkdown(p, matchedFile, now);
      linkedIds.push(p.id);
    }
  }

  if (linkedIds.length > 0) {
    savePapers(papers);
    rebuildSqliteIndex();
  }
  return { linked: linkedIds.length, linkedIds };
}
