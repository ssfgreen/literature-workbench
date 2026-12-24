// `lit zotero push-collections`: mirror the Reading list (table reading_list) as Zotero collections:
//
//   Reading lists
//     Thesis                    one collection per project, holding every paper in it
//       model behaviour         one per tag inside the project
//     METR
//       capabilities            "METR: capabilities" without its prefix
//     DIS2027                   a project with no tags inside it has its sections instead, from its
//       B1 Lesson planning ...  project seed and its manifest (listSections.ts)
//     Untagged                  papers on the list with no tag
//
// The two levels are the ones the viewer's Reading list shows (core/projectTags.ts). The mirror goes one
// way: nothing is read back from Zotero into the list. A work a project's page lists is filed even when it is
// not on the Reading list itself. A paper with no Zotero item is left out and
// counted as `not_in_zotero`; it appears once it has one.
//
// Table zotero_collection_sync keeps, per collection, its Zotero key and the items this command put
// there, so that a run changes only what is its own:
//   - a collection renamed or moved in Zotero is still found, by its key, and keeps its new name;
//   - a paper that leaves a list is taken out of the collection only if this command put it there. A
//     paper the owner filed in the collection by hand stays;
//   - a collection whose tag is gone is deleted, unless it holds anything of the owner's. Zotero items
//     are never deleted, and their other collections are never touched.
// An empty reading list changes nothing, so a failed read can never clear the collections.
// Writing needs a Zotero key with write access.
import { buildProjectTagTree, childLabel, inProject } from "@lit-workbench/core/projectTags";
import { openDb } from "./db.ts";
import { PATHS } from "./config.ts";
import { readListSections, type ListSection, type WorkRef } from "./listSections.ts";
import { loadLitConfig } from "./litConfig.ts";
import { fetchAllZoteroParallel, fetchZoteroItemsByKeys, resolveZoteroUserId, zoteroApiBase, type ZoteroApiItem } from "./zotero.ts";
import { NoWriteAccess, zoteroWrite } from "./zoteroNotes.ts";

export const ROOT_COLLECTION_NAME = "Reading lists";
export const UNTAGGED_COLLECTION_NAME = "Untagged";

/** Zotero's limit on the objects in one write request. */
const OBJECTS_PER_WRITE = 50;

export const CREATE_COLLECTION_SYNC_TABLE = `CREATE TABLE IF NOT EXISTS zotero_collection_sync (
  path           TEXT PRIMARY KEY,
  collection_key TEXT NOT NULL,
  item_keys      TEXT NOT NULL DEFAULT '[]',
  synced_at      TEXT
)`;

// Ids of the collections in zotero_collection_sync. Tags cannot contain "(", "[" or ">", so these never clash.
const ROOT_PATH = "(root)";
const UNTAGGED_PATH = "(untagged)";
const SEPARATOR = " > ";

export interface ListEntry {
  item_id: string;
  projects: string[];
}

export interface WantedCollection {
  path: string;
  /** Path of the collection it sits in; null for the root. */
  parent: string | null;
  name: string;
  /** Reading list ids of its papers. */
  items: string[];
}

/** The collections the reading list calls for, each after the one it sits in. */
export function planCollections(
  list: readonly ListEntry[],
  namedProjects: readonly string[] = [],
  sections: ReadonlyMap<string, readonly ListSection[]> = new Map()
): WantedCollection[] {
  const tree = buildProjectTagTree(list, namedProjects);
  const out: WantedCollection[] = [{ path: ROOT_PATH, parent: null, name: ROOT_COLLECTION_NAME, items: [] }];
  for (const project of tree.projects) {
    const path = project.tag.toLowerCase();
    const inside = project.children.length ? [] : (sections.get(path) ?? []);
    const tagged = list.filter((it) => inProject(it.projects, tree, project.tag)).map((it) => it.item_id);
    out.push({
      path,
      parent: ROOT_PATH,
      name: project.tag,
      items: [...new Set([...tagged, ...inside.flatMap((s) => s.items)])],
    });
    for (const s of inside) out.push({ path: `${path}${SEPARATOR}[${s.code}]`, parent: path, name: s.name, items: s.items });
    for (const child of project.children) {
      const tag = child.tag.toLowerCase();
      out.push({
        path: `${path}${SEPARATOR}${tag}`,
        parent: path,
        name: childLabel(child.tag, project.tag),
        items: list.filter((it) => it.projects.some((t) => t.trim().toLowerCase() === tag)).map((it) => it.item_id),
      });
    }
  }
  const untagged = list.filter((it) => it.projects.length === 0).map((it) => it.item_id);
  if (untagged.length) out.push({ path: UNTAGGED_PATH, parent: ROOT_PATH, name: UNTAGGED_COLLECTION_NAME, items: untagged });
  return out;
}

