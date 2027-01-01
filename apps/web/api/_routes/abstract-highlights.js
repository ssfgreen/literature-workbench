// Vercel Serverless Function: /api/abstract-highlights
//
// the owner's own highlights on abstracts (table `abstract_highlights`), made in the viewer with the same
// colours and meanings as the owner's Zotero annotations (src/utils/highlights.ts). One row per highlight:
// the character range of the abstract it covers, the text it covered when it was made (so a changed
// abstract can be re-anchored), its colour and an optional comment.
//
//   GET                                   -> { ok, configured, passcodeRequired, rows: [...] } every row
//   POST { upsert: [{ id, paper_id, start, end, quote, colour, comment?, paper_title?, created_at? }, ...],
//          delete: [id, ...] }            -> { ok, rows } every row after the change
//
// Ids are made by the viewer (random), so a highlight can be shown before the server has it. An upsert
// replaces the whole row and keeps its created_at; last write wins. A new row takes the
// client's created_at when it is a plausible time (made offline and sent later, it still sorts by when it
// was made); otherwise the time it arrives. Deleting an unknown id does
// nothing (a highlight already in Zotero is marked deleted and kept until Zotero is told: see
// SYNC_COLUMNS). Each row carries `zotero: { state, page? }`, where state is pending, synced, covered (the
// owner's own Zotero highlight already says it), no_pdf,
// wrong_pdf, pdf_unavailable, not_found, changed_in_zotero or failed. A highlight on a work known only from
// a reference list (packages/core/src/citedWork.ts) brings the work's title, and moves to the paper's own id once
// the database has the paper. Reads are open; writes are gated by the optional SYNC_PASSCODE, like project notes.

import { doiOfCitedWork, isCitedWorkId } from "@lit-workbench/core/dist/citedWork.js";
import { COLOUR_CLASSES } from "@lit-workbench/core/dist/highlights.js";
import { liveWorksOnly } from "../_works.js";
import { ID_PATTERN, dbConfigured, parseBody, passcodeOk, query, writeBatch } from "../_db.js";

export const COLOURS = COLOUR_CLASSES;
export const HIGHLIGHT_ID = /^[a-z0-9-]{8,64}$/;
export const MAX_COMMENT = 4000;
export const MAX_QUOTE = 8000;
export const MAX_TITLE = 500;
export const MAX_ROWS = 20000;
export const MAX_CHANGES = 200;

export const CREATE_TABLE = `CREATE TABLE IF NOT EXISTS abstract_highlights (
  id         TEXT PRIMARY KEY,
  paper_id   TEXT NOT NULL,
  start      INTEGER NOT NULL,
  "end"      INTEGER NOT NULL,
  quote      TEXT NOT NULL,
  colour     TEXT NOT NULL,
  comment    TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`;
const CREATE_INDEX = "CREATE INDEX IF NOT EXISTS abstract_highlights_paper ON abstract_highlights (paper_id)";

// Written by `lit zotero push-highlights` (literature-search/src/zoteroHighlights.ts), which copies the
// highlights into Zotero as annotations on each paper's PDF. A highlight that is in Zotero is not
// deleted here but marked (deleted_at), so that run can delete it from Zotero too; it then removes the row.
export const SYNC_COLUMNS = [
  ["deleted_at", "TEXT"],
  ["zotero_key", "TEXT"],
  ["zotero_version", "INTEGER"],
  ["zotero_status", "TEXT"],
  ["zotero_synced_at", "TEXT"],
  ["zotero_position", "TEXT"],
  ["zotero_pdf_key", "TEXT"],
  ["zotero_attempted_at", "TEXT"],
  ["comment_moved", "TEXT"],
  ["zotero_pushed", "TEXT"],
];
/** The title of a work the database has no record of, for lists that would only have its id to show. */
const ADDED_COLUMNS = [...SYNC_COLUMNS, ["paper_title", "TEXT"]];

/** Check and normalise a POST body. Returns null when anything in it is invalid. */
export function cleanChanges(body) {
  if (!body || typeof body !== "object") return null;
  const upsert = body.upsert ?? [];
  const del = body.delete ?? [];
  if (!Array.isArray(upsert) || !Array.isArray(del)) return null;
  if (upsert.length + del.length === 0 || upsert.length + del.length > MAX_CHANGES) return null;
  const rows = new Map();
  for (const u of upsert) {
    if (!u || typeof u !== "object") return null;
    if (typeof u.id !== "string" || !HIGHLIGHT_ID.test(u.id)) return null;
    if (typeof u.paper_id !== "string" || !ID_PATTERN.test(u.paper_id)) return null;
    if (!Number.isInteger(u.start) || !Number.isInteger(u.end) || u.start < 0 || u.end <= u.start) return null;
    if (typeof u.quote !== "string" || u.quote.length === 0 || u.quote.length > MAX_QUOTE) return null;
    if (!COLOURS.has(u.colour)) return null;
    if (u.comment !== undefined && u.comment !== null && (typeof u.comment !== "string" || u.comment.length > MAX_COMMENT)) return null;
    if (u.paper_title !== undefined && u.paper_title !== null && (typeof u.paper_title !== "string" || u.paper_title.length > MAX_TITLE)) return null;
    if (u.created_at !== undefined && u.created_at !== null && (typeof u.created_at !== "string" || u.created_at.length > 40)) return null;
    rows.set(u.id, {
      id: u.id,
      paper_id: u.paper_id,
      start: u.start,
      end: u.end,
      quote: u.quote,
      colour: u.colour,
      comment: typeof u.comment === "string" && u.comment.trim() !== "" ? u.comment : null,
      paper_title: typeof u.paper_title === "string" && u.paper_title.trim() !== "" ? u.paper_title.trim() : null,
      created_at: typeof u.created_at === "string" ? u.created_at : null,
    });
  }
  const deletes = new Set();
  for (const id of del) {
    if (typeof id !== "string" || !HIGHLIGHT_ID.test(id)) return null;
    deletes.add(id);
    rows.delete(id);
  }
  return { upsert: [...rows.values()], delete: [...deletes] };
}

