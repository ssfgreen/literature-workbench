// CLI management of the Turso `reading_list` table (including project tags).
import fs from "node:fs";
import path from "node:path";
import { PATHS, normalizeDoi } from "./config.ts";
import { openDb, type DbClient, type Statement } from "./db.ts";
import { loadPapers } from "./store.ts";
import { markReadingListsSynced, pendingReadingLists } from "./readingListSync.ts";

export type ReadingStatus = "to_read" | "reading" | "done";

export interface ReadingListEntryInput {
  item_id?: string;
  doi?: string;
  title?: string;
  projects?: string[];
  status?: ReadingStatus;
  note?: string;
}

export interface ReadingListRow {
  item_id: string;
  added_at: string;
  position: number;
  status: ReadingStatus;
  note?: string;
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

export async function ensureReadingListProjectsColumn(db: DbClient): Promise<void> {
  const cols = await db.execute("PRAGMA table_info(reading_list)");
  const hasProjects = cols.rows.some((r) => String(r[1]) === "projects");
  if (!hasProjects) {
    try {
      await db.execute("ALTER TABLE reading_list ADD COLUMN projects TEXT NOT NULL DEFAULT '[]'");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/duplicate column name/i.test(msg)) throw err;
    }
  }
}

export async function fetchReadingList(db: DbClient): Promise<ReadingListRow[]> {
  await ensureReadingListProjectsColumn(db);
  const res = await db.execute("SELECT item_id, added_at, position, status, note, projects FROM reading_list ORDER BY position, added_at, item_id");
  return res.rows.map((r) => ({
    item_id: String(r[0]),
    added_at: String(r[1]),
    position: Number(r[2]),
    status: (STATUSES.has(String(r[3])) ? String(r[3]) : "to_read") as ReadingStatus,
    ...(r[4] ? { note: String(r[4]) } : {}),
    projects: parseProjectsJson(r[5]),
  }));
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
  for (const row of rows) {
    const to = renames.get(row.item_id);
    if (!to || to === row.item_id || !ID_PATTERN.test(to)) continue;
    const target = byId.get(to);
    // Written as an upsert, then the candidate's row deleted, so that a row the site adds or removes
    // under the catalogue id between the read above and this transaction cannot lose either row.
    const upsert = (r: ReadingListRow): Statement => ({
      sql:
        "INSERT INTO reading_list (item_id, added_at, position, status, note, projects) VALUES (?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(item_id) DO UPDATE SET added_at = excluded.added_at, position = excluded.position, status = excluded.status, note = excluded.note, projects = excluded.projects",
      args: [r.item_id, r.added_at, r.position, r.status, r.note ?? null, JSON.stringify(r.projects)],
    });
    if (!target) {
      statements.push({
        sql: "INSERT INTO reading_list (item_id, added_at, position, status, note, projects) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(item_id) DO NOTHING",
        args: [to, row.added_at, row.position, row.status, row.note ?? null, JSON.stringify(row.projects)],
      });
      statements.push({ sql: "DELETE FROM reading_list WHERE item_id = ?", args: [row.item_id] });
      byId.set(to, { ...row, item_id: to });
      moved.push({ from: row.item_id, to, merged: false });
      continue;
    }
    const first = row.position < target.position ? row : target;
    const note = [target.note, row.note].filter((n): n is string => Boolean(n && n.trim()));
    const merged: ReadingListRow = {
      item_id: to,
      added_at: first.added_at,
      position: first.position,
      status: rank[row.status] > rank[target.status] ? row.status : target.status,
      projects: mergeProjects(target.projects, row.projects),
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

    const current = byId.get(id);
    if (!current) {
      maxPos += 1;
      statements.push({
        sql: "INSERT INTO reading_list (item_id, added_at, position, status, note, projects) VALUES (?, ?, ?, ?, ?, ?)",
        args: [id, now, maxPos, status, note, JSON.stringify(projects)],
      });
      byId.set(id, { item_id: id, added_at: now, position: maxPos, status, ...(note ? { note } : {}), projects });
      inserted += 1;
      continue;
    }

    const merged = mergeProjects(current.projects, projects);
    const projectsChanged = JSON.stringify(merged) !== JSON.stringify(current.projects);
    const shouldWriteNote = note !== null && (opts.updateNotes ? note !== (current.note ?? null) : !current.note);
    if (!projectsChanged && !shouldWriteNote) {
      unchanged += 1;
      continue;
    }
    const sets: string[] = [];
    const args: Array<string | number | null> = [];
    if (projectsChanged) {
      sets.push("projects = ?");
      args.push(JSON.stringify(merged));
      current.projects = merged;
    }
    if (shouldWriteNote) {
      sets.push("note = ?");
      args.push(note);
      current.note = note;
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
    const rows = await fetchReadingList(db);
    const filtered = filterProject ? rows.filter((r) => r.projects.some((p) => p.toLowerCase() === filterProject)) : rows;
    console.log(JSON.stringify({ count: filtered.length, items: filtered }, null, 2));
    return;
  }

  if (sub === "add") {
    const ids = positional.slice(1);
    if (ids.length === 0) throw new Error("Usage: lit reading-list add <paper_id...> [--project tag1,tag2] [--note \"...\"] [--status to_read|reading|done]");
    const projects = parseProjectFlag(flags.project);
    const status = typeof flags.status === "string" && STATUSES.has(flags.status) ? (flags.status as ReadingStatus) : "to_read";
    const note = typeof flags.note === "string" ? flags.note : undefined;
    const res = await upsertReadingListItems(
      db,
      ids.map((item_id) => ({ item_id, projects, status, note })),
      { dryRun }
    );
    console.log(JSON.stringify({ dryRun, ...res }, null, 2));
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
      throw new Error("Usage: lit reading-list import <file.json> [--project defaultTag] [--update-notes] [--reorder] [--sync-project tag] [--dry-run]");
    }
    const updateNotes = Boolean(flags["update-notes"]);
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

    const res = await upsertReadingListItems(db, entries, { dryRun, updateNotes, reorder, syncProject });
    console.log(JSON.stringify({ file: resolved, dryRun, updateNotes, reorder, syncProject: syncProject ?? null, ...res, unresolved }, null, 2));
    return;
  }

  throw new Error("Usage: lit reading-list <list|add|tag|import|pending|mark-synced> ...");
}