export interface PushCollectionsResult {
  papers: number;
  collections_created: number;
  collections_deleted: number;
  /** Collections whose tag is gone, kept because they hold something of the owner's. */
  collections_kept: string[];
  /** Zotero items whose collections changed. */
  items_updated: number;
  /** Reading list ids with no Zotero item, or whose item is no longer in the library. */
  not_in_zotero: string[];
  failed: Array<{ key: string; error: string }>;
  collections: Array<{ name: string; papers: number }>;
  stopped?: string;
}

interface CollectionRow {
  key: string;
  version: number;
  data: { key: string; name: string; parentCollection: string | false; deleted?: number | boolean };
}

interface SyncRow {
  path: string;
  collection_key: string;
  item_keys: string[];
}

function parseList(json: unknown): string[] {
  try {
    const v = JSON.parse(String(json ?? "[]"));
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export async function runPushCollections(opts: { dryRun?: boolean } = {}): Promise<PushCollectionsResult> {
  const result: PushCollectionsResult = {
    papers: 0,
    collections_created: 0,
    collections_deleted: 0,
    collections_kept: [],
    items_updated: 0,
    not_in_zotero: [],
    failed: [],
    collections: [],
  };
  const db = openDb();
  const tables = new Set((await db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")).rows.map((r) => String(r[0])));
  const list: ListEntry[] = tables.has("reading_list")
    ? (await db.execute("SELECT item_id, projects FROM reading_list ORDER BY position, item_id")).rows.map((r) => ({
        item_id: String(r[0]),
        projects: parseList(r[1]).filter((t) => t.trim()),
      }))
    : [];
  result.papers = list.length;
  if (!list.length) {
    result.stopped = "The reading list is empty, so the Zotero collections were left as they are.";
    return result;
  }

  // Work id -> Zotero item key, and the works a list's sections can name: catalogue papers first.
  const itemKey = new Map<string, string>();
  const works: WorkRef[] = [];
  for (const table of ["papers", "screening_log"]) {
    if (!tables.has(table)) continue;
    const rows = await db.execute(
      `SELECT id, json_extract(data, '$.zotero_item_key'), json_extract(data, '$.title'), json_extract(data, '$.year'),
         json_extract(data, '$.doi'), json_extract(data, '$.arxiv_id') FROM ${table}`
    );
    for (const r of rows.rows) {
      const id = String(r[0]);
      if (r[1] && !itemKey.has(id)) itemKey.set(id, String(r[1]));
      works.push({
        id,
        title: String(r[2] ?? ""),
        year: r[3] ? Number(r[3]) : undefined,
        doi: r[4] ? String(r[4]) : undefined,
        arxiv_id: r[5] ? String(r[5]) : undefined,
      });
    }
  }
  const seeds = tables.has("documents")
    ? (await db.execute("SELECT data FROM documents WHERE key LIKE 'project_seed:%' ORDER BY key")).rows.map((r) => JSON.parse(String(r[0])) as { reading_list_tag?: string })
    : [];
  const wanted = planCollections(
    list,
    [...seeds.map((s) => s.reading_list_tag ?? "").filter((t) => t.trim()), ...(loadLitConfig().project?.default_project_tags ?? [])],
    readListSections(PATHS.repoRoot, seeds, works)
  );
  const wantedPaths = new Set(wanted.map((w) => w.path));

  const prior = new Map<string, SyncRow>();
  if (tables.has("zotero_collection_sync")) {
    for (const r of (await db.execute("SELECT path, collection_key, item_keys FROM zotero_collection_sync")).rows) {
      prior.set(String(r[0]), { path: String(r[0]), collection_key: String(r[1]), item_keys: parseList(r[2]) });
    }
  } else if (!opts.dryRun) {
    await db.execute(CREATE_COLLECTION_SYNC_TABLE);
  }

  const who = await resolveZoteroUserId();
  const access = who.access as { user?: { write?: boolean } } | undefined;
  if (access?.user && !access.user.write && !opts.dryRun) {
    result.stopped = "The Zotero API key cannot write to the library. Give it write access at https://www.zotero.org/settings/keys.";
    return result;
  }
  const base = `${zoteroApiBase()}/users/${who.userId}`;

  const existing = new Map(
    (await fetchAllZoteroParallel<CollectionRow>(`${base}/collections`, "collections", 2)).items
      .filter((c) => !c.data.deleted)
      .map((c) => [c.key, c])
  );
  const itemKeysWanted = new Set(wanted.flatMap((w) => w.items).map((id) => itemKey.get(id)).filter((k): k is string => Boolean(k)));
  const placedBefore = [...prior.values()].flatMap((r) => r.item_keys);
  const readItems = async (keys: Iterable<string>) =>
    new Map((await fetchZoteroItemsByKeys(who.userId, keys, "reading list items")).filter((it) => !it.data.deleted).map((it) => [it.key, it]));
  const items = await readItems([...itemKeysWanted, ...placedBefore]);
  result.not_in_zotero = list.filter((it) => !items.has(itemKey.get(it.item_id) ?? "")).map((it) => it.item_id);

  const save = async (row: SyncRow) => {
    prior.set(row.path, row);
    await db.execute(
      `INSERT INTO zotero_collection_sync (path, collection_key, item_keys, synced_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET collection_key = excluded.collection_key, item_keys = excluded.item_keys, synced_at = excluded.synced_at`,
      [row.path, row.collection_key, JSON.stringify(row.item_keys), new Date().toISOString()]
    );
  };

  try {
    // 1. The collections, each after its parent. One with the right name in the right place that is not
    //    tracked yet (made by a run whose answer was lost) is taken over rather than made twice.
    const keyOf = new Map<string, string>();
    for (const w of wanted) {
      const keys = new Set(w.items.map((id) => itemKey.get(id)).filter((k): k is string => k !== undefined && items.has(k)));
      if (w.parent !== null) {
        const parent = wanted.find((p) => p.path === w.parent)!;
        result.collections.push({ name: parent.parent === null ? w.name : `${parent.name} / ${w.name}`, papers: keys.size });
      }
      const tracked = prior.get(w.path);
      if (tracked && existing.has(tracked.collection_key)) {
        keyOf.set(w.path, tracked.collection_key);
        continue;
      }
      const parentKey = w.parent === null ? false : keyOf.get(w.parent);
      const claimed = new Set([...prior.values()].map((r) => r.collection_key));
      const same = [...existing.values()].find((c) => c.data.name === w.name && (c.data.parentCollection || false) === parentKey && !claimed.has(c.key));
      if (same) {
        keyOf.set(w.path, same.key);
        if (!opts.dryRun) await save({ path: w.path, collection_key: same.key, item_keys: [] });
        continue;
      }
      result.collections_created++;
      if (opts.dryRun) {
        keyOf.set(w.path, `new:${w.path}`);
        continue;
      }
      const out = await zoteroWrite("POST", `${base}/collections`, [{ name: w.name, parentCollection: parentKey }]);
      const made = out.json?.successful?.["0"] as CollectionRow | undefined;
      if (out.status !== 200 || !made?.key) {
        throw new Error(`Zotero did not create the collection "${w.name}": ${JSON.stringify(out.json?.failed?.["0"] ?? `HTTP ${out.status}`).slice(0, 200)}`);
      }
      existing.set(made.key, made);
      keyOf.set(w.path, made.key);
      await save({ path: w.path, collection_key: made.key, item_keys: [] });
    }

    // 2. Which of our collections each item should be in, and which it should leave.
    const add = new Map<string, Set<string>>();
    const drop = new Map<string, Set<string>>();
    const put = (m: Map<string, Set<string>>, item: string, collection: string) => m.set(item, (m.get(item) ?? new Set()).add(collection));
    const wantedIn = new Map<string, Set<string>>();
    for (const w of wanted) {
      const keys = new Set(w.items.map((id) => itemKey.get(id)).filter((k): k is string => k !== undefined && items.has(k)));
      wantedIn.set(w.path, keys);
      for (const k of keys) put(add, k, keyOf.get(w.path)!);
    }
    for (const row of prior.values()) {
      for (const k of row.item_keys) if (!wantedIn.get(row.path)?.has(k)) put(drop, k, row.collection_key);
    }
    const target = (it: ZoteroApiItem): string[] => {
      const now = it.data.collections ?? [];
      return [...new Set([...now.filter((c) => !drop.get(it.key)?.has(c)), ...(add.get(it.key) ?? [])])];
    };
    const differs = (it: ZoteroApiItem) => {
      const now = new Set(it.data.collections ?? []);
      const next = target(it);
      return next.length !== now.size || next.some((c) => !now.has(c));
    };

    // 3. Write the changed items, 50 at a time, each guarded by its version. Only `collections` is sent,
    //    so Zotero leaves every other field alone. An item changed meanwhile (412) is read again, once.
    const done = new Set<string>();
    let todo = [...items.values()].filter(differs);
    const total = todo.length;
    if (opts.dryRun) {
      result.items_updated = total;
      for (const path of prior.keys()) if (!wantedPaths.has(path)) result.collections_deleted++;
      return result;
    }
    for (let attempt = 0; attempt < 2 && todo.length; attempt++) {
      const conflicts: string[] = [];
      for (let i = 0; i < todo.length; i += OBJECTS_PER_WRITE) {
        const chunk = todo.slice(i, i + OBJECTS_PER_WRITE);
        const out = await zoteroWrite("POST", `${base}/items`, chunk.map((it) => ({ key: it.key, version: it.version, collections: target(it) })));
        chunk.forEach((it, n) => {
          const failure = out.status === 200 ? out.json?.failed?.[String(n)] : { code: out.status, message: `HTTP ${out.status}` };
          if (!failure) done.add(it.key);
          else if (failure.code === 412 && attempt === 0) conflicts.push(it.key);
          else result.failed.push({ key: it.key, error: String(failure.message ?? failure.code).slice(0, 200) });
        });
      }
      todo = conflicts.length ? [...(await readItems(conflicts)).values()].filter(differs) : [];
    }
    result.items_updated = done.size;

    // 4. Record what is ours now. An item that could not be written stays as it was recorded before.
    const failed = new Set(result.failed.map((f) => f.key));
    for (const w of wanted) {
      const before = prior.get(w.path)!;
      const now = [...wantedIn.get(w.path)!].filter((k) => !failed.has(k) || before.item_keys.includes(k));
      const stuck = before.item_keys.filter((k) => failed.has(k) && !now.includes(k));
      const next = [...now, ...stuck].sort();
      if (JSON.stringify(next) !== JSON.stringify(before.item_keys)) await save({ ...before, item_keys: next });
    }

    // 5. Collections whose tag is gone, tags before their projects.
    const gone = [...prior.values()].filter((r) => !wantedPaths.has(r.path)).sort((a, b) => b.path.split(SEPARATOR).length - a.path.split(SEPARATOR).length);
    for (const row of gone) {
      const col = existing.get(row.collection_key);
      if (col) {
        if (row.item_keys.some((k) => failed.has(k))) continue; // tried again next time
        const left = await fetchAllZoteroParallel<ZoteroApiItem>(`${base}/collections/${col.key}/items/top`, `items left in ${col.data.name}`, 1);
        const inside = [...existing.values()].some((c) => c.data.parentCollection === col.key);
        if (left.items.length || inside) {
          result.collections_kept.push(col.data.name);
        } else {
          const out = await zoteroWrite("DELETE", `${base}/collections/${col.key}`, undefined, col.version);
          if (out.status !== 204 && out.status !== 404) {
            result.failed.push({ key: col.key, error: `deleting the collection "${col.data.name}" answered HTTP ${out.status}` });
            continue;
          }
          existing.delete(col.key);
          result.collections_deleted++;
        }
      }
      prior.delete(row.path);
      await db.execute("DELETE FROM zotero_collection_sync WHERE path = ?", [row.path]);
    }
  } catch (err) {
    if (!(err instanceof NoWriteAccess)) throw err;
    result.stopped = err.message;
  }
  return result;
}