/** The client's created_at when it is an ISO time no later than now and no older than a year; else null. */
export function plausibleTime(raw, now) {
  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(raw)) return null;
  const t = Date.parse(raw);
  const n = Date.parse(now);
  return Number.isFinite(t) && t <= n + 60000 && t >= n - 365 * 86400000 ? new Date(t).toISOString() : null;
}

export function statementsFor(changes, now) {
  const statements = [];
  for (const id of changes.delete) {
    statements.push({ sql: "DELETE FROM abstract_highlights WHERE id = ? AND zotero_key IS NULL", args: [id] });
    statements.push({ sql: "UPDATE abstract_highlights SET deleted_at = ?, updated_at = ? WHERE id = ? AND zotero_key IS NOT NULL", args: [now, now, id] });
  }
  for (const r of changes.upsert) {
    statements.push({
      sql: `INSERT INTO abstract_highlights (id, paper_id, start, "end", quote, colour, comment, paper_title, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              paper_id = excluded.paper_id, start = excluded.start, "end" = excluded."end", quote = excluded.quote,
              colour = excluded.colour, comment = excluded.comment, paper_title = COALESCE(excluded.paper_title, paper_title),
              deleted_at = NULL, updated_at = excluded.updated_at`,
      args: [r.id, r.paper_id, r.start, r.end, r.quote, r.colour, r.comment, r.paper_title, plausibleTime(r.created_at, now) ?? now, now],
    });
  }
  return statements;
}

/** Where the highlight stands in Zotero, for the viewer. */
export function zoteroOut(r) {
  const synced = Boolean(r.zotero_synced_at) && String(r.zotero_synced_at) >= String(r.updated_at);
  let page = null;
  try {
    const pos = r.zotero_position ? JSON.parse(String(r.zotero_position)) : null;
    if (pos && Number.isInteger(pos.pageIndex)) page = pos.pageIndex + 1;
  } catch {
    page = null;
  }
  const status = r.zotero_status ? String(r.zotero_status) : null;
  if (synced && status === "synced") return { zotero: { state: "synced", ...(page ? { page } : {}) } };
  if (status && status !== "synced" && (synced || status === "no_pdf" || status === "wrong_pdf" || status === "pdf_unavailable" || status === "failed")) {
    return { zotero: { state: status } };
  }
  return { zotero: { state: "pending" } };
}

function rowOut(r) {
  return {
    id: String(r.id),
    paper_id: String(r.paper_id),
    start: Number(r.start),
    end: Number(r.end),
    quote: String(r.quote),
    colour: String(r.colour),
    ...(r.comment ? { comment: String(r.comment) } : {}),
    ...(r.paper_title ? { paper_title: String(r.paper_title) } : {}),
    ...zoteroOut(r),
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
  };
}

