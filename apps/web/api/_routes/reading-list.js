// Vercel Serverless Function: /api/reading-list
//
// The owner's reading list, kept in the database (table `reading_list`, one row per catalogue paper).
//
//   GET                                   -> every row, in manual order (with `projects: string[]` and,
//                                            when set, `depth`)
//   POST { add: [item_id | { item_id, projects?, status?, note?, depth? }, ...] }
//                                         -> appends new items at the end (position = current max + 1);
//                                            if an item is already on the list and `projects` are given,
//                                            merges the new project tags into its existing tags
//   POST { remove: [item_id, ...] }       -> deletes those rows
//   POST { update: [{ item_id, status?, note?, position?, projects?, depth? }, ...] }
//                                         -> sets status ("to_read" | "reading" | "done"), the note
//                                            (null or "" clears it), manual position, project tags and/or
//                                            depth ("full_read" | "structured_skim" | "abstract", null clears it)
//
// `depth` is how deeply the owner means to read the entry: the plan. It is not the paper's read_depth,
// which records what was read and follows Zotero.
//
// One request may combine the three; they run in that order (remove, add, update) as one transaction,
// and the answer is always the whole list. Positions are fractional: to move a row the viewer sends a
// single position between its new neighbours, so a move writes one row.
// Reads are open; writes are gated by the optional SYNC_PASSCODE, like screening decisions.

import { ID_PATTERN, dbConfigured, parseBody, passcodeOk, query, writeBatch } from "../_db.js";
import { resolveWorkIds } from "../_works.js";

const STATUSES = new Set(["to_read", "reading", "done"]);
export const DEPTHS = new Set(["full_read", "structured_skim", "abstract"]);
const TAG_PATTERN = /^[\w .:/+-]{1,40}$/;
const MAX_ITEMS = 500;
const MAX_NOTE = 2000;
const MAX_PROJECTS = 20;

// Columns added to reading_list after the table was first made (the CLI's migrations add the same).
const ADDED_COLUMNS = [
  ["projects", "TEXT NOT NULL DEFAULT '[]'"],
  ["depth", "TEXT CHECK (depth IS NULL OR depth IN ('full_read','structured_skim','abstract'))"],
  ["work_id", "TEXT"],
];
const columnsReady = new WeakSet();

