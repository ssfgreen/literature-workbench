// Every request the site makes to the Zotero Web API (v3) lives in this file, so that the matching and
// persistence code in zotero-resync.js can be exercised against a stub server: set ZOTERO_API_BASE to
// its URL. (Files starting with "_" are not exposed as Vercel routes.)

import { randomBytes } from "node:crypto";
import { hasWrongPdf } from "@lit-workbench/core/dist/schema.js";
import { isStray } from "@lit-workbench/core/dist/zoteroStray.js";
import { firstSurname } from "@lit-workbench/core/dist/match.js";
import { normalizeDoi as coreNormalizeDoi, normalizeTitle } from "@lit-workbench/core/dist/normalize.js";
import { formatCreators, isPdfAttachment, matchStrength, parseYear, zoteroCopyPreference, zoteroItemArxivId, zoteroItemDoi } from "@lit-workbench/core/dist/zoteroItem.js";

export { isPdfAttachment, zoteroCopyPreference, zoteroItemArxivId, zoteroItemDoi };
export { overrideTagOf } from "@lit-workbench/core/dist/highlights.js";

const zoteroBase = () => (process.env.ZOTERO_API_BASE || "https://api.zotero.org").replace(/\/+$/, "");
const headersFor = (apiKey) => ({ "Zotero-API-Version": "3", "Zotero-API-Key": apiKey });

/** A DOI as a match key: normalised and lower case, or "" when there is none (see core normalizeDoi). */
export const normalizeDoi = (raw) => coreNormalizeDoi(raw) ?? "";

/** Best candidate for a record: identifier matches first, then title score; published copies beat preprints. */
export function bestZoteroMatch(record, items) {
  let best = null;
  for (const item of items) {
    const strength = matchStrength(record, item.data || {});
    if (!strength) continue;
    // Published copies beat preprints, and the work's own record beats a saved web page of it.
    const published = zoteroCopyPreference(item.data);
    if (!best || strength + published > best.strength + best.published) best = { item, strength, published };
  }
  return best;
}

export async function resolveZoteroUserId(apiKey, explicitUserId) {
  if (explicitUserId) return String(explicitUserId).trim();
  const r = await fetch(`${zoteroBase()}/keys/current`, { headers: headersFor(apiKey) });
  if (!r.ok) throw new Error(`Zotero key check failed (HTTP ${r.status})`);
  const data = await r.json();
  return String(data.userID);
}

/** The least strength of a match by identifier (an arXiv id; a DOI is 3): see zoteroMatchStrength. */
const ID_MATCH = 2.5;
/** How long the searches for one paper may take, pauses Zotero asks for included. */
const SEARCH_BUDGET_MS = 15_000;

/**
 * Look one paper up in Zotero: by its known item key, else by its DOI and arXiv id, else by a handful of
 * word searches ranked locally. Answers `found: false` only when every search was answered: a search
 * Zotero refused makes it throw.
 */
