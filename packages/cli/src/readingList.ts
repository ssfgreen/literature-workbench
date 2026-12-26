// CLI management of the Turso `reading_list` table (including project tags).
import fs from "node:fs";
import path from "node:path";
import { PATHS, normalizeDoi } from "./config.ts";
import { openDb, type DbClient, type Statement } from "./db.ts";
import { loadPapers } from "./store.ts";
import { markReadingListsSynced, pendingReadingLists } from "./readingListSync.ts";

export type ReadingStatus = "to_read" | "reading" | "done";

/**
 * How deeply the owner means to read an entry: the plan, set on the list. It is not the paper's
 * `read_depth`, which records what was read and follows Zotero (highlights and #deep/#skimmed tags).
 *   full_read        read the whole paper
 *   structured_skim  abstract, introduction, figures and the one section the list names
 *   abstract         the abstract only (enough to cite it for one sentence)
 */
export type ReadingDepth = "full_read" | "structured_skim" | "abstract";
export const READING_DEPTHS: readonly ReadingDepth[] = ["full_read", "structured_skim", "abstract"];
const DEPTHS = new Set<string>(READING_DEPTHS);

/** A depth from a manifest or flag. Accepts the stored value and a few spellings people write. */
export function parseDepth(raw: unknown): ReadingDepth | undefined {
  if (typeof raw !== "string") return undefined;
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (DEPTHS.has(key)) return key as ReadingDepth;
  const aliases: Record<string, ReadingDepth> = {
    full: "full_read",
    read_in_full: "full_read",
    skim: "structured_skim",
    abstract_only: "abstract",
    cite_only: "abstract",
  };
  return aliases[key];
}

export interface ReadingListEntryInput {
  item_id?: string;
  doi?: string;
  title?: string;
  projects?: string[];
  status?: ReadingStatus;
  note?: string;
  depth?: ReadingDepth | string;
}

export interface ReadingListRow {
  item_id: string;
  work_id?: string;
  added_at: string;
  position: number;
  status: ReadingStatus;
  note?: string;
  depth?: ReadingDepth;
  projects: string[];
}

const ID_PATTERN = /^[\w.:-]{1,120}$/;
const TAG_PATTERN = /^[\w .:/+-]{1,40}$/;
const STATUSES = new Set<string>(["to_read", "reading", "done"]);
const MAX_PROJECTS = 20;
const MAX_NOTE = 2000;

export function normalizeProjects(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const tag = item.trim().replace(/\s+/g, " ");
    if (!tag || !TAG_PATTERN.test(tag)) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= MAX_PROJECTS) break;
  }
  return out;
}

export function mergeProjects(existing: string[], added: string[]): string[] {
  return normalizeProjects([...existing, ...added]);
}

