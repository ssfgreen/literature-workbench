// Vercel Serverless Function: /api/projects
//
// Owner state for the works of a reading project (table `project_entry_state`): free text notes,
// a reading status and a priority override, one row per entry touched. The project's
// definition (themes, entries, the list's notes) is the committed seed in public/projects/; the server
// does not know it and does not check that an entry exists.
//
//   GET ?index=1
//       -> { ok, configured, projects: [{ id, title, file, reading_list_tag, works, notes_from?, archived? }] }, archived last
//   GET ?seed=example-project
//       -> ProjectSeed JSON (or 404 / 503)
//   GET ?project=example-project
//       -> { ok, configured, passcodeRequired, rows: [{ entry_id, status?, priority?, notes?, notes_rev, updated_at, notes_updated_at? }] }
//   POST { project, update: [{ entry_id, status?, priority?, notes?, base_rev? }, ...] }
//       -> { ok, rows, conflicts: [entry_id, ...] } with every row of the project
//
// Status and priority are last write wins; null clears them. Notes are compare and set: an update
// with `notes` carries `base_rev`, the notes_rev the text was typed against, and the write only
// happens while the row is still at that revision. An entry whose notes were refused is listed in
// `conflicts`; its status and priority in the same update still apply. `notes: ""` stores NULL.
// A row is never deleted. Reads are open; writes are gated by the optional SYNC_PASSCODE.

import { ID_PATTERN, dbConfigured, parseBody, passcodeOk, query, writeBatch } from "../_db.js";

export const PROJECT_PATTERN = /^[a-z0-9-]{1,40}$/;
export const PROJECT_SEED_PREFIX = "project_seed:";
export const STATUSES = new Set(["to_read", "reading", "done"]);
export const PRIORITIES = new Set(["key", "full", "skim", "cite", "aside"]);
export const MAX_NOTES = 20000;
export const MAX_ROWS = 500;
export const MAX_UPDATES = 100;

export const CREATE_TABLE = `CREATE TABLE IF NOT EXISTS project_entry_state (
  project_id TEXT NOT NULL,
  entry_id   TEXT NOT NULL,
  status     TEXT,
  priority   TEXT,
  notes      TEXT,
  notes_rev  INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  notes_updated_at TEXT,
  PRIMARY KEY (project_id, entry_id)
)`;

/**
 * Check and normalise the `update` list. Returns null when anything in it is invalid. Several
 * updates for one entry are merged in order (a later field wins), so each entry is written once.
 */
export function cleanUpdates(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_UPDATES) return null;
  const byId = new Map();
  for (const u of raw) {
    if (!u || typeof u !== "object" || typeof u.entry_id !== "string" || !ID_PATTERN.test(u.entry_id)) return null;
    const out = { entry_id: u.entry_id };
    if (u.status !== undefined) {
      if (u.status !== null && !STATUSES.has(u.status)) return null;
      out.status = u.status;
    }
    if (u.priority !== undefined) {
      if (u.priority !== null && !PRIORITIES.has(u.priority)) return null;
      out.priority = u.priority;
    }
    if (u.notes !== undefined) {
      if (u.notes !== null && typeof u.notes !== "string") return null;
      const notes = u.notes ?? "";
      if (notes.length > MAX_NOTES) return null;
      if (!Number.isInteger(u.base_rev) || u.base_rev < 0) return null;
      // The text is stored exactly as sent, so the editor and the database never disagree about it.
      out.notes = notes === "" ? null : notes;
      out.base_rev = u.base_rev;
    } else if (u.base_rev !== undefined) {
      return null;
    }
    if (Object.keys(out).length === 1) return null;
    const prev = byId.get(out.entry_id);
    byId.set(out.entry_id, prev ? { ...prev, ...out } : out);
  }
  return [...byId.values()];
}

/**
 * Parameterised statements for one request. Each statement carries `entry_id` and, for a notes
 * write, `notes: true`, so the caller can read the conflicts from the rows each one affected
 * (the extra keys are dropped before the batch is sent).
 */