export async function checkPaperInZotero({ apiKey, userId, zoteroItemKey, doi, title, authors, year, arxivId }) {
  const headers = headersFor(apiKey);
  const base = `${zoteroBase()}/users/${userId}`;
  let matchedItem = null;

  if (zoteroItemKey) {
    const r = await fetch(`${base}/items/${encodeURIComponent(zoteroItemKey)}`, { headers });
    if (r.ok) {
      const item = await r.json();
      if (item?.data && !item.data.deleted) matchedItem = item;
    } else if (r.status !== 404) {
      // A transient failure must not send us searching for (and relinking to) a different copy.
      throw new Error(`Zotero item ${zoteroItemKey} could not be read (HTTP ${r.status}); try again shortly.`);
    }
  }

  if (!matchedItem) {
    // Zotero's search ANDs every word, so one differing word ("LLMs" vs "Large Language Models")
    // hides the item. Cast a wide net with several short queries, then rank the candidates locally.
    const paper = { title, doi: normalizeDoi(doi), authors: authors || [], year: year || null, arxiv_id: arxivId };
    const surname = firstSurname(paper.authors);
    const words = normalizeTitle(title).split(" ").filter((w) => w.length >= 4);
    const byId = [];
    if (paper.doi) byId.push({ q: paper.doi, mode: "everything" });
    if (arxivId) byId.push({ q: arxivId, mode: "everything" });
    const byWords = [];
    if (surname && words.length) byWords.push({ q: `${surname} ${words[0]}`, mode: "titleCreatorYear" });
    if (words.length >= 2) byWords.push({ q: words.slice(0, 2).join(" "), mode: "titleCreatorYear" });
    if (words.length >= 4) byWords.push({ q: words.slice(-2).join(" "), mode: "titleCreatorYear" });
    if (surname && paper.year) byWords.push({ q: `${surname} ${paper.year}`, mode: "titleCreatorYear" });

    const seen = new Map();
    let refused = 0;
    // Through zoteroFetch, which waits when Zotero asks for a pause (429, Backoff) instead of taking the
    // refusal for an empty answer.
    const deadline = Date.now() + SEARCH_BUDGET_MS;
    const search = async (queries) => {
      const pages = await Promise.all(
        queries.map(async ({ q, mode }) => {
          try {
            const r = await zoteroFetch(`${base}/items/top?q=${encodeURIComponent(q)}&qmode=${mode}&itemType=-note&limit=50`, { headers }, deadline);
            if (!r.ok) refused = r.status;
            return r.ok ? await r.json() : [];
          } catch {
            // One search that cannot be made (a long pause asked for, the network) does not undo what another found.
            refused = refused || 504;
            return [];
          }
        })
      );
      for (const items of pages) {
        if (!Array.isArray(items)) continue;
        for (const it of items) {
          // A PDF with no entry is a top level item too, often with the work's own title; it is no entry.
          if (it?.data && !it.data.deleted && !["attachment", "note", "annotation"].includes(it.data.itemType)) seen.set(it.key, it);
        }
      }
      return bestZoteroMatch(paper, [...seen.values()]);
    };
    // By identifier first: an item with the work's DOI or arXiv id is the work, and the word searches
    // (four more requests) are then not needed.
    let best = byId.length ? await search(byId) : null;
    // (One of them refused: the other may have found only a preprint of it, so the words are searched too.)
    if (!best || best.strength < ID_MATCH || refused) {
      // A title of short words only ("Trust"): searched for as it is written.
      if (!byWords.length && String(title ?? "").trim()) byWords.push({ q: String(title).trim().slice(0, 200), mode: "titleCreatorYear" });
      if (!byId.length && !byWords.length) throw new Error("There is nothing to search Zotero by: the work has no title, DOI or arXiv id.");
      if (byWords.length) best = await search(byWords);
    }
    matchedItem = best?.item ?? null;
    // A search Zotero refused may have been the one that had it: that is "not checked", never "not in Zotero".
    if (!matchedItem && refused) throw new Error(`Zotero could not be searched (HTTP ${refused}); try again shortly.`);
    // Titles are compared by their Latin letters and digits: one with none (another script) cannot be told
    // from any other, so without an identifier match the answer is not known.
    if (!matchedItem && !normalizeTitle(title)) throw new Error("This title cannot be compared with Zotero's: it has no Latin letters or digits.");
  }

  if (!matchedItem) return { found: false, hasPdf: false, pdfSyncedToCloud: false };

  const childRes = await fetch(`${base}/items/${encodeURIComponent(matchedItem.key)}/children`, { headers });
  let pdfAttachment = null;
  // If the attachment list cannot be read, the PDF status is unknown: say so rather than "no PDF".
  const pdfKnown = childRes.ok;
  if (childRes.ok) {
    const children = await childRes.json();
    if (Array.isArray(children)) {
      const pdfs = children.filter((c) => !c.data?.deleted && isPdfAttachment(c.data));
      // With several PDFs on the item, prefer one whose file has reached Zotero's cloud storage.
      pdfAttachment = pdfs.find((c) => c.data.md5) || pdfs[0] || null;
    }
  }

  // An attachment has an md5 once its file is uploaded; a HEAD on the file confirms it can be fetched.
  let pdfSyncedToCloud = false;
  if (pdfAttachment?.data?.md5) {
    try {
      const headRes = await fetch(`${base}/items/${encodeURIComponent(pdfAttachment.key)}/file`, { method: "HEAD", headers, redirect: "manual" });
      pdfSyncedToCloud = headRes.status === 200 || headRes.status === 302 || headRes.status === 307;
    } catch {
      pdfSyncedToCloud = true;
    }
  }

  const d = matchedItem.data || {};
  return {
    found: true,
    hasPdf: Boolean(pdfAttachment),
    pdfKnown,
    pdfSyncedToCloud,
    zoteroItemKey: matchedItem.key,
    zoteroPdfKey: pdfAttachment?.key || null,
    pdfFilename: pdfAttachment?.data?.filename || null,
    title: d.title || null,
    doi: zoteroItemDoi(d) || null,
    abstract: d.abstractNote || null,
    venue: d.publicationTitle || d.proceedingsTitle || d.bookTitle || null,
    authors: formatCreators(d.creators),
    year: parseYear(d.date),
    arxivId: zoteroItemArxivId(d) || null,
  };
}

