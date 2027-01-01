// Vercel Serverless Function: /api/paper-marks
//
// The owner's own highlights and comments on a paper's text (table `paper_marks`, one row per mark),
// made in the paper reader and in focus mode. A mark is a quotation from one page of the paper, a
// colour, and an optional comment; the reader finds the quotation in the page's text to show it.
//
//   GET ?work=<work id>  -> { ok, configured, marks: [{ id, page, quote, color, comment, updated_at }] }
//   POST { work, save?: [{ id, page, quote, color, comment? }], remove?: [id] }
//                        -> upserts and deletes those marks; the answer is the work's marks as GET gives them.
//
// Marks made on a paper opened from a reference, before it was in the library, move to the paper's own id once the
// database has it. Reads are open; writes are gated by the optional SYNC_PASSCODE, like the reading list.

import {
  dbConfigured,
  parseBody,
  passcodeOk,
  query,
  writeBatch,
} from "../_db.js";
import { currentId, settleTable } from "../_settle.js";

const MARK_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const COLOR = /^[a-z]{3,12}$/;
export const MAX_QUOTE = 4000;
export const MAX_COMMENT = 4000;
const MAX_WORK_ID = 200;
const MAX_MARKS = 200;

const CREATE = `CREATE TABLE IF NOT EXISTS paper_marks (
  work_id    TEXT NOT NULL,
  id         TEXT NOT NULL,
  page       INTEGER NOT NULL,
  quote      TEXT NOT NULL,
  color      TEXT NOT NULL DEFAULT 'yellow',
  comment    TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (work_id, id)
)`;

const badWork = (work) => !work || work.length > MAX_WORK_ID;

/**
 * The handler, with its database calls passed in so that the tests can run it against a local libSQL
 * file. The deployed function uses the shared client in _db.js.
 */
export function createPaperMarksHandler(
  deps = { dbConfigured, query, writeBatch },
) {
  let ready = false;
  async function ensureTable() {
    if (ready) return;
    await deps.query(CREATE);
    ready = true;
  }

  /**
   * Moves marks to the papers their works have become, and gives the id this work's are under now: a browser
   * may still have it open under the old one. A reading list entry may keep the id of its screening record, and
   * its marks are looked for under that.
   */
  async function settled(work) {
    await settleTable(deps, "paper_marks", {
      column: "work_id",
      where: " AND work_id NOT IN (SELECT item_id FROM reading_list)",
    });
    const at = await currentId(deps, work);
    if (at === work) return work;
    const listed = await deps
      .query("SELECT 1 AS yes FROM reading_list WHERE item_id = ?", [work])
      .catch(() => [{ yes: 1 }]);
    return listed.length ? work : at;
  }

  async function marksOf(work) {
    const rows = await deps.query(
      "SELECT id, page, quote, color, comment, updated_at FROM paper_marks WHERE work_id = ? ORDER BY page, created_at, id",
      [work],
    );
    return rows.map((r) => ({
      id: r.id,
      page: Number(r.page) || 1,
      quote: r.quote ?? "",
      color: r.color ?? "yellow",
      comment: r.comment ?? "",
      updated_at: r.updated_at,
    }));
  }

  return async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    if (req.method !== "GET" && req.method !== "POST") {
      res.setHeader("Allow", "GET, POST");
      return res.status(405).json({ ok: false, error: "Method not allowed" });
    }
    if (!deps.dbConfigured())
      return res.status(200).json({ ok: true, configured: false });

    try {
      if (req.method === "GET") {
        const work = typeof req.query?.work === "string" ? req.query.work : "";
        if (badWork(work))
          return res
            .status(400)
            .json({ ok: false, error: "Pass the work's id." });
        await ensureTable();
        return res
          .status(200)
          .json({
            ok: true,
            configured: true,
            work,
            marks: await marksOf(await settled(work)),
          });
      }

      if (!passcodeOk(req, res, "save your highlights")) return;
      let body;
      try {
        body = parseBody(req);
      } catch {
        return res.status(400).json({ ok: false, error: "Body must be JSON." });
      }
      const work = typeof body.work === "string" ? body.work : "";
      if (badWork(work))
        return res
          .status(400)
          .json({ ok: false, error: "Pass the work's id." });
      const save = Array.isArray(body.save) ? body.save : [];
      const remove = Array.isArray(body.remove) ? body.remove : [];
      if (!save.length && !remove.length)
        return res
          .status(400)
          .json({ ok: false, error: "Nothing to save or remove." });
      if (save.length + remove.length > MAX_MARKS)
        return res
          .status(400)
          .json({ ok: false, error: `At most ${MAX_MARKS} marks at a time.` });

      await ensureTable();
      const at = await settled(work);
      const now = new Date().toISOString();
      const statements = [];
      for (const m of save) {
        const page = Number(m?.page);
        if (
          typeof m?.id !== "string" ||
          !MARK_ID.test(m.id) ||
          !Number.isInteger(page) ||
          page < 1 ||
          page > 5000 ||
          typeof m.quote !== "string" ||
          !m.quote.trim() ||
          m.quote.length > MAX_QUOTE ||
          typeof m.color !== "string" ||
          !COLOR.test(m.color) ||
          (m.comment != null &&
            (typeof m.comment !== "string" || m.comment.length > MAX_COMMENT))
        )
          return res.status(400).json({ ok: false, error: "Bad mark." });
        statements.push({
          sql: `INSERT INTO paper_marks (work_id, id, page, quote, color, comment, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(work_id, id) DO UPDATE SET page = excluded.page, quote = excluded.quote, color = excluded.color, comment = excluded.comment, updated_at = excluded.updated_at`,
          args: [at, m.id, page, m.quote, m.color, m.comment ?? "", now, now],
        });
      }
      for (const id of remove) {
        if (typeof id !== "string" || !MARK_ID.test(id))
          return res.status(400).json({ ok: false, error: "Bad mark id." });
        statements.push({
          sql: "DELETE FROM paper_marks WHERE work_id = ? AND id = ?",
          args: [at, id],
        });
      }
      await deps.writeBatch(statements);
      return res
        .status(200)
        .json({ ok: true, configured: true, work, marks: await marksOf(at) });
    } catch (err) {
      return res
        .status(500)
        .json({
          ok: false,
          error:
            err instanceof Error
              ? err.message
              : "Could not reach the database.",
        });
    }
  };
}

export default createPaperMarksHandler();