export function statementsFor(project, updates, now) {
  const statements = [];
  for (const u of updates) {
    const fields = [];
    if ("status" in u) fields.push(["status", u.status]);
    if ("priority" in u) fields.push(["priority", u.priority]);
    if (fields.length > 0) {
      statements.push({
        entry_id: u.entry_id,
        sql: `INSERT INTO project_entry_state (project_id, entry_id, ${fields.map(([k]) => k).join(", ")}, updated_at)
              VALUES (?, ?, ${fields.map(() => "?").join(", ")}, ?)
              ON CONFLICT(project_id, entry_id) DO UPDATE SET
                ${fields.map(([k]) => `${k} = excluded.${k}`).join(", ")}, updated_at = excluded.updated_at`,
        args: [project, u.entry_id, ...fields.map(([, v]) => v), now],
      });
    }
    if ("notes" in u) {
      if (u.base_rev === 0) {
        // A row that has never had notes: create it, or fill it when it exists only for a status or a
        // priority (still at revision 0). The WHERE makes the upsert do nothing once notes were written.
        statements.push({
          entry_id: u.entry_id,
          notes: true,
          sql: `INSERT INTO project_entry_state (project_id, entry_id, notes, notes_rev, updated_at, notes_updated_at)
                VALUES (?, ?, ?, 1, ?, ?)
                ON CONFLICT(project_id, entry_id) DO UPDATE SET
                  notes = excluded.notes, notes_rev = project_entry_state.notes_rev + 1, updated_at = excluded.updated_at, notes_updated_at = excluded.notes_updated_at
                WHERE project_entry_state.notes_rev = 0`,
          args: [project, u.entry_id, u.notes, now, now],
        });
      } else {
        statements.push({
          entry_id: u.entry_id,
          notes: true,
          sql: `UPDATE project_entry_state SET notes = ?, notes_rev = notes_rev + 1, updated_at = ?, notes_updated_at = ?
                WHERE project_id = ? AND entry_id = ? AND notes_rev = ?`,
          args: [u.notes, now, now, project, u.entry_id, u.base_rev],
        });
      }
    }
  }
  return statements;
}

function rowOut(r) {
  return {
    entry_id: String(r.entry_id),
    ...(r.status ? { status: String(r.status) } : {}),
    ...(r.priority ? { priority: String(r.priority) } : {}),
    ...(r.notes ? { notes: String(r.notes) } : {}),
    notes_rev: Number(r.notes_rev) || 0,
    updated_at: String(r.updated_at),
    ...(r.notes && r.notes_updated_at ? { notes_updated_at: String(r.notes_updated_at) } : {}),
  };
}

function parseJsonObject(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return typeof raw === "object" && !Array.isArray(raw) ? raw : null;
}

/**
 * The handler, with its database calls passed in so tests and scripts can run it against a local
 * libSQL file. The deployed function uses the shared client in _db.js.
 */
