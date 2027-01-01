// Vercel Serverless Function: /api/zotero-resync
//
// The "Resync Zotero" button. It reads the owner's Zotero library, records what it finds in the
// database (the single source of truth), and starts the import worker when there is something to ingest.
//
//   GET                       -> which parts are configured on this deployment
//   POST {}                   -> library resync: what changed in Zotero since the last sync
//   POST { full: true }       -> whole library resync
//   POST { paperId, title, doi, zoteroItemKey, authors, year, arxivId }
//                             -> check one catalogue paper
//   (either POST with triggerImport: false only looks: nothing is saved and no job is started)
//
// What a resync does:
//   1. Matches Zotero items to catalogue papers (by the linked item key, DOI, arXiv id, then title plus
//      first author) and writes the Zotero fields of the papers that changed to the `papers` table, in
//      one batch: `zotero_status`, `zotero_item_key`, `zotero_pdf_key` and `zotero_pdf_synced` in the
//      `data` JSON, the three mirror columns, and `updated_at`. Nothing else in a paper is touched
//      (abstract, DOI and author fixes from Zotero are made by the worker's `lit zotero sync`).
//   2. Matches the Zotero items that belong to no catalogue paper against the screening records with
//      `decision = 'needs_abstract'`. The site does not edit `screening_log` (the CLI owns it): the
//      links go into the job payload (`payload.screening = [{ id, zotero_item_key, ... }]`), and the
//      worker stores them on the records and recovers the abstracts.
//   3. If there is anything to ingest (a catalogue paper with an uploaded PDF and no Markdown, or a
//      missing abstract record found in Zotero with an uploaded PDF or an abstract), inserts a row in
//      `jobs` (type `zotero_import`, status `queued`) and dispatches the corpus repo's
//      zotero-sync.yml with the job id. If such a job is already queued or running, no second one is
//      started: the existing job is returned. A job is also queued when the last finished job left
//      items for the next run (its result's `remaining`; the worker takes a few items per run), so
//      that they do not wait for the next change in Zotero.
//
// Large deltas. The changed items' PDFs are read one `/children` request per item for up to 50 items,
// and from the whole attachment listing beyond that. Zotero's `Backoff` and `Retry-After` are honoured.
// If reading would take longer than ZOTERO_READ_BUDGET_MS, nothing is matched here: a job is queued
// with no specific items (`read_incomplete: true`) and the worker reads the delta itself.
//
// Incremental reads. The Zotero library version that the last sync read up to (the "watermark") is
// kept in the database as `meta.zotero_sync_state` = {"userId","libraryVersion","syncedAt"}. The
// worker's `lit zotero sync` reads it (through `lit db pull`) and advances it (through `lit db push`)
// once it has processed the delta; `lit db push` never lowers it. A resync reads the same watermark
// and asks Zotero only for what changed since (`since=`), unless the body says `full: true` or there
// is no watermark yet.
//
// No delta may be skipped between this endpoint and the worker. The worker does more with a changed
// item than this endpoint does (it sends new items to Screening, takes abstract and DOI fixes, and
// keeps the PDF keys of screening records current), so this endpoint must not move the watermark
// past anything the worker has yet to see. The rule:
//   - a worker job is queued, or one is already queued or running: the watermark is left alone; the
//     worker's own `lit zotero sync` reads from it and advances it when it finishes;
//   - no job: the watermark is advanced only when the delta held nothing the worker acts on (no top
//     level item and no PDF attachment: only notes, annotations and the like). Otherwise the next
//     resync simply reads the same, still small, delta again.
// The write is conditional, so it can never lower a version the worker wrote in the meantime.
//
// Highlights and notes. The reading loop (annotations and child notes, from which read depth is derived)
// has its own watermark, `meta.zotero_annotation_state`, written only by the worker. An incremental
// resync (incremental or full) also asks Zotero whether any annotation or note changed or was deleted
// since it (one request each; deletions count only when the database holds the key), and whether a
// changed catalogue item gained, dropped or changed a #deep / #skimmed / #unread tag against the
// override the worker recorded; if so it queues the worker (`reading_changes`, `override_tag_changes`
// in the payload). Before the first
// `lit zotero sync --annotations-backfill` there is no such watermark and nothing is asked.
//
// Nothing is committed to GitHub from here. graph.json changes when the worker has finished and
// pushed new viewer data; until then the viewer overlays the live state from /api/zotero-state.
// Writes are gated by the optional SYNC_PASSCODE.