export function parseProjectsJson(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    return normalizeProjects(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function parseProjectFlag(raw: string | boolean | undefined): string[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  return normalizeProjects(raw.split(","));
}

/** Columns added to reading_list after the table was first made, with their definitions. */
export const READING_LIST_ADDED_COLUMNS: ReadonlyArray<[string, string]> = [
  ["projects", "TEXT NOT NULL DEFAULT '[]'"],
  ["depth", "TEXT CHECK (depth IS NULL OR depth IN ('full_read','structured_skim','abstract'))"],
  ["work_id", "TEXT"],
  // When the note was last changed, to tell which of two edits is the later (see zoteroPull.ts).
  ["note_updated_at", "TEXT"],
];

/** Add any column of READING_LIST_ADDED_COLUMNS the table lacks. Returns the names added. Safe to repeat. */
export async function ensureReadingListColumns(db: DbClient): Promise<string[]> {
  const cols = await db.execute("PRAGMA table_info(reading_list)");
  const have = new Set(cols.rows.map((r) => String(r[1])));
  const added: string[] = [];
  for (const [name, def] of READING_LIST_ADDED_COLUMNS) {
    if (have.has(name)) continue;
    try {
      await db.execute(`ALTER TABLE reading_list ADD COLUMN ${name} ${def}`);
      added.push(name);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/duplicate column name/i.test(msg)) throw err;
    }
  }
  return added;
}

/** @deprecated Kept for callers of the earlier name; adds every missing column, not only projects. */
export async function ensureReadingListProjectsColumn(db: DbClient): Promise<void> {
  await ensureReadingListColumns(db);
}

export async function fetchReadingList(db: DbClient): Promise<ReadingListRow[]> {
  await ensureReadingListColumns(db);
  const res = await db.execute("SELECT item_id, work_id, added_at, position, status, note, projects, depth FROM reading_list ORDER BY position, added_at, item_id");
  return res.rows.map((r) => ({
    item_id: String(r[0]),
    ...(r[1] ? { work_id: String(r[1]) } : {}),
    added_at: String(r[2]),
    position: Number(r[3]),
    status: (STATUSES.has(String(r[4])) ? String(r[4]) : "to_read") as ReadingStatus,
    ...(r[5] ? { note: String(r[5]) } : {}),
    ...(DEPTHS.has(String(r[7])) ? { depth: String(r[7]) as ReadingDepth } : {}),
    projects: parseProjectsJson(r[6]),
  }));
}

/**
 * Resolve reading-list ids (work ids, catalogue paper ids, citekeys, screening ids) to their live
 * `works.work_id`, in the same order of preference as the site and the 0006 backfill. Empty until the
 * database has `works` with `retired_at`.
 */
export async function resolveReadingListWorkIds(db: DbClient, ids: Iterable<string>): Promise<Map<string, string>> {
  const unique = [...new Set([...ids].filter((id) => typeof id === "string" && id.length > 0))];
  const out = new Map<string, string>();
  if (unique.length === 0) return out;
  const ready = await db.execute("SELECT 1 FROM pragma_table_info('works') WHERE name = 'retired_at'");
  if (ready.rows.length === 0) return out;
  const byWork = new Map<string, string>();
  const byPaper = new Map<string, string>();
  const byCitekey = new Map<string, string>();
  const byScreening = new Map<string, string>();
  for (let i = 0; i < unique.length; i += 100) {
    const chunk = unique.slice(i, i + 100);
    const ph = chunk.map(() => "?").join(", ");
    const res = await db.execute(
      `SELECT work_id, legacy_paper_id, citekey, legacy_screening_id FROM works
        WHERE retired_at IS NULL AND (work_id IN (${ph}) OR legacy_paper_id IN (${ph}) OR citekey IN (${ph}) OR legacy_screening_id IN (${ph}))
        ORDER BY work_id`,
      [...chunk, ...chunk, ...chunk, ...chunk]
    );
    for (const r of res.rows) {
      const wid = String(r[0]);
      byWork.set(wid, wid);
      if (r[1] && !byPaper.has(String(r[1]))) byPaper.set(String(r[1]), wid);
      if (r[2] && !byCitekey.has(String(r[2]))) byCitekey.set(String(r[2]), wid);
      if (r[3] && !byScreening.has(String(r[3]))) byScreening.set(String(r[3]), wid);
    }
  }
  for (const id of unique) {
    const wid = byWork.get(id) ?? byPaper.get(id) ?? byCitekey.get(id) ?? byScreening.get(id);
    if (wid) out.set(id, wid);
  }
  return out;
}

/**
 * Move reading list rows from a screening candidate's id to the id its record got in the catalogue.
 * The viewer lets a candidate go on the reading list from its paper page (which also records an
 * Include decision); `lit candidates apply` then gives the work a new citekey id, so without this the
 * row would point at a candidate that no longer exists. Where the catalogue id is already on the list
 * the two rows become one: the earlier row keeps its place, the project tags are merged, the further
 * status wins and a note is kept. Safe to repeat: rows already moved are not found again.
 */
export async function renameReadingListItems(
  db: DbClient,
  renames: ReadonlyMap<string, string>,
  opts: { dryRun?: boolean } = {}
): Promise<Array<{ from: string; to: string; merged: boolean }>> {
  if (renames.size === 0) return [];
  const rows = await fetchReadingList(db);
  const byId = new Map(rows.map((r) => [r.item_id, r]));
  const rank: Record<ReadingStatus, number> = { to_read: 0, reading: 1, done: 2 };
  const statements: Statement[] = [];
  const moved: Array<{ from: string; to: string; merged: boolean }> = [];
  // A moved row belongs to the catalogue paper's work, not the candidate's: link it to what `to` names.
  const toWork = await resolveReadingListWorkIds(db, rows.map((r) => renames.get(r.item_id) ?? "").filter(Boolean));
  for (const row of rows) {
    const to = renames.get(row.item_id);
    if (!to || to === row.item_id || !ID_PATTERN.test(to)) continue;
    const target = byId.get(to);
    // Written as an upsert, then the candidate's row deleted, so that a row the site adds or removes
    // under the catalogue id between the read above and this transaction cannot lose either row.
    const upsert = (r: ReadingListRow): Statement => ({
      sql:
        "INSERT INTO reading_list (item_id, work_id, added_at, position, status, note, projects, depth) VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(item_id) DO UPDATE SET work_id = COALESCE(excluded.work_id, reading_list.work_id), added_at = excluded.added_at, position = excluded.position, status = excluded.status, note = excluded.note, projects = excluded.projects, depth = excluded.depth",
      args: [r.item_id, r.work_id ?? null, r.added_at, r.position, r.status, r.note ?? null, JSON.stringify(r.projects), r.depth ?? null],
    });
    if (!target) {
      statements.push({
        sql: "INSERT INTO reading_list (item_id, work_id, added_at, position, status, note, projects, depth) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(item_id) DO NOTHING",
        args: [to, toWork.get(to) ?? null, row.added_at, row.position, row.status, row.note ?? null, JSON.stringify(row.projects), row.depth ?? null],
      });
      statements.push({ sql: "DELETE FROM reading_list WHERE item_id = ?", args: [row.item_id] });
      const movedWork = toWork.get(to);
      const { work_id: _candidateWork, ...rest } = row;
      byId.set(to, { ...rest, item_id: to, ...(movedWork ? { work_id: movedWork } : {}) });
      moved.push({ from: row.item_id, to, merged: false });
      continue;
    }
    const first = row.position < target.position ? row : target;
    const note = [target.note, row.note].filter((n): n is string => Boolean(n && n.trim()));
    const workId = target.work_id ?? toWork.get(to);
    const merged: ReadingListRow = {
      item_id: to,
      ...(workId ? { work_id: workId } : {}),
      added_at: first.added_at,
      position: first.position,
      status: rank[row.status] > rank[target.status] ? row.status : target.status,
      projects: mergeProjects(target.projects, row.projects),
      ...(target.depth ?? row.depth ? { depth: target.depth ?? row.depth } : {}),
      ...(note.length ? { note: [...new Set(note)].join("\n\n").slice(0, MAX_NOTE) } : {}),
    };
    statements.push(upsert(merged));
    statements.push({ sql: "DELETE FROM reading_list WHERE item_id = ?", args: [row.item_id] });
    byId.set(to, merged);
    moved.push({ from: row.item_id, to, merged: true });
  }
  if (statements.length && !opts.dryRun) await db.transaction(statements);
  return moved;
}

export interface UpsertReadingListOptions {
  dryRun?: boolean;
  updateNotes?: boolean;
  reorder?: boolean;
  syncProject?: string;
  /** Overwrite a depth already on the list. Without it a manifest's depth only fills an empty one. */
  updateDepth?: boolean;
}

export async function upsertReadingListItems(
  db: DbClient,
  entries: ReadingListEntryInput[],
  opts: UpsertReadingListOptions = {}
): Promise<{ inserted: number; updated: number; unchanged: number; pruned: number; untagged: number; total: number }> {
  const existing = await fetchReadingList(db);
  const byId = new Map(existing.map((r) => [r.item_id, { ...r, projects: [...r.projects] }]));
  let maxPos = existing.reduce((m, r) => Math.max(m, r.position), 0);
  const now = new Date().toISOString();

  // Deduplicate incoming entries while preserving manifest order.
  const deduped: ReadingListEntryInput[] = [];
  const seenIds = new Set<string>();
  for (const entry of entries) {
    const id = entry.item_id?.trim();
    if (!id || !ID_PATTERN.test(id)) {
      throw new Error(`Invalid reading list item_id: "${entry.item_id}"`);
    }
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    deduped.push({ ...entry, item_id: id });
  }

  // Link each row to its work as it is written, as the site does, rather than waiting for a push to relink it.
  const workIds = await resolveReadingListWorkIds(
    db,
    deduped.filter((e) => !byId.get(e.item_id!)?.work_id).map((e) => e.item_id!)
  );

  const statements: Statement[] = [];
  let inserted = 0;
  let updated = 0;
  let unchanged = 0;
  let pruned = 0;
  let untagged = 0;

  for (const entry of deduped) {
    const id = entry.item_id!;
    const projects = normalizeProjects(entry.projects ?? []);
    const status: ReadingStatus = entry.status && STATUSES.has(entry.status) ? entry.status : "to_read";
    const note = typeof entry.note === "string" ? entry.note.trim().slice(0, MAX_NOTE) || null : null;
    const depth = entry.depth === undefined ? null : parseDepth(entry.depth) ?? null;
    if (entry.depth !== undefined && entry.depth !== null && !depth) {
      throw new Error(`Invalid reading list depth for ${id}: "${entry.depth}" (use ${READING_DEPTHS.join(", ")})`);
    }

    const current = byId.get(id);
    if (!current) {
      maxPos += 1;
      statements.push({
        sql: "INSERT INTO reading_list (item_id, work_id, added_at, position, status, note, projects, depth) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        args: [id, workIds.get(id) ?? null, now, maxPos, status, note, JSON.stringify(projects), depth],
      });
      byId.set(id, { item_id: id, ...(workIds.get(id) ? { work_id: workIds.get(id)! } : {}), added_at: now, position: maxPos, status, ...(note ? { note } : {}), ...(depth ? { depth } : {}), projects });
      inserted += 1;
      continue;
    }

    const merged = mergeProjects(current.projects, projects);
    const projectsChanged = JSON.stringify(merged) !== JSON.stringify(current.projects);
    const shouldWriteNote = note !== null && (opts.updateNotes ? note !== (current.note ?? null) : !current.note);
    const shouldWriteDepth = depth !== null && depth !== (current.depth ?? null) && (opts.updateDepth || !current.depth);
    const linkWork = !current.work_id ? workIds.get(id) : undefined;
    if (!projectsChanged && !shouldWriteNote && !shouldWriteDepth) {
      if (linkWork) {
        statements.push({ sql: "UPDATE reading_list SET work_id = COALESCE(work_id, ?) WHERE item_id = ?", args: [linkWork, id] });
        current.work_id = linkWork;
      }
      unchanged += 1;
      continue;
    }
    const sets: string[] = [];
    const args: Array<string | number | null> = [];
    if (linkWork) {
      sets.push("work_id = COALESCE(work_id, ?)");
      args.push(linkWork);
      current.work_id = linkWork;
    }
    if (projectsChanged) {
      sets.push("projects = ?");
      args.push(JSON.stringify(merged));
      current.projects = merged;
    }
    if (shouldWriteNote) {
      sets.push("note = ?", "note_updated_at = ?");
      args.push(note, new Date().toISOString());
      current.note = note;
    }
    if (shouldWriteDepth) {
      sets.push("depth = ?");
      args.push(depth);
      current.depth = depth;
    }
    statements.push({
      sql: `UPDATE reading_list SET ${sets.join(", ")} WHERE item_id = ?`,
      args: [...args, id],
    });
    updated += 1;
  }

  const syncTag = opts.syncProject?.trim().toLowerCase();
  if (syncTag) {
    for (const row of existing) {
      if (seenIds.has(row.item_id)) continue;
      if (!row.projects.some((p) => p.toLowerCase() === syncTag)) continue;
      const nextProjects = row.projects.filter((p) => p.toLowerCase() !== syncTag);
      if (nextProjects.length === 0 && row.status === "to_read") {
        statements.push({ sql: "DELETE FROM reading_list WHERE item_id = ?", args: [row.item_id] });
        byId.delete(row.item_id);
        pruned += 1;
      } else {
        statements.push({
          sql: "UPDATE reading_list SET projects = ? WHERE item_id = ?",
          args: [JSON.stringify(nextProjects), row.item_id],
        });
        const cur = byId.get(row.item_id);
        if (cur) cur.projects = nextProjects;
        untagged += 1;
      }
    }
  }

  if (opts.reorder) {
    // Manifest items take positions 1..K in exact manifest order; remaining rows keep their relative order after them.
    const manifestIds = deduped.map((e) => e.item_id!);
    const restIds = existing
      .map((r) => r.item_id)
      .filter((id) => !seenIds.has(id) && byId.has(id));
    const ordered = [...manifestIds, ...restIds];
    for (let i = 0; i < ordered.length; i++) {
      const id = ordered[i];
      const nextPos = i + 1;
      const cur = byId.get(id);
      if (cur && cur.position !== nextPos) {
        statements.push({ sql: "UPDATE reading_list SET position = ? WHERE item_id = ?", args: [nextPos, id] });
        cur.position = nextPos;
      }
    }
  }

  if (!opts.dryRun && statements.length > 0) {
    await db.writeChunked(statements);
  }
  return { inserted, updated, unchanged, pruned, untagged, total: byId.size };
}

export async function runReadingListCommand(positional: string[], flags: Record<string, string | boolean>): Promise<void> {
  const sub = positional[0] || "list";
  const dryRun = Boolean(flags["dry-run"]);

  // Neither of these needs the database: they compare the manifests with research/.reading-list-sync.json.
  if (sub === "pending") {
    const pending = pendingReadingLists(PATHS.repoRoot);
    const text = `${JSON.stringify(pending, null, 2)}\n`;
    if (typeof flags.out === "string" && flags.out) fs.writeFileSync(path.resolve(flags.out), text);
    else process.stdout.write(text);
    return;
  }
  if (sub === "mark-synced") {
    const files = positional.slice(1);
    if (files.length === 0) throw new Error("Usage: lit reading-list mark-synced <manifest.json...>");
    const state = markReadingListsSynced(PATHS.repoRoot, files);
    console.log(JSON.stringify({ marked: files, tracked: Object.keys(state.files).length }, null, 2));
    return;
  }

  const db = openDb();

  if (sub === "list") {
    const filterProject = typeof flags.project === "string" ? flags.project.trim().toLowerCase() : "";
    const filterDepth = typeof flags.depth === "string" ? parseDepth(flags.depth) : undefined;
    if (typeof flags.depth === "string" && !filterDepth) throw new Error(`--depth must be one of ${READING_DEPTHS.join(", ")}`);
    const rows = await fetchReadingList(db);
    const filtered = rows.filter(
      (r) => (!filterProject || r.projects.some((p) => p.toLowerCase() === filterProject)) && (!filterDepth || r.depth === filterDepth)
    );
    console.log(JSON.stringify({ count: filtered.length, items: filtered }, null, 2));
    return;
  }

  if (sub === "add") {
    const ids = positional.slice(1);
    if (ids.length === 0) throw new Error("Usage: lit reading-list add <paper_id...> [--project tag1,tag2] [--note \"...\"] [--status to_read|reading|done] [--depth full_read|structured_skim|abstract]");
    const projects = parseProjectFlag(flags.project);
    const status = typeof flags.status === "string" && STATUSES.has(flags.status) ? (flags.status as ReadingStatus) : "to_read";
    const note = typeof flags.note === "string" ? flags.note : undefined;
    const depth = typeof flags.depth === "string" ? flags.depth : undefined;
    const res = await upsertReadingListItems(
      db,
      ids.map((item_id) => ({ item_id, projects, status, note, depth })),
      { dryRun, updateDepth: depth !== undefined }
    );
    console.log(JSON.stringify({ dryRun, ...res }, null, 2));
    return;
  }

  if (sub === "depth") {
    const depthArg = positional[1];
    const ids = positional.slice(2);
    const clear = depthArg === "none";
    const depth: ReadingDepth | null = clear ? null : parseDepth(depthArg) ?? null;
    if ((!clear && !depth) || ids.length === 0) {
      throw new Error(`Usage: lit reading-list depth <${READING_DEPTHS.join("|")}|none> <paper_id...>`);
    }
    const byId = new Map((await fetchReadingList(db)).map((r) => [r.item_id, r]));
    const statements: Statement[] = [];
    const missing: string[] = [];
    for (const id of ids) {
      const row = byId.get(id);
      if (!row) missing.push(id);
      else if ((row.depth ?? null) !== depth) statements.push({ sql: "UPDATE reading_list SET depth = ? WHERE item_id = ?", args: [depth, id] });
    }
    if (!dryRun && statements.length > 0) await db.writeChunked(statements);
    console.log(JSON.stringify({ dryRun, depth, updated: statements.length, missing }, null, 2));
    return;
  }

  if (sub === "tag") {
    const ids = positional.slice(1);
    const addTags = parseProjectFlag(flags.project);
    const removeTags = new Set(parseProjectFlag(flags.remove).map((t) => t.toLowerCase()));
    if (ids.length === 0 || (addTags.length === 0 && removeTags.size === 0)) {
      throw new Error("Usage: lit reading-list tag <paper_id...> [--project tag1,tag2] [--remove tag1,tag2]");
    }
    const existing = await fetchReadingList(db);
    const byId = new Map(existing.map((r) => [r.item_id, r]));
    const statements: Statement[] = [];
    let updated = 0;
    const missing: string[] = [];
    for (const id of ids) {
      const row = byId.get(id);
      if (!row) {
        missing.push(id);
        continue;
      }
      const next = mergeProjects(
        row.projects.filter((p) => !removeTags.has(p.toLowerCase())),
        addTags
      );
      if (JSON.stringify(next) !== JSON.stringify(row.projects)) {
        statements.push({ sql: "UPDATE reading_list SET projects = ? WHERE item_id = ?", args: [JSON.stringify(next), id] });
        updated += 1;
      }
    }
    if (!dryRun && statements.length > 0) await db.writeChunked(statements);
    console.log(JSON.stringify({ dryRun, updated, missing }, null, 2));
    return;
  }

  if (sub === "import") {
    const file = positional[1];
    if (!file) {
      throw new Error("Usage: lit reading-list import <file.json> [--project defaultTag] [--update-notes] [--update-depth] [--reorder] [--sync-project tag] [--dry-run]");
    }
    const updateNotes = Boolean(flags["update-notes"]);
    const updateDepth = Boolean(flags["update-depth"]);
    const reorder = Boolean(flags.reorder);
    const syncProject = typeof flags["sync-project"] === "string" ? flags["sync-project"].trim() : undefined;
    const resolved = path.resolve(file);
    const parsed = JSON.parse(fs.readFileSync(resolved, "utf8")) as
      | ReadingListEntryInput[]
      | { projects?: string[]; items: Array<string | ReadingListEntryInput> };
    const defaultProjects = [
      ...(!Array.isArray(parsed) && Array.isArray(parsed.projects) ? parsed.projects : []),
      ...parseProjectFlag(flags.project),
    ];
    const rawItems = Array.isArray(parsed) ? parsed : parsed.items;
    if (!Array.isArray(rawItems)) throw new Error(`${resolved}: expected an array or { items: [...] }`);

    const papers = loadPapers();
    const byId = new Map(papers.map((p) => [p.id, p]));
    const byDoi = new Map<string, string>();
    const byTitle = new Map<string, string>();
    for (const p of papers) {
      const nd = p.doi ? normalizeDoi(p.doi)?.toLowerCase() : undefined;
      if (nd) byDoi.set(nd, p.id);
      if (p.title) byTitle.set(p.title.trim().toLowerCase(), p.id);
    }

    const entries: ReadingListEntryInput[] = [];
    const unresolved: Array<{ entry: ReadingListEntryInput; reason: string }> = [];
    for (const raw of rawItems) {
      const it: ReadingListEntryInput =
        typeof raw === "string"
          ? { item_id: raw, projects: defaultProjects }
          : { ...raw, projects: mergeProjects(defaultProjects, raw.projects ?? []) };

      let itemId = it.item_id?.trim();
      const normDoi = it.doi ? normalizeDoi(it.doi)?.toLowerCase() : undefined;
      if (itemId && !byId.has(itemId) && normDoi) {
        itemId = byDoi.get(normDoi) ?? itemId;
      }
      if (!itemId && normDoi) {
        itemId = byDoi.get(normDoi);
      }
      if (!itemId && it.title) {
        const needle = it.title.trim().toLowerCase();
        itemId = byTitle.get(needle) ?? papers.find((p) => p.title.toLowerCase().includes(needle))?.id;
      }
      if (!itemId) {
        unresolved.push({ entry: it, reason: "could not resolve to a catalogue paper id" });
        continue;
      }
      entries.push({ ...it, item_id: itemId });
    }

    const res = await upsertReadingListItems(db, entries, { dryRun, updateNotes, updateDepth, reorder, syncProject });
    console.log(JSON.stringify({ file: resolved, dryRun, updateNotes, updateDepth, reorder, syncProject: syncProject ?? null, ...res, unresolved }, null, 2));
    return;
  }

  throw new Error("Usage: lit reading-list <list|add|depth|tag|import|pending|mark-synced> ...");
}
