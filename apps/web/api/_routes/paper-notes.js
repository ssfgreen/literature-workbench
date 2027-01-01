// Vercel Serverless Function: /api/paper-notes
//
// The owner's own note on a work, written where another paper cites it (table `paper_notes`, one row per
// work), for a work in the library or not. A paper on the reading list has its note there instead.
//
//   GET ?id=<id>[&was=<cited id>,...]  -> { ok, configured, note, updated_at }
//   GET ?all=1                         -> { ok, configured, notes: [{ id, note, title, printed, doi, updated_at }] } the last changed first
//   POST { id, was?, note, base, paper_title?, printed? }
//                                      -> { ok, note, updated_at }
//                                       | 409 { ok: false, conflict: true, note } it was changed elsewhere since `base`
//
// `id` is what the viewer keeps things on the work under: its library or screening id, or the id of a work
// known only from a reference list (packages/core/src/citedWork.ts). `was` are ids of that last kind the same
// work may have a note under: a note is read from all of them, and a save leaves one, under `id`. They are kept
// with it (`also_ids`), so that it is found when the indexes answer differently another day. `base` is
// the note the change was made to, and `printed`
// the reference as a paper prints it, by which the work can be looked up again. An empty note deletes it. A note moves to the paper's own id once the
// database has the paper. Reads are open; writes are gated by the optional SYNC_PASSCODE.

import { doiOfCitedWork, isCitedWorkId } from "@lit-workbench/core/dist/citedWork.js";
import { ID_PATTERN, dbConfigured, parseBody, passcodeOk, query, writeBatch } from "../_db.js";
import { currentId, settleTable } from "../_settle.js";

export const MAX_NOTE = 20000;
const MAX_TITLE = 500;
const MAX_PRINTED = 1500;
const MAX_LISTED = 1000;
const MAX_WAS = 4;
/** Of the other ids, the latest are kept. */
const MAX_ALSO = 20;

const CREATE = `CREATE TABLE IF NOT EXISTS paper_notes (
  paper_id    TEXT PRIMARY KEY,
  note        TEXT NOT NULL,
  paper_title TEXT,
  also_ids    TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
)`;

const validId = (id) => typeof id === "string" && ID_PATTERN.test(id);
const cleanWas = (was) => (Array.isArray(was) ? [...new Set(was)].filter((id) => validId(id) && isCitedWorkId(id)).slice(0, MAX_WAS) : []);