import { ID_PATTERN, dbConfigured, parseBody, passcodeOk, query, writeBatch } from "../_db.js";
import { STALE_ERROR, ZOTERO_JOB_TYPE, activeJob, getJob } from "../_jobs.js";
import { workFromPaper, worksWritable } from "../_works.js";
import { recordArxivId, titleMatchScore } from "@lit-workbench/core/dist/match.js";
import {
  ZoteroTimeBudgetError,
  bestZoteroMatch,
  checkPaperInZotero,
  countReadingChangesSince,
  fetchZoteroChildPdfs,
  fetchZoteroLibrary,
  keepConvertedPdfs,
  normalizeDoi,
  overrideTagOf,
  resolveZoteroUserId,
  zoteroCopyPreference,
  zoteroItemArxivId,
  zoteroItemDoi,
} from "../_zotero.js";

const repoOwner = () => (process.env.GITHUB_REPO_OWNER || "").trim();
const corpusRepo = () => (process.env.GITHUB_CORPUS_REPO || "").trim();
const WORKFLOW_FILE = "zotero-sync.yml";
const workflowUrl = () => {
  const owner = repoOwner();
  const repo = corpusRepo();
  return owner && repo ? `https://github.com/${owner}/${repo}/actions/workflows/${WORKFLOW_FILE}` : "";
};
const githubApi = () => (process.env.GITHUB_API_BASE || "https://api.github.com").replace(/\/+$/, "");

/** An abstract in the Zotero item that the worker can screen on without the PDF (same bar as the CLI's policy). */
const usableAbstract = (text) => {
  const t = String(text || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return t.length >= 150 && t.split(" ").length >= 20;
};

const PAYLOAD_LIST_CAP = 500;

/**
 * How long the library resync may spend reading Zotero (the route may run for 60 s, see vercel.json,
 * and still has the database to read and write). A delta that takes longer to read is left to the
 * worker: a job is queued without reading further.
 */
const ZOTERO_READ_BUDGET_MS = 35 * 1000;

// ---------------------------------------------------------------------------------------------
// Papers: the Zotero fields, in the data JSON and in the mirror columns
// ---------------------------------------------------------------------------------------------

/**
 * Apply what Zotero says to a paper record. Only the Zotero fields change. Returns true when any did.
 * `pdfUploaded` is true / false when the attachment listing shows it, undefined when it is not known.
 */
export function applyZoteroState(rec, { itemKey, pdfKey, hasPdf, pdfUploaded }, now) {
  let changed = false;
  const status = hasPdf ? "in_zotero_pdf" : "in_zotero_no_pdf";
  if (rec.zotero_status !== status) {
    rec.zotero_status = status;
    changed = true;
  }
  if (itemKey && rec.zotero_item_key !== itemKey) {
    rec.zotero_item_key = itemKey;
    changed = true;
  }
  if (pdfKey && rec.zotero_pdf_key !== pdfKey) {
    rec.zotero_pdf_key = pdfKey;
    changed = true;
  }
  // Kept only while the answer is "not uploaded yet", as the CLI does (zotero.ts, setPdfSynced).
  if (pdfUploaded === false && rec.zotero_pdf_synced !== false) {
    rec.zotero_pdf_synced = false;
    changed = true;
  } else if ((pdfUploaded === true || !hasPdf) && rec.zotero_pdf_synced !== undefined) {
    delete rec.zotero_pdf_synced;
    changed = true;
  }
  if (changed) rec.updated_at = now;
  return changed;
}

const col = (v) => (typeof v === "string" && v !== "" ? v : null);

/**
 * The statements for one changed paper: its UPDATE, conditional on the row still holding the JSON
 * that was read, so a worker push that lands in between is not overwritten (the next resync picks the
 * paper up again); then, once the database has works, a copy of the paper row onto its live work,
 * which the graph reads. The paper's statement comes first in the returned list.
 */
function paperUpdates(rec, rawData, now, withWorks) {
  const data = JSON.stringify(rec);
  const statements = [
    {
      sql: "UPDATE papers SET data = ?, zotero_status = ?, zotero_item_key = ?, zotero_pdf_key = ?, updated_at = ? WHERE id = ? AND data = ?",
      args: [data, col(rec.zotero_status), col(rec.zotero_item_key), col(rec.zotero_pdf_key), now, rec.id, rawData],
    },
  ];
  if (withWorks) statements.push(workFromPaper(rec.id));
  return statements;
}

/**
 * The worker marks a paper whose PDF it deferred to a local run (too large for the cloud) with
 * `ingest_deferred`, naming the attachment it deferred. That PDF alone is no reason for a cloud job;
 * a different attachment is. (The field is optional: records written before it existed lack it.)
 */
const deferredForLocal = (p) => {
  const d = p.ingest_deferred;
  if (!d || !p.zotero_pdf_key) return false;
  return typeof d === "string" ? d === p.zotero_pdf_key : d.zotero_pdf_key === p.zotero_pdf_key;
};

const canIngestPaper = (p) =>
  !p.markdown_path && p.zotero_status === "in_zotero_pdf" && Boolean(p.zotero_pdf_key) && p.zotero_pdf_synced !== false && !deferredForLocal(p);

// ---------------------------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------------------------

function ghHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

function newJobId() {
  const prefix = process.env.JOB_ID_PREFIX || "zotero-";
  return `${prefix}${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Queue an import job and start its worker, unless one is already queued or running.
 * Returns { job, existing } or { job: null, error } when the worker could not be started.
 */
async function queueImportJob(token, payload, workflowInputs = {}) {
  let current = await activeJob(ZOTERO_JOB_TYPE);
  if (current?.stale) {
    // A job nobody is working on must not block the queue for ever.
    await writeBatch([
      {
        sql: "UPDATE jobs SET status = 'failed', error = ?, finished_at = ? WHERE id = ? AND status IN ('queued', 'running')",
        args: [STALE_ERROR, new Date().toISOString(), current.id],
      },
    ]);
    current = await activeJob(ZOTERO_JOB_TYPE);
  }
  if (current) return { job: current, existing: true };

  const id = newJobId();
  const now = new Date().toISOString();
  // The insert itself checks that nothing is active, so two clicks at once cannot both queue a job.
  const [inserted] = await writeBatch([
    {
      sql: `INSERT INTO jobs (id, type, status, payload, created_at)
            SELECT ?, ?, 'queued', ?, ?
            WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE type = ? AND status IN ('queued', 'running'))`,
      args: [id, ZOTERO_JOB_TYPE, JSON.stringify(payload), now, ZOTERO_JOB_TYPE],
    },
  ]);
  if (!inserted.rowsAffected) return { job: await activeJob(ZOTERO_JOB_TYPE), existing: true };

  const owner = repoOwner();
  const repo = corpusRepo();
  if (!owner || !repo) {
    const error = "GITHUB_REPO_OWNER and GITHUB_CORPUS_REPO must be set on this deployment, so the import worker cannot be started.";
    await writeBatch([{ sql: "UPDATE jobs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?", args: [error, new Date().toISOString(), id] }]);
    return { job: await getJob(id), existing: false, error };
  }

  let error = null;
  try {
    const dispatch = await fetch(`${githubApi()}/repos/${owner}/${repo}/actions/workflows/${WORKFLOW_FILE}/dispatches`, {
      method: "POST",
      headers: ghHeaders(token),
      body: JSON.stringify({ ref: "main", inputs: { job_id: id, ...workflowInputs } }),
    });
    if (!dispatch.ok) {
      const t = await dispatch.text().catch(() => "");
      error = `The import workflow could not be started (GitHub answered HTTP ${dispatch.status}): ${t.slice(0, 200)}`;
    }
  } catch (err) {
    error = `The import workflow could not be started: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (error) {
    // Not left queued: nothing would ever pick it up, and it would block the next attempt.
    await writeBatch([{ sql: "UPDATE jobs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?", args: [error, new Date().toISOString(), id] }]);
    return { job: await getJob(id), existing: false, error };
  }
  return { job: await getJob(id), existing: false };
}

