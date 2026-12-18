// Vercel Serverless Function: /api/learn-notes
//
// The owner's notes from the Learn view (table `learn_notes`, one row per lesson step), and the
// reviewer's last feedback on each. `lit zotero push-notes` copies each lesson's notes to Zotero as one
// child note of the paper ("Critical reading notes"), beside the Reading list note.
//
//   GET                       -> { ok, configured, lessons: [{ lesson_id, written, updated_at }] }
//   GET ?lesson=<id>          -> { ok, configured, notes: [{ step_id, note, feedback, updated_at }] }
//   POST { lesson, zotero_item_key?, citation?, steps: [{ step_id, position, heading, note?, feedback? }] }
//                             -> upserts those steps; the answer is the lesson's notes as GET gives them.
//                                `note` and `feedback` are each left alone when not sent; feedback is
//                                any JSON value (null clears it).
//
// Reads are open; writes are gated by the optional SYNC_PASSCODE, like the reading list.

import {
  dbConfigured,
  parseBody,
  passcodeOk,
  query,
  writeBatch,
} from "../_db.js";

const LESSON_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const STEP_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
const ZOTERO_KEY = /^[A-Z0-9]{8}$/;
export const MAX_LEARN_NOTE = 8000;
const MAX_FEEDBACK = 30000;
const MAX_STEPS = 20;

const CREATE = `CREATE TABLE IF NOT EXISTS learn_notes (
  lesson_id       TEXT NOT NULL,
  step_id         TEXT NOT NULL,
  position        INTEGER NOT NULL DEFAULT 0,
  heading         TEXT NOT NULL DEFAULT '',
  note            TEXT NOT NULL DEFAULT '',
  feedback        TEXT,
  zotero_item_key TEXT,
  citation        TEXT,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (lesson_id, step_id)
)`;

function parseFeedback(raw) {
  if (typeof raw !== "string" || !raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * The handler, with its database calls passed in so that the tests can run it against a local libSQL
 * file. The deployed function uses the shared client in _db.js.
 */
export function createLearnNotesHandler(
  deps = { dbConfigured, query, writeBatch },
) {
  let ready = false;
  async function ensureTable() {
    if (ready) return;
    await deps.query(CREATE);
    ready = true;
  }

  async function lessonNotes(lesson) {
    const rows = await deps.query(
      "SELECT step_id, note, feedback, updated_at FROM learn_notes WHERE lesson_id = ? ORDER BY position, step_id",
      [lesson],
    );
    return rows.map((r) => ({
      step_id: r.step_id,
      note: r.note ?? "",
      feedback: parseFeedback(r.feedback),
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
        await ensureTable();
        const lesson =
          typeof req.query?.lesson === "string" ? req.query.lesson : "";
        if (lesson) {
          if (!LESSON_PATTERN.test(lesson))
            return res.status(400).json({ ok: false, error: "Bad lesson." });
          return res
            .status(200)
            .json({
              ok: true,
              configured: true,
              lesson,
              notes: await lessonNotes(lesson),
            });
        }
        const rows = await deps.query(
          "SELECT lesson_id, SUM(CASE WHEN TRIM(note) <> '' THEN 1 ELSE 0 END) AS written, MAX(updated_at) AS updated_at FROM learn_notes GROUP BY lesson_id",
        );
        return res
          .status(200)
          .json({
            ok: true,
            configured: true,
            lessons: rows.map((r) => ({
              lesson_id: r.lesson_id,
              written: Number(r.written) || 0,
              updated_at: r.updated_at,
            })),
          });
      }

      if (!passcodeOk(req, res, "save your notes")) return;
      let body;
      try {
        body = parseBody(req);
      } catch {
        return res.status(400).json({ ok: false, error: "Body must be JSON." });
      }
      const lesson = typeof body.lesson === "string" ? body.lesson : "";
      if (!LESSON_PATTERN.test(lesson))
        return res.status(400).json({ ok: false, error: "Bad lesson." });
      const itemKey =
        body.zotero_item_key == null || body.zotero_item_key === ""
          ? null
          : body.zotero_item_key;
      if (
        itemKey !== null &&
        (typeof itemKey !== "string" || !ZOTERO_KEY.test(itemKey))
      )
        return res
          .status(400)
          .json({ ok: false, error: "Bad zotero_item_key." });
      const citation =
        typeof body.citation === "string" ? body.citation.slice(0, 200) : null;
      const steps = Array.isArray(body.steps) ? body.steps : null;
      if (!steps || !steps.length || steps.length > MAX_STEPS)
        return res
          .status(400)
          .json({ ok: false, error: `Pass 1 to ${MAX_STEPS} steps.` });

      const now = new Date().toISOString();
      const statements = [];
      for (const s of steps) {
        if (
          !s ||
          typeof s !== "object" ||
          typeof s.step_id !== "string" ||
          !STEP_PATTERN.test(s.step_id)
        )
          return res.status(400).json({ ok: false, error: "Bad step_id." });
        const hasNote = s.note !== undefined;
        const hasFeedback = s.feedback !== undefined;
        if (
          hasNote &&
          (typeof s.note !== "string" || s.note.length > MAX_LEARN_NOTE)
        )
          return res
            .status(400)
            .json({
              ok: false,
              error: `A note is text of at most ${MAX_LEARN_NOTE} characters.`,
            });
        const feedback =
          hasFeedback && s.feedback !== null
            ? JSON.stringify(s.feedback)
            : null;
        if (feedback && feedback.length > MAX_FEEDBACK)
          return res
            .status(400)
            .json({ ok: false, error: "Feedback is too long to keep." });
        const position =
          Number.isInteger(s.position) && s.position >= 0 && s.position < 1000
            ? s.position
            : 0;
        const heading =
          typeof s.heading === "string" ? s.heading.slice(0, 120) : "";
        statements.push({
          sql: `INSERT INTO learn_notes (lesson_id, step_id, position, heading, note, feedback, zotero_item_key, citation, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(lesson_id, step_id) DO UPDATE SET
                  position = excluded.position,
                  heading = excluded.heading,
                  note = CASE WHEN ? THEN excluded.note ELSE learn_notes.note END,
                  feedback = CASE WHEN ? THEN excluded.feedback ELSE learn_notes.feedback END,
                  zotero_item_key = COALESCE(excluded.zotero_item_key, learn_notes.zotero_item_key),
                  citation = COALESCE(excluded.citation, learn_notes.citation),
                  updated_at = excluded.updated_at`,
          args: [
            lesson,
            s.step_id,
            position,
            heading,
            hasNote ? s.note : "",
            feedback,
            itemKey,
            citation,
            now,
            hasNote ? 1 : 0,
            hasFeedback ? 1 : 0,
          ],
        });
      }
      await ensureTable();
      await deps.writeBatch(statements);
      return res
        .status(200)
        .json({
          ok: true,
          configured: true,
          lesson,
          notes: await lessonNotes(lesson),
        });
    } catch (err) {
      return res
        .status(500)
        .json({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
    }
  };
}

export default createLearnNotesHandler();