async function ensureColumns(queryFn) {
  if (columnsReady.has(queryFn)) return;
  const cols = await queryFn("PRAGMA table_info(reading_list)");
  const have = new Set(cols.map((c) => String(c.name)));
  for (const [name, def] of ADDED_COLUMNS) {
    if (have.has(name)) continue;
    try {
      await queryFn(`ALTER TABLE reading_list ADD COLUMN ${name} ${def}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/duplicate column name/i.test(msg)) throw err;
    }
  }
  columnsReady.add(queryFn);
}

/** undefined when absent, null to clear, a depth, or false when invalid. */
function cleanDepth(raw) {
  if (raw === undefined) return undefined;
  if (raw === null || raw === "") return null;
  return typeof raw === "string" && DEPTHS.has(raw) ? raw : false;
}

export function cleanProjects(raw) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > MAX_PROJECTS) return null;
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== "string") return null;
    const tag = item.trim().replace(/\s+/g, " ");
    if (!tag) continue;
    if (!TAG_PATTERN.test(tag)) return null;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
}

function parseProjects(raw) {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return cleanProjects(parsed) ?? [];
  } catch {
    return [];
  }
}

function mergeProjects(existing, added) {
  return cleanProjects([...(existing ?? []), ...(added ?? [])]) ?? [];
}

async function allItems(queryFn) {
  await ensureColumns(queryFn);
  const rows = await queryFn(
    "SELECT item_id, work_id, added_at, position, status, note, projects, depth FROM reading_list ORDER BY position, added_at, item_id"
  );
  return rows.map((r) => ({
    item_id: r.item_id,
    ...(r.work_id ? { work_id: String(r.work_id) } : {}),
    added_at: r.added_at,
    position: Number(r.position),
    status: r.status,
    ...(r.note ? { note: r.note } : {}),
    ...(DEPTHS.has(r.depth) ? { depth: r.depth } : {}),
    projects: parseProjects(r.projects),
  }));
}

function cleanIds(raw) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_ITEMS) return null;
  const ids = [];
  for (const id of raw) {
    if (typeof id !== "string" || !ID_PATTERN.test(id)) return null;
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

function cleanAddEntries(raw) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_ITEMS) return null;
  const byId = new Map();
  for (const item of raw) {
    if (typeof item === "string") {
      if (!ID_PATTERN.test(item)) return null;
      if (!byId.has(item)) byId.set(item, { item_id: item, projects: [] });
      continue;
    }
    if (!item || typeof item !== "object" || typeof item.item_id !== "string" || !ID_PATTERN.test(item.item_id)) {
      return null;
    }
    let work_id;
    if (item.work_id !== undefined && item.work_id !== null && item.work_id !== "") {
      if (typeof item.work_id !== "string" || !ID_PATTERN.test(item.work_id)) return null;
      work_id = item.work_id;
    }
    const projects = item.projects === undefined ? [] : cleanProjects(item.projects);
    if (projects === null) return null;
    let status;
    if (item.status !== undefined) {
      if (!STATUSES.has(item.status)) return null;
      status = item.status;
    }
    let note;
    if (item.note !== undefined) {
      if (item.note !== null && typeof item.note !== "string") return null;
      note = (item.note ?? "").trim().slice(0, MAX_NOTE) || null;
    }
    const depth = cleanDepth(item.depth);
    if (depth === false) return null;
    const prev = byId.get(item.item_id);
    if (prev) {
      prev.projects = mergeProjects(prev.projects, projects);
      if (work_id !== undefined) prev.work_id = work_id;
      if (status !== undefined) prev.status = status;
      if (note !== undefined) prev.note = note;
      if (depth !== undefined) prev.depth = depth;
    } else {
      byId.set(item.item_id, {
        item_id: item.item_id,
        ...(work_id !== undefined ? { work_id } : {}),
        projects,
        ...(status !== undefined ? { status } : {}),
        ...(note !== undefined ? { note } : {}),
        ...(depth !== undefined ? { depth } : {}),
      });
    }
  }
  return [...byId.values()];
}

function cleanUpdates(raw) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_ITEMS) return null;
  const updates = [];
  for (const u of raw) {
    if (!u || typeof u !== "object") return null;
    const hasItemId = typeof u.item_id === "string" && ID_PATTERN.test(u.item_id);
    const hasWorkId = typeof u.work_id === "string" && ID_PATTERN.test(u.work_id);
    if (!hasItemId && !hasWorkId) return null;
    if (u.item_id !== undefined && !hasItemId) return null;
    if (u.work_id !== undefined && !hasWorkId) return null;
    const out = {};
    if (hasItemId) out.item_id = u.item_id;
    if (hasWorkId) out.work_id = u.work_id;
    let fieldCount = 0;
    if (u.status !== undefined) {
      if (!STATUSES.has(u.status)) return null;
      out.status = u.status;
      fieldCount++;
    }
    if (u.note !== undefined) {
      if (u.note !== null && typeof u.note !== "string") return null;
      out.note = (u.note ?? "").trim().slice(0, MAX_NOTE) || null;
      fieldCount++;
    }
    if (u.position !== undefined) {
      if (typeof u.position !== "number" || !Number.isFinite(u.position) || Math.abs(u.position) > 1e12) return null;
      out.position = u.position;
      fieldCount++;
    }
    if (u.projects !== undefined) {
      const projects = cleanProjects(u.projects);
      if (projects === null) return null;
      out.projects = projects;
      fieldCount++;
    }
    if (u.depth !== undefined) {
      const depth = cleanDepth(u.depth);
      if (depth === false) return null;
      out.depth = depth;
      fieldCount++;
    }
    if (fieldCount === 0) return null;
    updates.push(out);
  }
  return updates;
}

/** Parameterised statements for one request: remove, then add, then update. */
export function statementsFor({ remove, add, update }, now, existingProjectsById = new Map(), resolvedWorkIds = new Map()) {
  const statements = [];
  for (const id of remove) {
    const resolved = resolvedWorkIds.get(id);
    if (resolved && resolved !== id) {
      statements.push({ sql: "DELETE FROM reading_list WHERE item_id = ? OR work_id = ? OR work_id = ?", args: [id, id, resolved] });
    } else {
      statements.push({ sql: "DELETE FROM reading_list WHERE item_id = ? OR work_id = ?", args: [id, id] });
    }
  }
  for (const rawEntry of add) {
    const entry = typeof rawEntry === "string" ? { item_id: rawEntry, projects: [] } : rawEntry;
    const id = entry.item_id;
    const workId = entry.work_id ?? resolvedWorkIds.get(id) ?? null;
    const projects = entry.projects ?? [];
    const status = entry.status ?? "to_read";
    const note = entry.note ?? null;
    const depth = entry.depth ?? null;
    const existingProjects = existingProjectsById.get(id);
    if (existingProjects !== undefined && projects.length > 0) {
      const merged = mergeProjects(existingProjects, projects);
      statements.push({
        sql: `INSERT INTO reading_list (item_id, work_id, added_at, position, status, note, projects, depth)
              SELECT ?, ?, ?, COALESCE(MAX(position), 0) + 1, ?, ?, ?, ? FROM reading_list WHERE true
              ON CONFLICT(item_id) DO UPDATE SET
                projects = excluded.projects,
                work_id = COALESCE(reading_list.work_id, excluded.work_id)`,
        args: [id, workId, now, status, note, JSON.stringify(merged), depth],
      });
    } else if (workId) {
      statements.push({
        sql: `INSERT INTO reading_list (item_id, work_id, added_at, position, status, note, projects, depth)
              SELECT ?, ?, ?, COALESCE(MAX(position), 0) + 1, ?, ?, ?, ? FROM reading_list WHERE true
              ON CONFLICT(item_id) DO UPDATE SET work_id = COALESCE(reading_list.work_id, excluded.work_id)`,
        args: [id, workId, now, status, note, JSON.stringify(projects), depth],
      });
    } else {
      // The aggregate always yields exactly one row, so each new item lands after everything before it.
      statements.push({
        sql: `INSERT INTO reading_list (item_id, work_id, added_at, position, status, note, projects, depth)
              SELECT ?, ?, ?, COALESCE(MAX(position), 0) + 1, ?, ?, ?, ? FROM reading_list WHERE true
              ON CONFLICT(item_id) DO NOTHING`,
        args: [id, null, now, status, note, JSON.stringify(projects), depth],
      });
    }
  }
  for (const u of update) {
    const sets = [];
    const args = [];
    if ("status" in u) {
      sets.push("status = ?");
      args.push(u.status);
    }
    if ("note" in u) {
      sets.push("note = ?");
      args.push(u.note);
    }
    if ("position" in u) {
      sets.push("position = ?");
      args.push(u.position);
    }
    if ("projects" in u) {
      sets.push("projects = ?");
      args.push(JSON.stringify(u.projects));
    }
    if ("depth" in u) {
      sets.push("depth = ?");
      args.push(u.depth);
    }
    if (u.item_id) {
      const resolved = u.work_id ?? resolvedWorkIds.get(u.item_id);
      if (resolved) {
        sets.push("work_id = COALESCE(work_id, ?)");
        args.push(resolved);
      }
      statements.push({ sql: `UPDATE reading_list SET ${sets.join(", ")} WHERE item_id = ?`, args: [...args, u.item_id] });
    } else {
      statements.push({ sql: `UPDATE reading_list SET ${sets.join(", ")} WHERE work_id = ?`, args: [...args, u.work_id] });
    }
  }
  return statements;
}

export function createReadingListHandler(deps = {}) {
  const isConfigured = deps.dbConfigured ?? dbConfigured;
  const queryFn = deps.query ?? query;
  const writeBatchFn = deps.writeBatch ?? writeBatch;
  const checkPasscode = deps.passcodeOk ?? passcodeOk;

  return async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    const passcodeRequired = Boolean(process.env.SYNC_PASSCODE);

    try {
      if (req.method === "GET") {
        if (!isConfigured()) return res.status(200).json({ ok: true, configured: false, passcodeRequired, items: [] });
        return res.status(200).json({ ok: true, configured: true, passcodeRequired, items: await allItems(queryFn) });
      }

      if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method not allowed" });

      let body;
      try {
        body = parseBody(req);
      } catch {
        return res.status(400).json({ ok: false, error: "The request body is not valid JSON." });
      }
      if (!checkPasscode(req, res, "change the reading list")) return;
      if (!isConfigured()) {
        return res.status(503).json({ ok: false, configured: false, error: "TURSO_DATABASE_URL is not set on this deployment." });
      }

      const remove = cleanIds(body.remove);
      const add = cleanAddEntries(body.add);
      const update = cleanUpdates(body.update);
      if (!remove || !add || !update) {
        return res.status(400).json({
          ok: false,
          error: `Invalid request: ids must match ${ID_PATTERN}, status must be to_read, reading or done, depth must be full_read, structured_skim, abstract or null, position must be a number, projects must be an array of up to ${MAX_PROJECTS} tags, and each list holds at most ${MAX_ITEMS} entries.`,
        });
      }
      if (remove.length + add.length + update.length === 0) {
        return res.status(400).json({ ok: false, error: "Nothing to do: send add, remove or update." });
      }

      await ensureColumns(queryFn);

      const idsToResolve = [
        ...remove,
        ...add.filter((e) => !e.work_id).map((e) => e.item_id),
        ...update.filter((u) => u.item_id && !u.work_id).map((u) => u.item_id),
      ];
      const resolvedWorkIds = await resolveWorkIds(queryFn, idsToResolve);

      const existingProjectsById = new Map();
      if (add.some((e) => e.projects.length > 0)) {
        const existingRows = await queryFn("SELECT item_id, projects FROM reading_list");
        const removeSet = new Set(remove);
        for (const r of existingRows) {
          if (!removeSet.has(r.item_id)) existingProjectsById.set(r.item_id, parseProjects(r.projects));
        }
      }

      await writeBatchFn(statementsFor({ remove, add, update }, new Date().toISOString(), existingProjectsById, resolvedWorkIds));
      return res.status(200).json({ ok: true, items: await allItems(queryFn) });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  };
}

export default createReadingListHandler();