/** Thrown when Zotero reading would run past the caller's time budget (a deadline in ms since the epoch). */
export class ZoteroTimeBudgetError extends Error {
  constructor(message = "Reading Zotero would take longer than this request may run") {
    super(message);
    this.name = "ZoteroTimeBudgetError";
  }
}

// Zotero may ask clients to slow down: a `Backoff` header (seconds) on any response means "pause
// before the next request", and a 429 or 503 carries `Retry-After`. Both are honoured here while the
// wait fits within the deadline; past it, ZoteroTimeBudgetError is thrown so the caller can hand the
// reading to the worker instead.
let backoffUntil = 0;
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const headerSeconds = (r, name) => {
  const n = Number(r.headers.get(name));
  return Number.isFinite(n) && n > 0 ? n : 0;
};

async function zoteroFetch(url, init, deadline = Infinity) {
  for (let attempt = 0; ; attempt++) {
    const wait = backoffUntil - Date.now();
    if (wait > 0) {
      if (Date.now() + wait >= deadline) throw new ZoteroTimeBudgetError(`Zotero asked for a ${Math.ceil(wait / 1000)} s pause, past this request's time budget`);
      await sleep(wait);
    }
    const left = deadline - Date.now();
    if (left <= 0) throw new ZoteroTimeBudgetError();
    let r;
    try {
      r = await fetch(url, Number.isFinite(left) ? { ...init, signal: AbortSignal.timeout(left) } : init);
    } catch (err) {
      if (err?.name === "TimeoutError" || err?.name === "AbortError") throw new ZoteroTimeBudgetError();
      throw err;
    }
    const backoff = headerSeconds(r, "Backoff");
    if (backoff) backoffUntil = Math.max(backoffUntil, Date.now() + backoff * 1000);
    if ((r.status === 429 || r.status === 503) && attempt < 3) {
      const retryAfter = headerSeconds(r, "Retry-After") || backoff || 2 * (attempt + 1);
      backoffUntil = Math.max(backoffUntil, Date.now() + retryAfter * 1000);
      continue;
    }
    return r;
  }
}

// Pages through every item a listing returns (8 pages at a time). `libraryVersion` is the one the
// first page reports: a change landing while later pages are read is then read again next time.
async function fetchAllPages(urlBase, headers, deadline) {
  const first = await zoteroFetch(`${urlBase}&limit=100&start=0`, { headers }, deadline);
  if (!first.ok) throw new Error(`Zotero API error (HTTP ${first.status})`);
  const total = Number(first.headers.get("Total-Results") || 0);
  const libraryVersion = Number(first.headers.get("Last-Modified-Version") || 0);
  const items = await first.json();
  const starts = [];
  for (let start = 100; start < total; start += 100) starts.push(start);
  for (let i = 0; i < starts.length; i += 8) {
    const pages = await Promise.all(
      starts.slice(i, i + 8).map(async (start) => {
        for (let attempt = 0; attempt < 3; attempt++) {
          const r = await zoteroFetch(`${urlBase}&limit=100&start=${start}`, { headers }, deadline);
          if (r.ok) return r.json();
          if (Date.now() + 800 * (attempt + 1) >= deadline) throw new ZoteroTimeBudgetError();
          await sleep(800 * (attempt + 1));
        }
        throw new Error(`Zotero API page ${start} failed`);
      })
    );
    for (const page of pages) if (Array.isArray(page)) items.push(...page);
  }
  return { items, libraryVersion };
}

/** Adds a PDF attachment to a `pdfByParent` map; one whose file is uploaded (it has an md5) wins. */
function addPdf(pdfByParent, parent, a) {
  const d = a.data || {};
  if (d.deleted || !isPdfAttachment(d)) return;
  const prev = pdfByParent.get(parent);
  if (!prev || (!prev.md5 && d.md5)) pdfByParent.set(parent, { key: a.key, md5: d.md5 || null, filename: d.filename || null });
}

