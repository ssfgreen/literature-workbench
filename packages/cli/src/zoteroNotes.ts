// `lit zotero push-notes`: copy the owner's note on each paper in the Reading list (table reading_list,
// column note, written by the viewer's Reading list and its focus mode) into Zotero, as a child note
// of the paper's Zotero item, so that it sits with the paper there (and in Zotero's exports, the
// Obsidian import and `lit notes render`).
//
// One Zotero note per paper, tagged LIT_NOTE_TAG and headed READING_NOTE_TITLE. What was last copied
// is kept in table zotero_note_sync (one row per reading list item), so a run only writes the notes
// that changed since:
//   - a new note is created (or, when an earlier run's answer was lost, the tagged note found again);
//   - a changed note is updated, guarded by the Zotero version last seen. A note edited in Zotero since
//     is left alone and reported as `changed_in_zotero`;
//   - a note emptied in the viewer is deleted from Zotero. Taking a paper off the Reading list leaves
//     its note in Zotero: it is still the owner's writing;
//   - a paper with no Zotero item waits as `no_zotero_item` and is copied once it has one.
// Zotero is not read back into reading_list. Writing needs a Zotero key with write access.
import { PATHS } from "./config.ts";
import { readJsonl } from "./store.ts";
import type { Paper, ScreeningDecision } from "@lit-workbench/core/schema";
import { getZoteroHeaders, resolveZoteroUserId, zoteroApiBase } from "./zotero.ts";
import { openDb } from "./db.ts";
import { markdownToHtml } from "./markdownToHtml.ts";
import { LIT_READING_NOTE_TAG } from "./zoteroReading.ts";

/** Tag on every note this command makes, so they can be told apart in Zotero (and when read back). */
export const LIT_NOTE_TAG = LIT_READING_NOTE_TAG;
/** First line of the note, which Zotero shows as its title. */
export const READING_NOTE_TITLE = "Reading note";

export type NoteStatus = "synced" | "no_zotero_item" | "changed_in_zotero" | "failed";

export const CREATE_SYNC_TABLE = `CREATE TABLE IF NOT EXISTS zotero_note_sync (
  item_id        TEXT PRIMARY KEY,
  zotero_key     TEXT,
  zotero_version INTEGER,
  parent_key     TEXT,
  pushed_note    TEXT,
  zotero_status  TEXT,
  synced_at      TEXT,
  attempted_at   TEXT
)`;

export interface NoteSyncRow {
  item_id: string;
  zotero_key: string | null;
  zotero_version: number | null;
  parent_key: string | null;
  pushed_note: string | null;
  zotero_status: string | null;
  synced_at: string | null;
  attempted_at: string | null;
}

/** The note's HTML as Zotero keeps it: a title line, then the note. */
export function noteHtml(markdown: string): string {
  return `<div data-schema-version="9"><h1>${READING_NOTE_TITLE}</h1>\n${markdownToHtml(markdown.trim())}</div>`;
}

/** The text to have in Zotero for a note as the viewer stores it ("" for none). */
export const wantedNote = (note: string | null | undefined): string => (note ?? "").trim();

/** True when what Zotero should hold differs from what was copied last (or the item moved). */
export function needsPush(want: string, parentKey: string | null, prior: NoteSyncRow | undefined): boolean {
  if (!prior) return want !== "";
  if (want === "") return Boolean(prior.zotero_key);
  if (prior.zotero_status !== "synced" || !prior.zotero_key) return true;
  return want !== (prior.pushed_note ?? "") || (parentKey !== null && parentKey !== prior.parent_key);
}

/** Catalogue paper or screening record id -> its Zotero item key. */
export function itemKeys(papers: Paper[], screening: ScreeningDecision[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const s of screening) if (s.zotero_item_key) m.set(s.id, s.zotero_item_key);
  for (const p of papers) if (p.zotero_item_key) m.set(p.id, p.zotero_item_key);
  return m;
}

export interface PushNotesResult {
  checked: number;
  created: number;
  updated: number;
  deleted: number;
  skipped: Partial<Record<NoteStatus | "no_write_access", number>>;
  stopped?: string;
  details: Array<{ item_id: string; outcome: string }>;
}

class NoWriteAccess extends Error {}