/**
 * What the most recent finished import job left for the next run: the worker handles at most a few
 * items per run (the workflow's `limit`) and reports the rest as `remaining`. Items it deferred to a
 * local run or failed on are not counted there, so a leftover never asks for a job that cannot finish.
 * Returns { jobId, papers, screening } or null.
 */
export async function lastJobLeftover() {
  const [row] = await query(
    `SELECT id, result FROM jobs WHERE type = ? AND status IN ('succeeded', 'failed') AND finished_at IS NOT NULL
      ORDER BY finished_at DESC LIMIT 1`,
    [ZOTERO_JOB_TYPE]
  );
  if (!row?.result) return null;
  let r;
  try {
    r = JSON.parse(row.result);
  } catch {
    return null;
  }
  if (!r || typeof r !== "object" || r.dry_run) return null;
  const n = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.trunc(Number(v)) : 0);
  const papers = n(r.remaining?.papers);
  const screening = n(r.remaining?.screening);
  return papers || screening ? { jobId: row.id, papers, screening } : null;
}

// ---------------------------------------------------------------------------------------------
// The Zotero sync watermark (see the rules at the top of this file)
// ---------------------------------------------------------------------------------------------

export const SYNC_STATE_KEY = "zotero_sync_state";
/**
 * The reading loop's watermark (annotations and child notes), kept apart from the item watermark and
 * advanced only by the worker's `lit zotero sync`. This route reads it to see whether highlights or notes
 * changed, which the item delta does not show, and queues the worker when they have; it never writes it.
 */
export const ANNOTATION_STATE_KEY = "zotero_annotation_state";

const KEY_CHUNK = 200;

/** How many of `keys` (deleted in Zotero) are annotations or notes the database holds. */
async function countKnownReadingKeys(keys) {
  let n = 0;
  for (let i = 0; i < keys.length; i += KEY_CHUNK) {
    const chunk = keys.slice(i, i + KEY_CHUNK);
    const marks = chunk.map(() => "?").join(", ");
    const [row] = await query(
      `SELECT (SELECT count(*) FROM zotero_annotations WHERE key IN (${marks})) + (SELECT count(*) FROM zotero_notes WHERE key IN (${marks})) AS n`,
      [...chunk, ...chunk]
    );
    n += Number(row?.n ?? 0);
  }
  return n;
}