export function createProjectsHandler(deps = { dbConfigured, query, writeBatch }) {
  let tableReady = false;

  async function ensureTable() {
    if (tableReady) return;
    await deps.query(CREATE_TABLE);
    const cols = await deps.query("PRAGMA table_info(project_entry_state)");
    if (!cols.some((c) => String(c.name) === "notes_updated_at")) {
      try {
        await deps.query("ALTER TABLE project_entry_state ADD COLUMN notes_updated_at TEXT");
      } catch (err) {
        if (!/duplicate column name/i.test(err instanceof Error ? err.message : String(err))) throw err;
      }
    }
    tableReady = true;
  }

  async function allRows(project) {
    const rows = await deps.query(
      "SELECT entry_id, status, priority, notes, notes_rev, updated_at, notes_updated_at FROM project_entry_state WHERE project_id = ? ORDER BY entry_id",
      [project]
    );
    return rows.map(rowOut);
  }

  return async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    const passcodeRequired = Boolean(process.env.SYNC_PASSCODE);

    try {
      if (req.method === "GET") {
        if (req.query?.index === "1" || req.query?.index === "true") {
          if (!deps.dbConfigured()) {
            return res.status(200).json({ ok: true, configured: false, projects: [] });
          }
          let rows = [];
          try {
            rows = await deps.query(
              "SELECT key, data FROM documents WHERE key LIKE 'project_seed:%' ORDER BY key",
              []
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (/no such table/i.test(msg)) {
              return res.status(200).json({ ok: true, configured: true, projects: [] });
            }
            throw err;
          }
          const projects = [];
          for (const row of rows) {
            const parsed = parseJsonObject(row.data);
            if (!parsed) continue;
            const keyId =
              typeof row.key === "string" && row.key.startsWith(PROJECT_SEED_PREFIX)
                ? row.key.slice(PROJECT_SEED_PREFIX.length)
                : "";
            const id = typeof parsed.id === "string" && PROJECT_PATTERN.test(parsed.id) ? parsed.id : keyId;
            if (!PROJECT_PATTERN.test(id)) continue;
            const title = typeof parsed.title === "string" && parsed.title.trim() ? parsed.title : id;
            const reading_list_tag =
              typeof parsed.reading_list_tag === "string" && parsed.reading_list_tag ? parsed.reading_list_tag : id;
            const works = Array.isArray(parsed.entries) ? parsed.entries.length : 0;
            projects.push({
              id,
              title,
              file: `${id}.json`,
              reading_list_tag,
              works,
              ...(typeof parsed.notes_from === "string" && PROJECT_PATTERN.test(parsed.notes_from) ? { notes_from: parsed.notes_from } : {}),
              ...(parsed.archived === true ? { archived: true } : {}),
            });
          }
          projects.sort((a, b) => Number(a.archived ?? false) - Number(b.archived ?? false));
          return res.status(200).json({ ok: true, configured: true, projects });
        }

        if (typeof req.query?.seed === "string") {
          const seedId = req.query.seed;
          if (!PROJECT_PATTERN.test(seedId)) {
            return res.status(400).json({ ok: false, error: `seed must match ${PROJECT_PATTERN}.` });
          }
          if (!deps.dbConfigured()) {
            return res.status(503).json({ ok: false, configured: false, error: "TURSO_DATABASE_URL is not set on this deployment." });
          }
          let rows = [];
          try {
            rows = await deps.query("SELECT data FROM documents WHERE key = ?", [`${PROJECT_SEED_PREFIX}${seedId}`]);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (/no such table/i.test(msg)) {
              return res.status(404).json({ ok: false, error: "Project seed not found" });
            }
            throw err;
          }
          if (!rows.length) {
            return res.status(404).json({ ok: false, error: "Project seed not found" });
          }
          const parsed = parseJsonObject(rows[0]?.data);
          if (!parsed) {
            return res.status(500).json({ ok: false, error: "Stored project seed is not valid JSON." });
          }
          return res.status(200).json(parsed);
        }

        const project = req.query?.project;
        if (typeof project !== "string" || !PROJECT_PATTERN.test(project)) {
          return res.status(400).json({ ok: false, error: `project must match ${PROJECT_PATTERN}.` });
        }
        if (!deps.dbConfigured()) return res.status(200).json({ ok: true, configured: false, passcodeRequired, rows: [] });
        await ensureTable();
        return res.status(200).json({ ok: true, configured: true, passcodeRequired, rows: await allRows(project) });
      }

      if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method not allowed" });

      let body;
      try {
        body = parseBody(req);
      } catch {
        return res.status(400).json({ ok: false, error: "The request body is not valid JSON." });
      }
      if (!passcodeOk(req, res, "change project notes")) return;
      if (!deps.dbConfigured()) {
        return res.status(503).json({ ok: false, configured: false, error: "TURSO_DATABASE_URL is not set on this deployment." });
      }

      const project = body.project;
      if (typeof project !== "string" || !PROJECT_PATTERN.test(project)) {
        return res.status(400).json({ ok: false, error: `project must match ${PROJECT_PATTERN}.` });
      }
      const updates = cleanUpdates(body.update);
      if (!updates) {
        return res.status(400).json({
          ok: false,
          error: `Invalid request: send 1 to ${MAX_UPDATES} updates; entry ids must match ${ID_PATTERN}; status must be to_read, reading, done or null; priority must be key, full, skim, cite, aside or null; notes must be text of at most ${MAX_NOTES} characters sent with base_rev, a whole number from 0.`,
        });
      }

      await ensureTable();
      const existing = new Set(
        (await deps.query("SELECT entry_id FROM project_entry_state WHERE project_id = ?", [project])).map((r) => String(r.entry_id))
      );
      const added = updates.filter((u) => !existing.has(u.entry_id)).length;
      if (existing.size + added > MAX_ROWS) {
        return res.status(400).json({ ok: false, error: `A project holds at most ${MAX_ROWS} rows of notes and statuses.` });
      }

      const statements = statementsFor(project, updates, new Date().toISOString());
      const results = await deps.writeBatch(statements.map(({ sql, args }) => ({ sql, args })));
      const conflicts = [];
      statements.forEach((s, i) => {
        if (s.notes && Number(results?.[i]?.rowsAffected ?? 0) === 0) conflicts.push(s.entry_id);
      });
      return res.status(200).json({ ok: true, rows: await allRows(project), conflicts });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  };
}

export default createProjectsHandler();