async function zoteroWrite(
  method: "POST" | "PATCH" | "DELETE",
  url: string,
  body?: unknown,
  version?: number | null
): Promise<{ status: number; json: any; version: number | null }> {
  const headers: Record<string, string> = { ...getZoteroHeaders(), "Content-Type": "application/json" };
  if (version !== undefined && version !== null) headers["If-Unmodified-Since-Version"] = String(version);
  if (method === "POST") headers["Zotero-Write-Token"] = Array.from({ length: 32 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
  let res: Response | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
    if (res.status !== 429 && res.status < 500) break;
    await new Promise((r) => setTimeout(r, Number(res!.headers.get("Retry-After") || "2") * 1000));
  }
  if (!res) throw new Error("No answer from Zotero");
  if (res.status === 403) throw new NoWriteAccess("The Zotero API key cannot write to the library (HTTP 403). Give it write access at https://www.zotero.org/settings/keys.");
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  const v = Number(res.headers.get("Last-Modified-Version"));
  return { status: res.status, json, version: Number.isFinite(v) && v > 0 ? v : null };
}

export async function runPushNotes(opts: { dryRun?: boolean; item?: string } = {}): Promise<PushNotesResult> {
  const result: PushNotesResult = { checked: 0, created: 0, updated: 0, deleted: 0, skipped: {}, details: [] };
  const skip = (id: string, outcome: NoteStatus | "no_write_access", detail?: string) => {
    result.skipped[outcome] = (result.skipped[outcome] ?? 0) + 1;
    result.details.push({ item_id: id, outcome: detail ? `${outcome}: ${detail}` : outcome });
  };
  const db = openDb();
  await db.execute(CREATE_SYNC_TABLE);
  const listed = await db.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'reading_list'");
  if (!listed.rows.length) return result;

  const notes = await db.execute("SELECT item_id, note FROM reading_list");
  const want = new Map<string, string>(notes.rows.map((r) => [String(r[0]), wantedNote(r[1] as string | null)]));
  const prev = await db.execute(
    "SELECT item_id, zotero_key, zotero_version, parent_key, pushed_note, zotero_status, synced_at, attempted_at FROM zotero_note_sync"
  );
  const prior = new Map<string, NoteSyncRow>(
    prev.rows.map((v) => {
      const row = Object.fromEntries(prev.columns.map((c, i) => [c, v[i]])) as unknown as NoteSyncRow;
      return [row.item_id, row];
    })
  );
  const keys = itemKeys(readJsonl<Paper>(PATHS.papersJsonl), readJsonl<ScreeningDecision>(PATHS.screeningLogJsonl));

  // Notes on the list, and notes copied before whose paper has since left the list (kept in Zotero).
  const todo = [...want]
    .filter(([id]) => !opts.item || id === opts.item)
    .filter(([id, text]) => needsPush(text, keys.get(id) ?? null, prior.get(id)))
    // A paper that left Zotero, or never was in it, is not retried until it has an item.
    .filter(([id, text]) => !(prior.get(id)?.zotero_status === "no_zotero_item" && !keys.get(id) && text === (prior.get(id)?.pushed_note ?? "")));
  result.checked = todo.length;
  if (!todo.length) return result;

  const who = await resolveZoteroUserId();
  const access = who.access as { user?: { write?: boolean } } | undefined;
  if (access?.user && access.user.write === false) {
    result.stopped = "The Zotero API key cannot write to the library. Give it write access at https://www.zotero.org/settings/keys.";
    result.skipped.no_write_access = todo.length;
    return result;
  }
  const base = `${zoteroApiBase()}/users/${who.userId}`;
  const stamp = new Date().toISOString();

  const save = async (id: string, fields: Partial<NoteSyncRow>) => {
    if (opts.dryRun) return;
    const row: NoteSyncRow = {
      item_id: id,
      zotero_key: null,
      zotero_version: null,
      parent_key: null,
      pushed_note: null,
      zotero_status: null,
      synced_at: null,
      ...prior.get(id),
      ...fields,
      attempted_at: stamp,
    };
    await db.execute(
      `INSERT INTO zotero_note_sync (item_id, zotero_key, zotero_version, parent_key, pushed_note, zotero_status, synced_at, attempted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(item_id) DO UPDATE SET zotero_key = excluded.zotero_key, zotero_version = excluded.zotero_version,
         parent_key = excluded.parent_key, pushed_note = excluded.pushed_note, zotero_status = excluded.zotero_status,
         synced_at = excluded.synced_at, attempted_at = excluded.attempted_at`,
      [row.item_id, row.zotero_key, row.zotero_version, row.parent_key, row.pushed_note, row.zotero_status, row.synced_at, row.attempted_at]
    );
    prior.set(id, row);
  };

  /** Notes this command made before under an item: found again instead of made twice. */
  const claimed = new Set([...prior.values()].map((r) => r.zotero_key).filter(Boolean) as string[]);
  const madeBefore = async (parent: string): Promise<{ key: string; version: number } | null> => {
    const got = await fetch(`${base}/items/${parent}/children?itemType=note&tag=${encodeURIComponent(LIT_NOTE_TAG)}&limit=100`, { headers: getZoteroHeaders() });
    if (!got.ok) return null;
    const found = ((await got.json()) as Array<{ key: string; version: number }>).find((it) => !claimed.has(it.key));
    return found ? { key: found.key, version: found.version } : null;
  };
  const currentVersion = async (key: string): Promise<number | null> => {
    const cur = await fetch(`${base}/items/${key}`, { headers: getZoteroHeaders() });
    return cur.ok ? Number(cur.headers.get("Last-Modified-Version")) || null : null;
  };

  try {
    for (const [id, text] of todo) {
      const was = prior.get(id);
      const parent = keys.get(id) ?? null;

      // Emptied in the viewer: remove the copy.
      if (text === "") {
        if (opts.dryRun) {
          result.details.push({ item_id: id, outcome: "would_delete" });
          continue;
        }
        const out = await zoteroWrite("DELETE", `${base}/items/${was!.zotero_key}`, undefined, was!.zotero_version);
        if (out.status === 412) {
          skip(id, "changed_in_zotero", "edited in Zotero since it was copied, so it was not deleted");
          await save(id, { zotero_status: "changed_in_zotero" });
          continue;
        }
        if (out.status !== 204 && out.status !== 404) {
          skip(id, "failed", `delete answered HTTP ${out.status}`);
          continue;
        }
        await save(id, { zotero_key: null, zotero_version: null, pushed_note: "", zotero_status: "synced", synced_at: stamp });
        result.deleted++;
        result.details.push({ item_id: id, outcome: "deleted" });
        continue;
      }

      if (!parent) {
        skip(id, "no_zotero_item");
        await save(id, { zotero_status: "no_zotero_item", pushed_note: text });
        continue;
      }
      if (opts.dryRun) {
        result.details.push({ item_id: id, outcome: was?.zotero_key ? "would_update" : "would_create" });
        continue;
      }

      const html = noteHtml(text);
      let key = was?.zotero_key && was.parent_key === parent ? was.zotero_key : null;
      let version = key ? was!.zotero_version : null;
      if (was?.zotero_key && !key) {
        // The paper is now linked to another Zotero item: the copy moves with it.
        await zoteroWrite("DELETE", `${base}/items/${was.zotero_key}`, undefined, was.zotero_version);
        claimed.delete(was.zotero_key);
      }

      if (key) {
        if (version === null) version = await currentVersion(key);
        const out = await zoteroWrite("PATCH", `${base}/items/${key}`, { note: html }, version);
        if (out.status === 204) {
          result.updated++;
          result.details.push({ item_id: id, outcome: "updated" });
          await save(id, { zotero_version: out.version ?? version, parent_key: parent, pushed_note: text, zotero_status: "synced", synced_at: stamp });
          continue;
        }
        if (out.status === 412) {
          skip(id, "changed_in_zotero", "edited in Zotero since it was copied; left as it is there");
          await save(id, { zotero_status: "changed_in_zotero" });
          continue;
        }
        if (out.status !== 404) {
          skip(id, "failed", `update answered HTTP ${out.status}`);
          await save(id, { zotero_status: "failed" });
          continue;
        }
        // Deleted in Zotero: made again below.
        claimed.delete(key);
        key = null;
      }

      // Made by an earlier run whose answer was lost: take it over.
      const found = await madeBefore(parent);
      let outcome = "created";
      if (found) {
        const out = await zoteroWrite("PATCH", `${base}/items/${found.key}`, { note: html }, found.version);
        if (out.status === 204) {
          key = found.key;
          version = out.version;
          outcome = "found_again";
        }
      }
      if (!key) {
        const out = await zoteroWrite("POST", `${base}/items`, [{ itemType: "note", parentItem: parent, note: html, tags: [{ tag: LIT_NOTE_TAG }] }]);
        const made = out.json?.successful?.["0"];
        key = typeof made?.key === "string" ? made.key : typeof out.json?.success?.["0"] === "string" ? out.json.success["0"] : null;
        version = Number(made?.version) || out.version;
        if (out.status !== 200 || !key) {
          skip(id, "failed", JSON.stringify(out.json?.failed?.["0"] ?? out.status).slice(0, 200));
          await save(id, { zotero_status: "failed" });
          continue;
        }
      }
      claimed.add(key);
      result.created++;
      result.details.push({ item_id: id, outcome });
      await save(id, { zotero_key: key, zotero_version: version, parent_key: parent, pushed_note: text, zotero_status: "synced", synced_at: stamp });
    }
  } catch (err) {
    if (err instanceof NoWriteAccess) {
      result.stopped = err.message;
      result.skipped.no_write_access = (result.skipped.no_write_access ?? 0) + 1;
      return result;
    }
    throw err;
  }
  return result;
}