/**
 * The top level items modified since the worker last copied reading data (`version` above the
 * annotation watermark). A full resync lists the whole library, and comparing override tags across all
 * of it would queue the worker on every run for a mismatch that persists (a duplicate
 * `zotero_item_key`, say). Only an item whose tags can have changed since then is compared.
 */
export function itemsChangedSince(topItems, watermark) {
  return topItems.filter((it) => Number(it.version ?? it.data?.version ?? 0) > Number(watermark));
}

/**
 * How many changed top level items that are catalogue papers gained, dropped or changed a #deep /
 * #skimmed / #unread tag, compared with the override the worker last recorded (paper_reading_state).
 */
async function countOverrideTagChanges(topItems) {
  const byKey = new Map(topItems.map((it) => [it.key, overrideTagOf(it.data?.tags)]));
  const keys = [...byKey.keys()];
  let n = 0;
  for (let i = 0; i < keys.length; i += KEY_CHUNK) {
    const chunk = keys.slice(i, i + KEY_CHUNK);
    const rows = await query(
      `SELECT p.zotero_item_key AS item_key, s.override_tag AS override_tag
       FROM papers p LEFT JOIN paper_reading_state s ON s.paper_id = p.id
       WHERE p.zotero_item_key IN (${chunk.map(() => "?").join(", ")})`,
      chunk
    );
    for (const r of rows) if ((r.override_tag ?? null) !== byKey.get(r.item_key)) n++;
  }
  return n;
}

async function readAnnotationWatermark(userId) {
  const [row] = await query("SELECT value FROM meta WHERE key = ?", [ANNOTATION_STATE_KEY]);
  if (!row) return null;
  try {
    const v = JSON.parse(row.value);
    const libraryVersion = Number(v?.libraryVersion);
    return String(v?.userId) === String(userId) && Number.isFinite(libraryVersion) && libraryVersion > 0 ? libraryVersion : null;
  } catch {
    return null;
  }
}

/** The watermark for this Zotero user, or null when there is none (or it is for another library). */
export async function readSyncWatermark(userId) {
  const [row] = await query("SELECT value FROM meta WHERE key = ?", [SYNC_STATE_KEY]);
  if (!row) return null;
  try {
    const v = JSON.parse(row.value);
    const libraryVersion = Number(v?.libraryVersion);
    if (String(v?.userId) !== String(userId) || !Number.isFinite(libraryVersion) || libraryVersion <= 0) return null;
    return { userId: String(v.userId), libraryVersion, syncedAt: v.syncedAt || null };
  } catch {
    return null;
  }
}

/** Record `libraryVersion` as the watermark, unless the one stored is already as far or further. Returns true when written. */
async function advanceSyncWatermark(userId, libraryVersion, now) {
  const value = JSON.stringify({ userId: String(userId), libraryVersion, syncedAt: now });
  const [res] = await writeBatch([
    {
      sql: `INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value
            WHERE json_extract(meta.value, '$.userId') IS NOT json_extract(excluded.value, '$.userId')
               OR COALESCE(json_extract(meta.value, '$.libraryVersion'), 0) < json_extract(excluded.value, '$.libraryVersion')`,
      args: [SYNC_STATE_KEY, value],
    },
  ]);
  return res.rowsAffected > 0;
}

// ---------------------------------------------------------------------------------------------
// The library resync
// ---------------------------------------------------------------------------------------------