/** The handler, with its database calls passed in so tests can run it against a local libSQL file. */
export function createAbstractHighlightsHandler(deps = { dbConfigured, query, writeBatch }) {
  let tableReady = false;

  async function ensureTable() {
    if (tableReady) return;
    await deps.query(CREATE_TABLE);
    await deps.query(CREATE_INDEX);
    const cols = new Set((await deps.query("PRAGMA table_info(abstract_highlights)")).map((c) => String(c.name)));
    for (const [name, type] of ADDED_COLUMNS) {
      if (cols.has(name)) continue;
      try {
        await deps.query(`ALTER TABLE abstract_highlights ADD COLUMN ${name} ${type}`);
      } catch (err) {
        // The CLI may have added it a moment ago.
        if (!/duplicate column name/i.test(err instanceof Error ? err.message : String(err))) throw err;
      }
    }
    tableReady = true;
  }

  /**
   * Moves highlights and memory prompts to the record the database now has of their work: from a screening
   * record to the paper it became, and from a work known only from a reference list to its paper or screening
   * record, however that came in.    */
  async function settle() {
    await Promise.all(["abstract_highlights", "memory_prompts"].map(settleTable));
  }

  async function settleTable(table) {
    try {
      const rows = await deps.query(
        `SELECT t.paper_id AS old, p.id AS now
           FROM (SELECT DISTINCT paper_id FROM ${table} WHERE paper_id LIKE 'scr-%') t
           LEFT JOIN screening_log s ON s.id = t.paper_id AND s.decision = 'include'
           LEFT JOIN papers p ON p.id = s.paper_id`,
      );
      const moves = new Map(rows.filter((r) => r.now).map((r) => [String(r.old), String(r.now)]));
      const cited = rows.filter((r) => !r.now && isCitedWorkId(String(r.old))).map((r) => String(r.old));
      for (const [old, now] of await recordsByIdentifier(cited)) moves.set(old, now);
      if (!moves.size) return;
      // Words highlighted on both stay two: `lit zotero push-highlights` sends only the newer of such a pair to
      // Zotero, and knows it for a pair by its two ids.
      const apart =
        table === "abstract_highlights"
          ? ` AND NOT EXISTS (SELECT 1 FROM abstract_highlights x WHERE x.paper_id = ? AND x.deleted_at IS NULL AND x.start < abstract_highlights."end" AND x."end" > abstract_highlights.start)`
          : "";
      await deps.writeBatch([...moves].map(([old, now]) => ({ sql: `UPDATE ${table} SET paper_id = ? WHERE paper_id = ?${apart}`, args: [now, old, ...(apart ? [now] : [])] })));
    } catch (err) {
      // Without one of the tables there is nothing to move. Any other failure is tried again at the next read.
      const why = err instanceof Error ? err.message : String(err);
      if (!/no such (table|column)/i.test(why)) console.error(`Rows of ${table} were not moved to their papers:`, why);
    }
  }

  /** The record of each cited work the database knows by its DOI or arXiv id. */
  async function recordsByIdentifier(ids) {
    const byValue = new Map();
    for (const id of ids) {
      const doi = doiOfCitedWork(id);
      if (!doi) continue;
      byValue.set(doi, id);
      const arxiv = /^10\.48550\/arxiv\.(.+?)(?:v\d+)?$/.exec(doi);
      if (arxiv) byValue.set(arxiv[1], id);
    }
    if (!byValue.size) return new Map();
    const rows = await deps.query(
      `SELECT i.value, COALESCE(w.legacy_paper_id, w.legacy_screening_id) AS now
         FROM work_identifiers i JOIN works w ON w.work_id = i.work_id
        WHERE i.scheme IN ('doi', 'arxiv') AND i.value IN (${[...byValue].map(() => "?").join(", ")})${await liveWorksOnly(deps.query)}`,
      [...byValue.keys()],
    );
    const found = rows.map((r) => [byValue.get(String(r.value)), r.now && String(r.now)]);
    return new Map(found.filter(([old, now]) => old && now && old !== now));
  }

  async function allRows() {
    await settle();
    return (await readRows()).map(rowOut);
  }

  async function readRows() {
    return deps.query(
      `SELECT id, paper_id, start, "end", quote, colour, comment, paper_title, created_at, updated_at, zotero_status, zotero_synced_at, zotero_position
         FROM abstract_highlights WHERE deleted_at IS NULL ORDER BY paper_id, start, created_at, id`
    );
  }

  return async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    const passcodeRequired = Boolean(process.env.SYNC_PASSCODE);
    try {
      if (req.method === "GET") {
        if (!deps.dbConfigured()) return res.status(200).json({ ok: true, configured: false, passcodeRequired, rows: [] });
        await ensureTable();
        return res.status(200).json({ ok: true, configured: true, passcodeRequired, rows: await allRows() });
      }
      if (req.method !== "POST") {
        res.setHeader("Allow", "GET, POST");
        return res.status(405).json({ ok: false, error: "Method not allowed" });
      }
      if (!passcodeOk(req, res, "change highlights")) return;
      if (!deps.dbConfigured()) {
        return res.status(503).json({ ok: false, configured: false, error: "TURSO_DATABASE_URL is not set on this deployment." });
      }
      let body;
      try {
        body = parseBody(req);
      } catch {
        return res.status(400).json({ ok: false, error: "The request body is not valid JSON." });
      }
      const changes = cleanChanges(body);
      if (!changes) {
        return res.status(400).json({
          ok: false,
          error: `Invalid request: send 1 to ${MAX_CHANGES} upserts and deletes; each upsert needs an id, a paper_id, a range (start < end), the quoted text, a palette colour and at most ${MAX_COMMENT} characters of comment.`,
        });
      }
      await ensureTable();
      if (changes.upsert.length) {
        const [{ n }] = await deps.query("SELECT COUNT(*) AS n FROM abstract_highlights WHERE deleted_at IS NULL");
        if (Number(n) + changes.upsert.length > MAX_ROWS) {
          return res.status(400).json({ ok: false, error: `At most ${MAX_ROWS} abstract highlights are kept.` });
        }
      }
      await deps.writeBatch(statementsFor(changes, new Date().toISOString()));
      return res.status(200).json({ ok: true, rows: await allRows() });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  };
}

export default createAbstractHighlightsHandler();