/**
 * The owner's library: top level items, and for each the PDF attachment to use (if any). With
 * `sinceVersion` > 0 only what changed after that library version is read (Zotero's `since=`), so
 * `topItems` holds the changed items only and `pdfByParent` may name parents that are not among them
 * (a PDF added to an older item). Without it, the whole library.
 *
 * `libraryVersion` is the lower of the two listings' versions: the two requests run in parallel, and a
 * change that lands between them is in one listing only. Recording the higher one as the watermark
 * would skip that change for good; the lower one means it is read again next time.
 */
export async function fetchZoteroLibrary({ apiKey, userId, sinceVersion = 0, deadline = Infinity }) {
  const headers = headersFor(apiKey);
  const base = `${zoteroBase()}/users/${userId}`;
  const since = sinceVersion > 0 ? `&since=${Math.trunc(sinceVersion)}` : "";
  const [top, att] = await Promise.all([
    fetchAllPages(`${base}/items/top?itemType=-note${since}`, headers, deadline),
    fetchAllPages(`${base}/items?itemType=attachment${since}`, headers, deadline),
  ]);

  const pdfByParent = new Map();
  for (const a of att.items) if (a?.data?.parentItem) addPdf(pdfByParent, a.data.parentItem, a);
  const topItems = top.items.filter((it) => it?.data && !it.data.deleted && it.data.itemType !== "attachment" && it.data.itemType !== "note");
  // PDFs with no entry: the worker finds out what they are (`lit zotero strays`).
  const strays = att.items.filter((a) => a?.data && isStray(a)).map((a) => a.key);
  return { libraryVersion: Math.min(top.libraryVersion, att.libraryVersion), topItems, pdfByParent, strays };
}

/**
 * A second PDF under an entry does not take the place of the one a paper was converted from, while that is
 * still there (the worker's `lit zotero sync` does the same). Changes `pdfByParent`.
 */
export async function keepConvertedPdfs({ apiKey, userId, papers, pdfByParent, deadline = Infinity }) {
  const used = papers.filter((p) => p.markdown_path && p.zotero_item_key && p.zotero_pdf_key && !hasWrongPdf(p) && (pdfByParent.get(p.zotero_item_key)?.key ?? p.zotero_pdf_key) !== p.zotero_pdf_key);
  for (let i = 0; i < used.length; i += 50) {
    const keys = used.slice(i, i + 50).map((p) => p.zotero_pdf_key);
    const r = await zoteroFetch(`${zoteroBase()}/users/${userId}/items?itemKey=${keys.join(",")}&limit=50`, { headers: headersFor(apiKey) }, deadline);
    if (!r.ok) throw new Error(`Zotero API error (HTTP ${r.status})`);
    const live = new Map((await r.json()).map((a) => [a.key, a.data]));
    for (const p of used.slice(i, i + 50)) {
      const d = live.get(p.zotero_pdf_key);
      if (d && !d.deleted && d.parentItem === p.zotero_item_key && d.md5) pdfByParent.set(p.zotero_item_key, { key: p.zotero_pdf_key, md5: d.md5, filename: d.filename || null });
    }
  }
}

/**
 * One request to the library for core's fileStray / undoStray (zoteroStray.ts). A POST carries a write
 * token, so that a repeat never makes a second item.
 */