/** The handler, with its database calls passed in so that the tests can run it against a local libSQL file. */
export function createPaperNotesHandler(deps = { dbConfigured, query, writeBatch }) {
  let ready = false;
  async function ensureTable() {
    if (ready) return;
    await deps.query(CREATE);
    const cols = await deps.query("PRAGMA table_info(paper_notes)");
    if (!cols.some((c) => String(c.name) === "printed")) {
      try {
        await deps.query("ALTER TABLE paper_notes ADD COLUMN printed TEXT");
      } catch (err) {
        // Another request may have added it a moment ago.
        if (!/duplicate column name/i.test(err instanceof Error ? err.message : String(err))) throw err;
      }
    }
    ready = true;
  }

  /** The note on one work, whichever of its ids it is under. Two that were written apart are read as one. */
  async function noteOf(id, was) {
    await settleTable(deps, "paper_notes", { keepBoth: true });
    const now = await currentId(deps, id);
    const ids = [...new Set([now, id, ...was])];
    const match = {
      sql: `(paper_id IN (${ids.map(() => "?").join(", ")})${ids.map(() => " OR instr(also_ids, ?) > 0").join("")})`,
      args: [...ids, ...ids.map((x) => `|${x}|`)],
    };
    const rows = await deps.query(
      `SELECT paper_id, note, paper_title, printed, also_ids, created_at, updated_at FROM paper_notes
        WHERE ${match.sql} ORDER BY created_at, paper_id`,
      match.args,
    );
    // A work that was not found this time, and has its note under a record's own id, keeps it there.
    const at = isCitedWorkId(now) ? (rows.map((r) => String(r.paper_id)).find((x) => !isCitedWorkId(x)) ?? now) : now;
    return {
      at,
      match,
      rows,
      under: rows.map((r) => String(r.paper_id)),
      note: [...new Set(rows.map((r) => String(r.note)))].join("\n\n"),
      also: [...new Set([...rows.flatMap((r) => [...String(r.also_ids).split("|"), String(r.paper_id)]), ...ids])].filter((x) => x !== at && isCitedWorkId(x)).slice(-MAX_ALSO),
      title: rows.map((r) => r.paper_title).find(Boolean) ?? null,
      printed: rows.map((r) => r.printed).find(Boolean) ?? null,
      created_at: rows[0]?.created_at ?? null,
      updated_at: rows.map((r) => String(r.updated_at)).sort().at(-1) ?? null,
    };
  }

  /**
   * Fails the batch it begins (a note cannot be NULL) when the rows of a work are not those that were read: another
   * save came in between.
   */
  const unchanged = (had) => ({
    sql: `INSERT INTO paper_notes (paper_id, note, created_at, updated_at) SELECT '', NULL, '', ''
           WHERE (SELECT COUNT(*) FROM paper_notes WHERE ${had.match.sql}) <> ?${had.rows.map(() => " OR NOT EXISTS (SELECT 1 FROM paper_notes WHERE paper_id = ? AND note = ?)").join("")}`,
    args: [...had.match.args, had.rows.length, ...had.rows.flatMap((r) => [r.paper_id, r.note])],
  });

  return async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "GET" && req.method !== "POST") {
      res.setHeader("Allow", "GET, POST");
      return res.status(405).json({ ok: false, error: "Method not allowed" });
    }
    try {
      if (req.method === "GET") {
        if (!deps.dbConfigured()) return res.status(200).json({ ok: true, configured: false });
        const { id, was, all } = req.query ?? {};
        if (all) {
          await ensureTable();
          await settleTable(deps, "paper_notes", { keepBoth: true });
          const rows = await deps.query(`SELECT paper_id, note, paper_title, printed, updated_at FROM paper_notes ORDER BY updated_at DESC, paper_id LIMIT ${MAX_LISTED}`);
          const notes = rows.map((r) => ({ id: String(r.paper_id), note: String(r.note), title: r.paper_title ?? null, printed: r.printed ?? null, doi: doiOfCitedWork(String(r.paper_id)), updated_at: String(r.updated_at) }));
          return res.status(200).json({ ok: true, configured: true, notes });
        }
        if (!validId(id)) return res.status(400).json({ ok: false, error: "Pass the work's id." });
        await ensureTable();
        const { note, updated_at } = await noteOf(id, cleanWas(typeof was === "string" ? was.split(",") : []));
        return res.status(200).json({ ok: true, configured: true, note, updated_at });
      }

      if (!passcodeOk(req, res, "save your note")) return;
      if (!deps.dbConfigured()) return res.status(503).json({ ok: false, configured: false, error: "TURSO_DATABASE_URL is not set on this deployment." });
      let body;
      try {
        body = parseBody(req);
      } catch {
        return res.status(400).json({ ok: false, error: "The request body is not valid JSON." });
      }
      const { id, note, base } = body;
      if (!validId(id) || typeof note !== "string" || typeof base !== "string") return res.status(400).json({ ok: false, error: "Pass id, note and base, the note as it was before the change." });
      if (note.length > MAX_NOTE) return res.status(400).json({ ok: false, error: `A note holds at most ${MAX_NOTE} characters.` });
      await ensureTable();
      const now = new Date().toISOString();
      const text = note.trim() ? note : "";
      const was = cleanWas(body.was);
      for (let last = false; ; last = true) {
        const had = await noteOf(id, was);
        if (had.note !== base && had.note !== text) return res.status(409).json({ ok: false, conflict: true, error: "This note was changed somewhere else.", note: had.note });
        const title = typeof body.paper_title === "string" && body.paper_title.trim() ? body.paper_title.trim().slice(0, MAX_TITLE) : had.title;
        const printed = typeof body.printed === "string" && body.printed.trim() ? body.printed.trim().slice(0, MAX_PRINTED) : had.printed;
        const statements = had.under.filter((x) => !text || x !== had.at).map((x) => ({ sql: "DELETE FROM paper_notes WHERE paper_id = ?", args: [x] }));
        if (text) {
          statements.push({
            sql: `INSERT INTO paper_notes (paper_id, note, paper_title, printed, also_ids, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
                  ON CONFLICT(paper_id) DO UPDATE SET note = excluded.note, paper_title = excluded.paper_title, printed = excluded.printed, also_ids = excluded.also_ids, updated_at = excluded.updated_at`,
            args: [had.at, text, title, printed, had.also.length ? `|${had.also.join("|")}|` : "", had.created_at ?? now, now],
          });
        }
        if (!statements.length) break;
        try {
          await deps.writeBatch([unchanged(had), ...statements]);
          break;
        } catch (err) {
          // Another save, or a move to the paper's id, came in between: looked at again, once.
          if (!/NOT NULL constraint/i.test(err instanceof Error ? err.message : String(err))) throw err;
          if (last) return res.status(503).json({ ok: false, error: "The note was being changed somewhere else at that moment." });
        }
      }
      return res.status(200).json({ ok: true, note: text, updated_at: text ? now : null });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  };
}

export default createPaperNotesHandler();