export async function resyncLibrary({ apiKey, userId, save, token, full = false }) {
  const watermark = !full && dbConfigured() ? await readSyncWatermark(userId) : null;
  const sinceVersion = watermark?.libraryVersion ?? 0;
  const incremental = sinceVersion > 0;
  const deadline = Date.now() + ZOTERO_READ_BUDGET_MS;
  let library = null;
  let childPdfsVia = null;
  try {
    library = await fetchZoteroLibrary({ apiKey, userId, sinceVersion, deadline });
    // The delta has an item's attachments only when they changed too: read the children of changed
    // items that have some, so a newly linked paper or record still learns about its older PDF.
    const deltaItemsNoPdf = library.topItems.filter((it) => !library.pdfByParent.has(it.key) && Number(it.meta?.numChildren) > 0);
    if (incremental && deltaItemsNoPdf.length) {
      const child = await fetchZoteroChildPdfs({ apiKey, userId, itemKeys: deltaItemsNoPdf.map((it) => it.key), deadline });
      childPdfsVia = child.via;
      for (const [parent, pdf] of child.pdfByParent) library.pdfByParent.set(parent, pdf);
    }
  } catch (err) {
    if (!(err instanceof ZoteroTimeBudgetError)) throw err;
    return deferLargeDelta({ save, token, incremental, sinceVersion, itemsRead: library?.topItems.length ?? null, reason: err.message });
  }
  const deltaPdfCount = library.pdfByParent.size;
  const result = {
    incremental,
    sinceVersion: incremental ? sinceVersion : null,
    watermarkAdvanced: false,
    readIncomplete: false,
    childPdfsVia,
    zotero: { found: true, globalCheck: true, libraryVersion: library.libraryVersion, itemsScanned: library.topItems.length, newlyLinked: 0 },
    saved: false,
    updatedIds: [],
    skippedIds: [],
    notUploaded: [],
    missingAbstracts: { matched: 0, ready: 0, noPdf: 0, notUploaded: 0 },
    toIngest: { papers: 0, screening: 0 },
    leftover: null,
    job: null,
    jobExisting: false,
    jobError: null,
  };
  if (!dbConfigured()) return result;

  const [paperRows, screeningRows] = await Promise.all([
    query("SELECT id, data FROM papers"),
    query(
      `SELECT id, title, doi,
              json_extract(data, '$.authors') AS authors, json_extract(data, '$.year') AS year, json_extract(data, '$.arxiv_id') AS arxiv_id
         FROM screening_log
        WHERE decision = 'needs_abstract' AND stage = 'title_abstract' AND COALESCE(decided_by, '') != 'human_verified' AND paper_id IS NULL`
    ),
  ]);
  const papers = paperRows.map((r) => JSON.parse(r.data));
  const rawById = new Map(paperRows.map((r) => [r.id, r.data]));
  try {
    await keepConvertedPdfs({ apiKey, userId, papers, pdfByParent: library.pdfByParent, deadline });
  } catch (err) {
    if (!(err instanceof ZoteroTimeBudgetError)) throw err;
    return deferLargeDelta({ save, token, incremental, sinceVersion, itemsRead: library.topItems.length, reason: err.message });
  }

  // ---- 1. catalogue papers
  const itemByKey = new Map(library.topItems.map((it) => [it.key, it]));
  // A delta cannot tell a stale link from an item that simply did not change, so every linked key counts as used.
  const usedKeys = new Set(papers.map((p) => p.zotero_item_key).filter((k) => k && (incremental || itemByKey.has(k))));
  const byDoi = new Map();
  const byArxiv = new Map();
  for (const it of library.topItems) {
    const doi = zoteroItemDoi(it.data) ?? "";
    const ax = zoteroItemArxivId(it.data);
    // Prefer the published copy when Zotero holds duplicates of one paper, and any record over a saved web page.
    const better = (prev) => !prev || zoteroCopyPreference(it.data) > zoteroCopyPreference(prev.data);
    if (doi && better(byDoi.get(doi))) byDoi.set(doi, it);
    if (ax && better(byArxiv.get(ax))) byArxiv.set(ax, it);
  }
  const freeItems = () => library.topItems.filter((it) => !usedKeys.has(it.key));

  const now = new Date().toISOString();
  const changedPapers = [];
  for (const p of papers) {
    if (p.work_type === "book" && !p.doi) continue;
    let item = p.zotero_item_key ? itemByKey.get(p.zotero_item_key) : null;
    if (!item && incremental && p.zotero_item_key) {
      // The linked item did not change, but its PDF may have (uploaded later, or replaced).
      const pdf = library.pdfByParent.get(p.zotero_item_key);
      if (pdf && applyZoteroState(p, { itemKey: p.zotero_item_key, pdfKey: pdf.key, hasPdf: true, pdfUploaded: Boolean(pdf.md5) }, now)) {
        changedPapers.push(p);
      }
      continue;
    }
    if (!item) {
      // 1. identifiers, 2. best fuzzy title + first author match among the Zotero items not yet linked
      const pDoi = normalizeDoi(p.doi);
      const pArxiv = recordArxivId({ arxiv_id: p.arxiv_id, doi: pDoi });
      item = (pDoi && byDoi.get(pDoi)) || (pArxiv && byArxiv.get(pArxiv)) || null;
      if (item && usedKeys.has(item.key)) item = null;
      if (!item && String(p.title || "").length >= 12) item = bestZoteroMatch(p, freeItems())?.item ?? null;
      if (item) {
        usedKeys.add(item.key);
        result.zotero.newlyLinked++;
      }
    }
    if (!item) continue;
    const pdf = library.pdfByParent.get(item.key);
    // Never downgrade: a PDF the worker already confirmed on this item stays confirmed.
    const hasPdf = Boolean(pdf) || (p.zotero_status === "in_zotero_pdf" && p.zotero_item_key === item.key);
    const changed = applyZoteroState(p, { itemKey: item.key, pdfKey: pdf?.key, hasPdf, pdfUploaded: pdf ? Boolean(pdf.md5) : undefined }, now);
    if (changed) changedPapers.push(p);
  }

  if (save && changedPapers.length) {
    const withWorks = await worksWritable(query);
    const perPaper = withWorks ? 2 : 1;
    const results = await writeBatch(changedPapers.flatMap((p) => paperUpdates(p, rawById.get(p.id), now, withWorks)));
    changedPapers.forEach((p, i) => (results[i * perPaper].rowsAffected ? result.updatedIds : result.skippedIds).push(p.id));
    result.saved = result.updatedIds.length > 0;
  }
  result.notUploaded = papers.filter((p) => !p.markdown_path && p.zotero_status === "in_zotero_pdf" && p.zotero_pdf_synced === false).map((p) => p.id);
  const ingestPapers = papers.filter(canIngestPaper);

  // ---- 2. missing abstract records, against the Zotero items no catalogue paper is linked to
  const links = [];
  if (screeningRows.length) {
    const records = screeningRows.map((r) => ({
      id: r.id,
      // A title as the related work import stored it may start with "2019. ".
      title: String(r.title || "").replace(/^\s*\d{4}[a-z]?\.\s+/, "").trim(),
      doi: normalizeDoi(r.doi),
      authors: (() => {
        try {
          return JSON.parse(r.authors || "[]");
        } catch {
          return [];
        }
      })(),
      year: r.year == null ? null : Number(r.year),
      arxiv_id: recordArxivId({ arxiv_id: r.arxiv_id }),
    }));
    const recByDoi = new Map();
    const recByArxiv = new Map();
    for (const r of records) {
      if (r.doi && !recByDoi.has(r.doi)) recByDoi.set(r.doi, r);
      if (r.arxiv_id && !recByArxiv.has(r.arxiv_id)) recByArxiv.set(r.arxiv_id, r);
    }
    const candidates = [];
    for (const item of freeItems()) {
      const d = item.data;
      const doi = zoteroItemDoi(d) ?? "";
      const ax = zoteroItemArxivId(d);
      if (String(d.title || "").length < 12 && !doi && !ax) continue;
      let rec = (doi && recByDoi.get(doi)) || (ax && recByArxiv.get(ax)) || null;
      let strength = rec ? 3 : 0;
      if (!rec) {
        const best = bestRecordFor(item, records);
        if (best) ({ rec, strength } = best);
      }
      if (!rec) continue;
      const pdf = library.pdfByParent.get(item.key);
      candidates.push({ rec, item, pdf, rank: strength + (pdf?.md5 ? 0.5 : pdf ? 0.2 : 0) + zoteroCopyPreference(d) });
    }
    // One Zotero item per record: the best match, preferring a copy whose PDF is uploaded.
    candidates.sort((a, b) => b.rank - a.rank);
    const taken = new Set();
    for (const c of candidates) {
      if (taken.has(c.rec.id)) continue;
      taken.add(c.rec.id);
      links.push({
        id: c.rec.id,
        title: c.rec.title,
        zotero_item_key: c.item.key,
        zotero_pdf_key: c.pdf?.key ?? null,
        pdf_uploaded: Boolean(c.pdf?.md5),
        has_abstract: usableAbstract(c.item.data.abstractNote),
      });
    }
  }
  const ingestLinks = links.filter((l) => l.pdf_uploaded || l.has_abstract);
  result.missingAbstracts = {
    matched: links.length,
    ready: ingestLinks.length,
    noPdf: links.filter((l) => !l.zotero_pdf_key && !l.has_abstract).length,
    notUploaded: links.filter((l) => l.zotero_pdf_key && !l.pdf_uploaded && !l.has_abstract).length,
  };
  result.toIngest = { papers: ingestPapers.length, screening: ingestLinks.length };
  // Items the last job left for the next run: the delta no longer shows them (the missing abstract
  // records it linked, above all), so without this they would wait for a change in Zotero.
  result.leftover = await lastJobLeftover();
  // Highlights, notes and read-depth override tags changed since the worker last copied them. Only
  // once the reading loop has a watermark (before its first backfill there is nothing to keep up to
  // date), on incremental and full resyncs alike. Best effort: a failure here does not stop the resync.
  result.readingChanges = 0;
  result.overrideTagChanges = 0;
  try {
    const annVersion = await readAnnotationWatermark(userId);
    if (annVersion) {
      const { changed, deletedKeys } = await countReadingChangesSince({ apiKey, userId, sinceVersion: annVersion, deadline });
      result.readingChanges = changed + (await countKnownReadingKeys(deletedKeys));
      result.overrideTagChanges = await countOverrideTagChanges(itemsChangedSince(library.topItems, annVersion));
    }
  } catch (err) {
    result.readingChangesError = err instanceof Error ? err.message : String(err);
  }

  // PDFs saved with no entry, new since the last sync: the worker finds out what they are.
  result.strays = await newStrays(library.strays);

  // ---- 3. the job
  if (save && (result.strays > 0 || ingestPapers.length || ingestLinks.length || result.leftover || result.readingChanges > 0 || result.overrideTagChanges > 0)) {
    if (!token) {
      result.jobError = "GITHUB_DISPATCH_TOKEN is not set on this deployment, so the import worker cannot be started.";
    } else {
      const payload = {
        source: "resync",
        requested_at: now,
        library_version: library.libraryVersion,
        // The worker's `lit zotero sync` reads from the stored watermark (left alone here) and advances it.
        since_version: incremental ? sinceVersion : null,
        // No counts when only the last job's leftovers are the reason: the worker takes the next ones.
        ...(ingestPapers.length || ingestLinks.length ? { counts: { papers: ingestPapers.length, screening: ingestLinks.length } } : {}),
        ...(result.leftover ? { leftover_from: result.leftover.jobId } : {}),
        ...(result.readingChanges > 0 ? { reading_changes: result.readingChanges } : {}),
        ...(result.overrideTagChanges > 0 ? { override_tag_changes: result.overrideTagChanges } : {}),
        ...(result.strays > 0 ? { strays: result.strays } : {}),
        papers: ingestPapers.slice(0, PAYLOAD_LIST_CAP).map((p) => ({ id: p.id, title: p.title })),
        // Every link, including the ones that cannot be ingested yet: the worker stores them on the records.
        screening: links.slice(0, PAYLOAD_LIST_CAP),
        not_uploaded: result.notUploaded.slice(0, PAYLOAD_LIST_CAP),
      };
      const queued = await queueImportJob(token, payload);
      result.job = queued.job;
      result.jobExisting = Boolean(queued.existing);
      result.jobError = queued.error ?? null;
    }
  }
  // ---- 4. the watermark: only when no worker job is in play and the delta holds nothing the worker acts on
  const workerJob = Boolean(result.job) || Boolean(result.jobError);
  if (save && !workerJob && library.libraryVersion > 0 && library.topItems.length === 0 && deltaPdfCount === 0) {
    result.watermarkAdvanced = await advanceSyncWatermark(userId, library.libraryVersion, now);
  }

  // The links are of interest to the viewer even when no job was started (nothing ready yet).
  result.missingAbstracts.links = links.slice(0, 50);
  return result;
}