export function zoteroCall({ apiKey, userId, deadline = Date.now() + 40_000 }) {
  return async (method, path, body, version) => {
    const headers = { ...headersFor(apiKey), "Content-Type": "application/json" };
    if (version !== undefined) headers["If-Unmodified-Since-Version"] = String(version);
    if (method === "POST") headers["Zotero-Write-Token"] = randomBytes(16).toString("hex");
    const r = await zoteroFetch(`${zoteroBase()}/users/${userId}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, deadline);
    return { status: r.status, json: await r.json().catch(() => null) };
  };
}

/**
 * What changed in Zotero since `sinceVersion` (the reading loop's own watermark,
 * meta.zotero_annotation_state): the number of annotations and notes changed or trashed (one request
 * with limit=1 that reads Total-Results), and the keys Zotero lists as permanently deleted (`/deleted`
 * gives keys only, of every kind; the caller keeps those that are known annotations or notes).
 */
export async function countReadingChangesSince({ apiKey, userId, sinceVersion, deadline = Infinity }) {
  const headers = headersFor(apiKey);
  const base = `${zoteroBase()}/users/${userId}`;
  const since = Math.trunc(sinceVersion);
  const [changed, deleted] = await Promise.all([
    zoteroFetch(`${base}/items?itemType=${encodeURIComponent("annotation || note")}&includeTrashed=1&since=${since}&limit=1`, { headers }, deadline),
    zoteroFetch(`${base}/deleted?since=${since}`, { headers }, deadline),
  ]);
  if (!changed.ok) throw new Error(`Zotero API error (HTTP ${changed.status})`);
  if (!deleted.ok) throw new Error(`Zotero API error (HTTP ${deleted.status})`);
  const body = await deleted.json();
  return {
    changed: Number(changed.headers.get("Total-Results") || 0),
    deletedKeys: Array.isArray(body?.items) ? body.items.map(String) : [],
  };
}

/** Above this many items, one paged listing of every attachment is cheaper than a request per item. */
export const CHILDREN_REQUEST_LIMIT = 50;

/**
 * The PDF attachment to use for each of the given items, for items whose attachments are not in a
 * `since=` delta. Up to CHILDREN_REQUEST_LIMIT items: their children, one request per item. More:
 * the whole attachment listing, paged (about 20 requests for a library of 2,000 attachments, instead
 * of one per item). Returns { pdfByParent, via: "children" | "attachments" }.
 */
export async function fetchZoteroChildPdfs({ apiKey, userId, itemKeys, deadline = Infinity }) {
  const headers = headersFor(apiKey);
  const base = `${zoteroBase()}/users/${userId}`;
  const keys = [...new Set((itemKeys || []).filter(Boolean))];
  const pdfByParent = new Map();
  if (keys.length > CHILDREN_REQUEST_LIMIT) {
    const wanted = new Set(keys);
    const { items } = await fetchAllPages(`${base}/items?itemType=attachment`, headers, deadline);
    for (const a of items) if (wanted.has(a?.data?.parentItem)) addPdf(pdfByParent, a.data.parentItem, a);
    return { pdfByParent, via: "attachments" };
  }
  for (let i = 0; i < keys.length; i += 8) {
    await Promise.all(
      keys.slice(i, i + 8).map(async (key) => {
        const r = await zoteroFetch(`${base}/items/${encodeURIComponent(key)}/children`, { headers }, deadline);
        if (!r.ok) throw new Error(`Zotero API error (HTTP ${r.status})`);
        const children = await r.json();
        for (const c of Array.isArray(children) ? children : []) addPdf(pdfByParent, key, c);
      })
    );
  }
  return { pdfByParent, via: "children" };
}

/**
 * An attachment's file from Zotero's storage, as an upstream Response to stream on. Zotero answers
 * `/items/<key>/file` with a redirect to a short-lived storage URL; that hop is followed here without
 * the API key (the storage host needs none, and must not be sent it). `range` is a browser's Range
 * header passed through, so a PDF viewer can fetch a large file in parts.
 */
export async function fetchZoteroFile({ apiKey, userId, key, range }) {
  const get = (location) => fetch(location, { headers: range ? { Range: range } : {}, signal: AbortSignal.timeout(50_000) });
  // A PDF viewer asks for a file in many ranges. The storage URL Zotero hands out is good for a short
  // while, so it is kept (in this function instance only) and Zotero's API is asked once, not per range.
  const cacheKey = `${userId}/${key}`;
  const kept = storageUrls.get(cacheKey);
  if (kept && kept.until > Date.now()) {
    const again = await get(kept.location);
    if (again.ok) return again;
    await again.body?.cancel().catch(() => undefined);
  }
  storageUrls.delete(cacheKey);
  const url = `${zoteroBase()}/users/${userId}/items/${encodeURIComponent(key)}/file`;
  const first = await zoteroFetch(url, { headers: headersFor(apiKey), redirect: "manual" }, Date.now() + 20_000);
  if (first.status < 300 || first.status >= 400) return first;
  const location = first.headers.get("location");
  if (!location) throw new Error("Zotero redirected the file request without a location.");
  const resolved = new URL(location, url).href;
  if (storageUrls.size > 200) storageUrls.clear();
  storageUrls.set(cacheKey, { location: resolved, until: Date.now() + STORAGE_URL_TTL_MS });
  return get(resolved);
}

const STORAGE_URL_TTL_MS = 45_000;
const storageUrls = new Map();