/**
 * The delta was too large to read within this request's time (a bulk edit of many items, say), or
 * Zotero asked us to wait longer than that. Nothing is matched or saved here: a job is queued with no
 * specific items, and the worker's `lit zotero sync` reads the delta from the watermark (left alone)
 * and its `lit zotero ingest` takes whatever is then outstanding.
 */
async function deferLargeDelta({ save, token, incremental, sinceVersion, itemsRead, reason }) {
  const result = {
    incremental,
    sinceVersion: incremental ? sinceVersion : null,
    watermarkAdvanced: false,
    readIncomplete: true,
    readIncompleteReason: reason,
    zotero: { found: true, globalCheck: true, itemsScanned: itemsRead ?? undefined, newlyLinked: 0 },
    saved: false,
    updatedIds: [],
    skippedIds: [],
    notUploaded: [],
    missingAbstracts: { matched: 0, ready: 0, noPdf: 0, notUploaded: 0 },
    toIngest: { papers: 0, screening: 0 },
    leftover: null,
    job: null,
    jobExisting: false,
    jobError: null,
  };
  if (!save || !dbConfigured()) return result;
  if (!token) {
    result.jobError = "GITHUB_DISPATCH_TOKEN is not set on this deployment, so the import worker cannot be started.";
    return result;
  }
  const now = new Date().toISOString();
  const payload = {
    source: "resync",
    requested_at: now,
    since_version: incremental ? sinceVersion : null,
    read_incomplete: true,
    papers: [],
    screening: [],
    not_uploaded: [],
  };
  const queued = await queueImportJob(token, payload);
  result.job = queued.job;
  result.jobExisting = Boolean(queued.existing);
  result.jobError = queued.error ?? null;
  return result;
}

/** How many of these stray PDFs are not on the list yet (the zotero_strays table, which the worker makes). */
async function newStrays(keys) {
  if (!keys.length) return 0;
  const known = await query(`SELECT attachment_key FROM zotero_strays WHERE attachment_key IN (${keys.map(() => "?").join(", ")})`, keys).catch((err) => {
    if (/no such table/i.test(String(err?.message))) return [];
    throw err;
  });
  return keys.length - known.length;
}

/** The screening record a Zotero item matches best by title and first author, if any clears the bar. */
function bestRecordFor(item, records) {
  let best = null;
  for (const rec of records) {
    if (titleMatchScore(rec.title, item.data.title || "") < 0.8) continue; // cheap test first: most pairs stop here
    const strength = bestZoteroMatch(rec, [item])?.strength ?? 0;
    if (strength && (!best || strength > best.strength)) best = { rec, strength };
  }
  return best;
}

// ---------------------------------------------------------------------------------------------
// One paper
// ---------------------------------------------------------------------------------------------

async function resyncPaper({ apiKey, userId, body, save, token }) {
  const { paperId, title, doi, zoteroItemKey, authors, year, arxivId } = body;
  const zotero = await checkPaperInZotero({ apiKey, userId, zoteroItemKey, doi, title, authors, year, arxivId });
  const result = { zotero, saved: false, updatedIds: [], job: null, jobExisting: false, jobError: null, converted: false };
  if (!save || !zotero.found || !paperId || !dbConfigured()) return result;
  if (typeof paperId !== "string" || !ID_PATTERN.test(paperId)) return result;

  const rows = await query("SELECT data FROM papers WHERE id = ?", [paperId]);
  if (!rows[0]) return result; // not a catalogue paper (a candidate, say): nothing to save
  const rec = JSON.parse(rows[0].data);
  const now = new Date().toISOString();
  // Never downgrade a confirmed PDF on the same item, or when the attachment list could not be read.
  const sameItem = zotero.zoteroItemKey === rec.zotero_item_key;
  // A second PDF under the entry does not take the place of the one the paper was converted from.
  if (zotero.zoteroPdfKey) {
    const pdfByParent = new Map([[zotero.zoteroItemKey, { key: zotero.zoteroPdfKey, filename: zotero.pdfFilename }]]);
    await keepConvertedPdfs({ apiKey, userId, papers: [rec], pdfByParent });
    const use = pdfByParent.get(zotero.zoteroItemKey);
    if (use.key !== zotero.zoteroPdfKey) Object.assign(zotero, { zoteroPdfKey: use.key, pdfFilename: use.filename, pdfSyncedToCloud: true });
  }
  const hasPdf = zotero.hasPdf || (rec.zotero_status === "in_zotero_pdf" && (sameItem || zotero.pdfKnown === false));
  const changed = applyZoteroState(
    rec,
    { itemKey: zotero.zoteroItemKey, pdfKey: zotero.zoteroPdfKey, hasPdf, pdfUploaded: zotero.hasPdf ? zotero.pdfSyncedToCloud : undefined },
    now
  );
  if (changed) {
    const [res] = await writeBatch(paperUpdates(rec, rows[0].data, now, await worksWritable(query)));
    result.saved = res.rowsAffected > 0;
    if (result.saved) result.updatedIds.push(paperId);
  }
  result.converted = Boolean(rec.markdown_path);
  if (canIngestPaper(rec)) {
    if (!token) {
      result.jobError = "GITHUB_DISPATCH_TOKEN is not set on this deployment, so the import worker cannot be started.";
    } else {
      const payload = { source: "resync_paper", requested_at: now, counts: { papers: 1, screening: 0 }, papers: [{ id: rec.id, title: rec.title }], screening: [], not_uploaded: [] };
      const queued = await queueImportJob(token, payload, { paper_id: rec.id });
      result.job = queued.job;
      result.jobExisting = Boolean(queued.existing);
      result.jobError = queued.error ?? null;
    }
  }
  return result;
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const token = process.env.GITHUB_DISPATCH_TOKEN;
  const owner = repoOwner();
  const repo = corpusRepo();
  const wfUrl = workflowUrl();

  if (req.method === "GET") {
    return res.status(200).json({
      ok: true,
      mode: "database",
      zoteroConfigured: Boolean(process.env.ZOTERO_API_KEY),
      databaseConfigured: dbConfigured(),
      githubConfigured: Boolean(token && owner && repo),
      passcodeRequired: Boolean(process.env.SYNC_PASSCODE),
      workflowUrl: wfUrl,
    });
  }
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method not allowed" });

  let body;
  try {
    body = parseBody(req);
  } catch {
    return res.status(400).json({ ok: false, error: "The request body is not valid JSON." });
  }
  if (!passcodeOk(req, res, "resync Zotero")) return;

  const apiKey = process.env.ZOTERO_API_KEY;
  if (!apiKey) return res.status(500).json({ ok: false, error: "ZOTERO_API_KEY is not configured in the Vercel environment variables." });

  const save = body.triggerImport !== false;
  try {
    const userId = await resolveZoteroUserId(apiKey, process.env.ZOTERO_USER_ID);
    const single = Boolean(body.paperId || body.title || body.doi || body.zoteroItemKey);
    const result = single ? await resyncPaper({ apiKey, userId, body, save, token }) : await resyncLibrary({ apiKey, userId, save, token, full: body.full === true });
    return res.status(200).json({
      ok: true,
      databaseConfigured: dbConfigured(),
      githubConfigured: Boolean(token && owner && repo),
      workflowUrl: wfUrl,
      ...result,
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}
