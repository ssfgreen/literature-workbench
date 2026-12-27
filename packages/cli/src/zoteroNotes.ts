// `lit zotero push-notes`: copy the owner's note on each paper in the Reading list (table reading_list,
// column note, written by the viewer's Reading list and its focus mode) into Zotero, as a child note
// of the paper's Zotero item, so that it sits with the paper there (and in Zotero's exports, the
// Obsidian import and `lit notes render`).
//
// One Zotero note per paper, tagged LIT_NOTE_TAG and headed READING_NOTE_TITLE. What was last copied
// is kept in table zotero_note_sync (one row per reading list item), so a run only writes the notes
// that changed since:
//   - a new note is created (or, when an earlier run's answer was lost, the tagged note found again);
//   - a changed note is updated, guarded by the Zotero version last seen. When Zotero's version moved
//     but its text is still what was copied, the update goes ahead. `--force` overwrites whatever is there;
//   - a note edited in Zotero is brought back first (pullEdits, and zoteroPull.ts for the rule: the most
//     recent edit wins, for each part of the note by itself), and what is written over is kept. One that
//     cannot be brought back (its part headings were changed, it was emptied, it is too long, it holds an
//     image, a table or a citation, which the viewer cannot, or it is a Learn note) is left alone and reported as `changed_in_zotero`, and not tried again until the note
//     changes in the viewer once more;
//   - a note deleted in Zotero stays in the viewer, and is copied again when it next changes there;
//   - a note emptied in the viewer is deleted from Zotero. Taking a paper off the Reading list leaves
//     its note in Zotero: it is still the owner's writing;
//   - notes written on a project's page (table project_entry_state) go into the same Zotero note as the
//     paper's Reading list note, each under its own heading when there is more than one;
//   - only what the owner wrote is copied: a planning note put there with the list is not (see ownNote);
//   - a paper with no Zotero item waits as `no_zotero_item` and is copied once it has one.
// The notes written in the viewer's Learn view (table learn_notes, one row per lesson step) go the same
// way: the steps of one lesson are put together, each under its heading, into one child note headed
// LEARNING_NOTE_TITLE and tagged LIT_LEARNING_NOTE_TAG, under the Zotero item the viewer found for the
// lesson's paper. Its row in zotero_note_sync is `learn:<lesson id>`. The model's feedback is not copied.
// Writing needs a Zotero key with write access.
import fs from "node:fs";
import path from "node:path";
import { normalizeDoi, normalizeTitle } from "@lit-workbench/core/normalize";
import { PATHS } from "./config.ts";
import { readJsonl } from "./store.ts";
import type { Paper, ScreeningDecision } from "@lit-workbench/core/schema";
import { getZoteroHeaders, linkedEditions, resolveZoteroUserId, zoteroApiBase } from "./zotero.ts";
import { openDb } from "./db.ts";
import { markdownToHtml } from "./markdownToHtml.ts";
import { LIT_READING_NOTE_TAG } from "./zoteroReading.ts";
import { ensureReadingListColumns } from "./readingList.ts";
import { cannotHold, keepOverwritten, keepSource, liveItems, mergeField, noteBody, pulledAt, splitParts, zoteroIsLater } from "./zoteroPull.ts";

/** Tag on every note this command makes, so they can be told apart in Zotero (and when read back). */
export const LIT_NOTE_TAG = LIT_READING_NOTE_TAG;
/** First line of the note, which Zotero shows as its title. */
export const READING_NOTE_TITLE = "Reading note";

/** Tag and title of the one note per lesson made from the Learn view's notes. */
export const LIT_LEARNING_NOTE_TAG = "lit-learning-note";
export const LEARNING_NOTE_TITLE = "Critical reading notes";
const LEARN_PREFIX = "learn:";
const isLearn = (id: string): boolean => id.startsWith(LEARN_PREFIX);
const tagFor = (id: string): string => (isLearn(id) ? LIT_LEARNING_NOTE_TAG : LIT_NOTE_TAG);
const titleFor = (id: string): string => (isLearn(id) ? LEARNING_NOTE_TITLE : READING_NOTE_TITLE);

/** One lesson's step notes as a single note: each step that has a note, in order, under its heading. */
export function compileLearnNote(steps: Array<{ position: number; heading: string | null; note: string | null }>): string {
  return [...steps]
    .sort((a, b) => a.position - b.position)
    .filter((s) => (s.note ?? "").trim())
    .map((s) => `## ${(s.heading ?? "").trim() || `Step ${s.position}`}\n\n${(s.note ?? "").trim()}`)
    .join("\n\n");
}

export interface ProjectEntry {
  id: string;
  title?: string;
  doi?: string;
}

/**
 * Project entry id -> catalogue paper id, for entries whose id is not a paper's (a project can name a
 * work before the catalogue has it, so its id may differ): the paper with the same DOI, else the same title.
 */
export function entryPapers(entries: ProjectEntry[], papers: Array<{ id: string; title?: string | null; doi?: string | null }>): Map<string, string> {
  const ids = new Set(papers.map((p) => p.id));
  const byDoi = new Map<string, string>();
  const byTitle = new Map<string, string>();
  for (const p of papers) {
    const doi = normalizeDoi(p.doi);
    if (doi) byDoi.set(doi, p.id);
    if (p.title) byTitle.set(normalizeTitle(p.title), p.id);
  }
  const out = new Map<string, string>();
  for (const e of entries) {
    if (ids.has(e.id)) continue;
    const paper = byDoi.get(normalizeDoi(e.doi) ?? "") ?? byTitle.get(normalizeTitle(e.title ?? ""));
    if (paper) out.set(e.id, paper);
  }
  return out;
}

/** Every project's entries, from the corpus's projects/*.json. */
function projectEntries(): ProjectEntry[] {
  const dir = path.join(PATHS.repoRoot, "projects");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .flatMap((f) => (JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as { entries?: ProjectEntry[] }).entries ?? []);
}

/** A paper's Reading list note and its notes on project pages as one note (headings only when there are several). */
export function compileReadingNote(listNote: string, projects: Array<{ project: string; note: string }>): string {
  return joinParts([{ heading: "Reading list", note: listNote }, ...projects.map((p) => ({ heading: p.project.toUpperCase(), note: p.note }))]);
}

function joinParts(all: Array<{ heading: string; note: string }>): string {
  const parts = all.map((p) => ({ ...p, note: p.note.trim() })).filter((p) => p.note);
  return parts.length === 1 ? parts[0].note : parts.map((p) => `## ${p.heading}\n\n${p.note}`).join("\n\n");
}

/** One place in the viewer that a reading note is put together from, and how to write it back there. */
interface NotePart {
  /** The place: "list", or the project and its entry. */
  id: string;
  heading: string;
  /** What the owner wrote there. */
  note: string;
  updated_at: string | null;
  /** Write it back, only while it is as it was read. False: it changed meanwhile. */
  write: (note: string, at: string) => Promise<boolean>;
  max: number;
}

/** The longest notes the viewer's API keeps, on the Reading list and on a project page. */
const MAX_LIST_NOTE = 2000;
const MAX_PROJECT_NOTE = 20000;

export type NoteStatus = "synced" | "no_zotero_item" | "changed_in_zotero" | "failed";

export const CREATE_SYNC_TABLE = `CREATE TABLE IF NOT EXISTS zotero_note_sync (
  item_id        TEXT PRIMARY KEY,
  zotero_key     TEXT,
  zotero_version INTEGER,
  parent_key     TEXT,
  pushed_note    TEXT,
  zotero_status  TEXT,
  synced_at      TEXT,
  attempted_at   TEXT,
  refused_note   TEXT,
  parts          TEXT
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
  /** The viewer's note that was not copied because the Zotero copy had been edited (changed_in_zotero). */
  refused_note: string | null;
  /** The parts that pushed_note is made of, in order (JSON of PushedPart[]); null when it was copied before this was kept. */
  parts: string | null;
}

interface PushedPart {
  id: string;
  heading: string;
}

const partList = (parts: NotePart[]): string => JSON.stringify(parts.filter((p) => p.note).map(({ id, heading }): PushedPart => ({ id, heading })));

/** The note's HTML as Zotero keeps it: a title line, then the note. */
export function noteHtml(markdown: string, title: string = READING_NOTE_TITLE): string {
  return `<div data-schema-version="9"><h1>${title}</h1>\n${markdownToHtml(markdown.trim())}</div>`;
}

// How the notes written for the owner when a reading list is planned begin: "[Thesis T4.1 · Read in full] ...",
// "Step 3, reliance anchor (36). ...", "Already in library (SSRN); ...". Each is a single paragraph.
// The notes editor writes "[" as "\[" once a note is edited. Other text in brackets ("[p. 12] ...") is the owner's.
const PLANNING_NOTE = /^(\\?\[(?:[^\]\n]*·[^\]\n]*|T\d[^\]\n]*#\d+|NEEDS ZOTERO PDF|SCREENING CANDIDATE)\\?\]|Step \d+,|Already in library\b)/;

/**
 * The part of a Reading list note that the owner wrote: all of it, or, under a planning note, what
 * follows its paragraph. "" when there is only the planning note.
 */
export function ownNote(note: string | null | undefined): string {
  const text = (note ?? "").trim();
  if (!PLANNING_NOTE.test(text)) return text;
  const [, ...rest] = text.split(/\n/);
  return rest.join("\n").trim();
}

/** True when what Zotero should hold differs from what was copied last (or the item moved). */
export function needsPush(want: string, parentKey: string | null, prior: NoteSyncRow | undefined, force = false): boolean {
  if (!prior) return want !== "";
  // Edited in Zotero: wait for a new note in the viewer (or --force) rather than fail the same way each run.
  if (!force && prior.zotero_status === "changed_in_zotero" && want === (prior.refused_note ?? "")) return false;
  if (want === "") return Boolean(prior.zotero_key);
  if (prior.zotero_status !== "synced" || !prior.zotero_key) return true;
  return want !== (prior.pushed_note ?? "") || (parentKey !== null && parentKey !== prior.parent_key);
}

/** The words of a note, without markup, to tell an edit from a change Zotero made to the HTML alone. */
export function noteText(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

/** Catalogue paper or screening record id -> its Zotero item key. */
export function itemKeys(papers: Paper[], screening: ScreeningDecision[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const s of screening) if (s.zotero_item_key) m.set(s.id, s.zotero_item_key);
  for (const [id, edition] of linkedEditions(papers)) m.set(id, edition.zotero_item_key!);
  for (const p of papers) if (p.zotero_item_key) m.set(p.id, p.zotero_item_key);
  return m;
}

export interface PushNotesResult {
  checked: number;
  created: number;
  updated: number;
  deleted: number;
  /** Notes an earlier run made whose answer was lost, found again by their tag and updated. */
  taken_over: number;
  /** Notes changed here because the owner edited them in Zotero. */
  pulled: number;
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

/** A read from Zotero, with the same timeout and retries as the writes. Null when it could not be had. */
async function zoteroGet(url: string): Promise<{ status: number; json: any; version: number | null } | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, { headers: getZoteroHeaders(), signal: AbortSignal.timeout(60_000) });
    } catch {
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      await new Promise((r) => setTimeout(r, Number(res.headers.get("Retry-After") || "2") * 1000));
      continue;
    }
    let json: any = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }
    const v = Number(res.headers.get("Last-Modified-Version"));
    return { status: res.status, json, version: Number.isFinite(v) && v > 0 ? v : null };
  }
  return null;
}

export async function runPushNotes(opts: { dryRun?: boolean; item?: string; force?: boolean } = {}): Promise<PushNotesResult> {
  const result: PushNotesResult = { checked: 0, created: 0, updated: 0, deleted: 0, taken_over: 0, pulled: 0, skipped: {}, details: [] };
  const skip = (id: string, outcome: NoteStatus | "no_write_access", detail?: string) => {
    result.skipped[outcome] = (result.skipped[outcome] ?? 0) + 1;
    result.details.push({ item_id: id, outcome: detail ? `${outcome}: ${detail}` : outcome });
  };
  const stamp = new Date().toISOString();
  const db = openDb();
  await db.execute(CREATE_SYNC_TABLE);
  const cols = new Set((await db.execute("PRAGMA table_info(zotero_note_sync)")).rows.map((r) => String(r[1])));
  for (const name of ["refused_note", "parts"]) {
    if (cols.has(name)) continue;
    try {
      await db.execute(`ALTER TABLE zotero_note_sync ADD COLUMN ${name} TEXT`);
    } catch (err) {
      if (!/duplicate column/i.test(err instanceof Error ? err.message : String(err))) throw err;
    }
  }
  const tables = new Set(
    (await db.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('reading_list', 'learn_notes', 'project_entry_state')")).rows.map((r) => String(r[0]))
  );
  if (!tables.size) return result;

  const papers = readJsonl<Paper>(PATHS.papersJsonl);
  const screening = readJsonl<ScreeningDecision>(PATHS.screeningLogJsonl);
  const want = new Map<string, string>();
  const partsOf = new Map<string, NotePart[]>();
  if (tables.has("reading_list")) {
    await ensureReadingListColumns(db);
    const notes = await db.execute("SELECT item_id, note, note_updated_at FROM reading_list");
    for (const r of notes.rows) {
      const id = String(r[0]);
      const whole = r[1] as string | null;
      const own = ownNote(whole);
      // A planning note above the owner's stays as it is.
      const above = own ? (whole ?? "").trimEnd().slice(0, -own.length) : `${(whole ?? "").trimEnd()}\n\n`;
      partsOf.set(id, [
        {
          id: "list",
          heading: "Reading list",
          note: own,
          updated_at: r[2] as string | null,
          max: MAX_LIST_NOTE - above.length,
          write: async (note, at) =>
            (await db.execute("UPDATE reading_list SET note = ?, note_updated_at = ? WHERE item_id = ? AND note IS ?", [(above + note).trim() || null, at, id, whole])).affected > 0,
        },
      ]);
    }
  }
  // Rows named list:<list>:<entry> hold only a list's own priority (see sharedState.ts in the viewer).
  // The notes on projects' pages, which are all the owner's (the page's planning text is in its seed).
  if (tables.has("project_entry_state")) {
    if (!(await db.execute("PRAGMA table_info(project_entry_state)")).rows.some((r) => String(r[1]) === "notes_updated_at"))
      await db.execute("ALTER TABLE project_entry_state ADD COLUMN notes_updated_at TEXT").catch((err) => {
        if (!/duplicate column/i.test(err instanceof Error ? err.message : String(err))) throw err;
      });
    const paperOf = entryPapers(projectEntries(), [...screening, ...papers]);
    for (const r of (await db.execute("SELECT entry_id, project_id, notes, notes_rev, COALESCE(notes_updated_at, updated_at) FROM project_entry_state WHERE entry_id NOT LIKE 'list:%' ORDER BY entry_id, project_id")).rows) {
      const id = paperOf.get(String(r[0])) ?? String(r[0]);
      partsOf.set(id, [
        ...(partsOf.get(id) ?? []),
        {
          id: `${r[1]}:${r[0]}`,
          heading: String(r[1]).toUpperCase(),
          note: String(r[2] ?? "").trim(),
          updated_at: r[4] as string | null,
          max: MAX_PROJECT_NOTE,
          // As the viewer writes it: a page open on it sees the new revision, and asks before writing over it.
          write: async (note, at) =>
            (
              await db.execute("UPDATE project_entry_state SET notes = ?, notes_rev = notes_rev + 1, updated_at = ?, notes_updated_at = ? WHERE project_id = ? AND entry_id = ? AND notes_rev = ?", [
                note || null,
                at,
                at,
                r[1],
                r[0],
                r[3],
              ])
            ).affected > 0,
        },
      ]);
    }
  }
  for (const [id, parts] of partsOf) want.set(id, joinParts(parts));
  // The Learn view's notes: one note per lesson, under the Zotero item the viewer found for its paper.
  const lessonKeys = new Map<string, string>();
  if (tables.has("learn_notes")) {
    const rows = await db.execute("SELECT lesson_id, position, heading, note, zotero_item_key FROM learn_notes");
    const byLesson = new Map<string, Array<{ position: number; heading: string | null; note: string | null }>>();
    for (const r of rows.rows) {
      const id = LEARN_PREFIX + String(r[0]);
      if (!byLesson.has(id)) byLesson.set(id, []);
      byLesson.get(id)!.push({ position: Number(r[1]) || 0, heading: r[2] as string | null, note: r[3] as string | null });
      if (/^[A-Z0-9]{8}$/.test(String(r[4] ?? ""))) lessonKeys.set(id, String(r[4]));
    }
    for (const [id, steps] of byLesson) want.set(id, compileLearnNote(steps));
  }
  const prev = await db.execute(
    "SELECT item_id, zotero_key, zotero_version, parent_key, pushed_note, zotero_status, synced_at, attempted_at, refused_note, parts FROM zotero_note_sync"
  );
  const prior = new Map<string, NoteSyncRow>(
    prev.rows.map((v) => {
      const row = Object.fromEntries(prev.columns.map((c, i) => [c, v[i]])) as unknown as NoteSyncRow;
      return [row.item_id, row];
    })
  );
  const keys = itemKeys(papers, screening);
  for (const [id, key] of lessonKeys) keys.set(id, key);

  if (!prior.size && !want.size) return result;
  const who = await resolveZoteroUserId();
  if (!opts.force) await pullEdits();

  // Notes on the list only: a note copied before whose paper has since left the list stays in Zotero.
  const todo = [...want]
    .filter(([id]) => !opts.item || id === opts.item)
    .filter(([id, text]) => needsPush(text, keys.get(id) ?? null, prior.get(id), opts.force))
    // A paper that left Zotero, or never was in it, is not retried until it has an item.
    .filter(([id, text]) => !(prior.get(id)?.zotero_status === "no_zotero_item" && !keys.get(id) && text === (prior.get(id)?.pushed_note ?? "")));
  result.checked = todo.length;
  if (!todo.length) return result;

  const access = who.access as { user?: { write?: boolean } } | undefined;
  if (access?.user && access.user.write === false) {
    result.stopped = "The Zotero API key cannot write to the library. Give it write access at https://www.zotero.org/settings/keys.";
    result.skipped.no_write_access = todo.length;
    return result;
  }
  const base = `${zoteroApiBase()}/users/${who.userId}`;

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
      refused_note: null,
      parts: null,
      ...prior.get(id),
      ...fields,
      attempted_at: stamp,
    };
    await db.execute(
      `INSERT INTO zotero_note_sync (item_id, zotero_key, zotero_version, parent_key, pushed_note, zotero_status, synced_at, attempted_at, refused_note, parts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(item_id) DO UPDATE SET zotero_key = excluded.zotero_key, zotero_version = excluded.zotero_version,
         parent_key = excluded.parent_key, pushed_note = excluded.pushed_note, zotero_status = excluded.zotero_status,
         synced_at = excluded.synced_at, attempted_at = excluded.attempted_at, refused_note = excluded.refused_note,
         parts = excluded.parts`,
      [row.item_id, row.zotero_key, row.zotero_version, row.parent_key, row.pushed_note, row.zotero_status, row.synced_at, row.attempted_at, row.refused_note, row.parts]
    );
    prior.set(id, row);
  };

  /** Notes this command made before under an item: found again instead of made twice. */
  const claimed = new Set([...prior.values()].map((r) => r.zotero_key).filter(Boolean) as string[]);
  const madeBefore = async (parent: string, tag: string): Promise<{ key: string; version: number } | null> => {
    const got = await zoteroGet(`${base}/items/${parent}/children?itemType=note&tag=${encodeURIComponent(tag)}&limit=100`);
    if (!got || got.status !== 200 || !Array.isArray(got.json)) throw new Error(`could not list the item's notes (${got ? `HTTP ${got.status}` : "no answer"})`);
    const found = (got.json as Array<{ key: string; version: number }>).find((it) => !claimed.has(it.key));
    return found ? { key: found.key, version: found.version } : null;
  };
  /** The item as Zotero holds it now: its version and note HTML (null: deleted; throws: could not be read). */
  const current = async (key: string): Promise<{ version: number; html: string } | null> => {
    const got = await zoteroGet(`${base}/items/${key}`);
    if (got?.status === 404) return null;
    const version = got?.version ?? Number(got?.json?.version);
    if (!got || got.status !== 200 || !version) throw new Error(`could not read note ${key} (${got ? `HTTP ${got.status}` : "no answer"})`);
    return { version, html: String(got.json?.data?.note ?? "") };
  };
  /**
   * Write the note over an existing Zotero note, guarded by its version. On a version conflict the
   * note is read again: if its words are still those last copied (Zotero changed only its markup or
   * other fields) or --force is set, the write is retried at the new version.
   */
  const overwrite = async (key: string, version: number | null, html: string, lastCopied: string | null, title: string): Promise<{ status: number; version: number | null }> => {
    let v = version;
    if (v === null) {
      const cur = await current(key);
      if (!cur) return { status: 404, version: null };
      v = cur.version;
    }
    let out = await zoteroWrite("PATCH", `${base}/items/${key}`, { note: html }, v);
    if (out.status === 412) {
      const cur = await current(key);
      if (!cur) return { status: 404, version: null };
      const untouched = lastCopied !== null && !cannotHold(cur.html) && noteText(cur.html) === noteText(noteHtml(lastCopied, title));
      if (!untouched && !opts.force) return { status: 412, version: null };
      if (!untouched) await keepOverwritten(db, "note", key, "zotero", { html: cur.html });
      v = cur.version;
      out = await zoteroWrite("PATCH", `${base}/items/${key}`, { note: html }, v);
    }
    return { status: out.status, version: out.version ?? v };
  };

  try {
    for (const [id, text] of todo) {
      try {
        await pushOne(id, text);
      } catch (err) {
        if (err instanceof NoWriteAccess) throw err;
        // One note that cannot be written must not hold up the others.
        skip(id, "failed", (err instanceof Error ? err.message : String(err)).slice(0, 200));
        if (!opts.dryRun) await save(id, { zotero_status: "failed" });
      }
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

  /** Bring in what the owner changed in Zotero on the notes copied there (most recent edit wins, part by part). */
  async function pullEdits(): Promise<void> {
    const copied = [...prior.values()].filter((r) => r.zotero_key && partsOf.has(r.item_id) && (!opts.item || r.item_id === opts.item));
    const live = await liveItems(who.userId, copied.map((r) => r.zotero_key!), "copied notes");
    for (const row of copied) {
      const item = live.get(row.zotero_key!);
      if (!item || item.data.deleted) continue;
      const id = row.item_id;
      const parts = partsOf.get(id)!;
      if (item.version === row.zotero_version) {
        // Copied before `parts` was kept, and nothing changed since: it is made of what is written now.
        if (!row.parts && row.zotero_status === "synced" && joinParts(parts) === row.pushed_note) {
          row.parts = partList(parts);
          if (!opts.dryRun) await db.execute("UPDATE zotero_note_sync SET parts = ? WHERE item_id = ? AND zotero_version = ?", [row.parts, id, row.zotero_version]);
        }
        continue;
      }
      const leave = (why: string) => void result.details.push({ item_id: id, outcome: `edited in Zotero, but ${why}: not brought in` });
      const title = titleFor(id);
      const html = String(item.data.note ?? "");
      const same = (md: string) => (md ? noteBody(noteHtml(md, title), title) : "");
      const there = noteBody(html, title);
      const base = same(row.pushed_note ?? "");
      // Zotero changed the note's HTML or its other fields, not what it says; or the owner emptied it, which is a deletion.
      if (there === base && !cannotHold(html)) {
        // Taken as seen, or the next copy would be refused for the HTML's sake.
        const seen = { zotero_version: item.version, zotero_status: "synced", refused_note: null };
        if (!opts.dryRun) await db.execute("UPDATE zotero_note_sync SET zotero_version = ?, zotero_status = ?, refused_note = ? WHERE item_id = ?", [seen.zotero_version, seen.zotero_status, seen.refused_note, id]);
        prior.set(id, { ...row, ...seen });
        continue;
      }
      if (!there) continue;
      if (cannotHold(html)) {
        leave("it holds an image, a table or a citation, which the viewer cannot");
        continue;
      }

      // The parts it had when it was last the same on both sides: several, each under its heading, or one.
      let were: PushedPart[] = JSON.parse(row.parts ?? partList(parts));
      // Copied before `parts` was kept: today's parts, if what was copied is made of just those.
      if (!row.parts && (were.length > 1 ? !splitParts(base, were.map((p) => p.heading)) : parts.some((p) => splitParts(base.split(/\n(?=## )/)[0], [p.heading])))) were = [];
      const headings = were.map((p) => p.heading);
      const split = (body: string) => (were.length > 1 ? splitParts(body, headings) : were.length ? [body] : null);
      const thereParts = split(there);
      const baseParts = split(base);
      if (!thereParts || !baseParts) {
        leave("its parts could not be told apart");
        continue;
      }
      const at = (list: string[], p: PushedPart) => list[were.findIndex((w) => w.id === p.id)] ?? "";
      const merged = parts.map((p) => {
        const inZotero = at(thereParts, p);
        return { p, inZotero, ...mergeField(same(p.note), inZotero, at(baseParts, p), zoteroIsLater(item.data.dateModified, p.updated_at)) };
      });
      if (merged.some((m) => m.from === "zotero" && m.value.length > m.p.max)) {
        leave("it is longer than the viewer keeps");
        continue;
      }
      // A part whose place in the viewer is gone (taken off the Reading list) leaves the note at the next copy.
      for (const [i, w] of were.entries())
        if (!parts.some((p) => p.id === w.id) && thereParts[i] !== baseParts[i] && !opts.dryRun)
          await keepOverwritten(db, "note", id, "zotero", { part: w.heading, note: thereParts[i], date_modified: item.data.dateModified });
      let pulled = false;
      let raced = false;
      for (const { p, inZotero, from, conflict, value } of merged) {
        if ((from === "zotero" || (from === "viewer" && conflict)) && !opts.dryRun)
          await keepOverwritten(db, "note", id, "zotero", { part: p.heading, note: inZotero, date_modified: item.data.dateModified });
        if (from !== "zotero") continue;
        const note = keepSource(value, p.note, same);
        if (!opts.dryRun) {
          await keepOverwritten(db, "note", id, "viewer", { part: p.heading, note: p.note, updated_at: p.updated_at });
          if (!(await p.write(note, pulledAt(item.data.dateModified, p.updated_at)))) {
            raced = true;
            continue;
          }
        }
        p.note = note;
        pulled = true;
      }
      const now = joinParts(parts);
      want.set(id, now);
      // A part edited in the viewer just now: the next run compares again, from the same starting point.
      if (raced) continue;
      // In step, or else what Zotero holds, so that the note is copied there below.
      const inStep = same(now) === there;
      const next = { zotero_version: item.version, pushed_note: inStep ? now : there, parts: inStep ? partList(parts) : JSON.stringify(were), zotero_status: "synced", refused_note: null };
      if (!opts.dryRun) {
        const names = Object.keys(next) as Array<keyof typeof next>;
        await db.execute(`UPDATE zotero_note_sync SET ${names.map((n) => `${n} = ?`).join(", ")} WHERE item_id = ?`, [...names.map((n) => next[n]), id]);
      }
      prior.set(id, { ...row, ...next });
      if (!pulled) continue;
      result.pulled++;
      result.details.push({ item_id: id, outcome: opts.dryRun ? "would be updated from Zotero" : "updated from Zotero" });
    }
  }

  async function pushOne(id: string, text: string): Promise<void> {
    const was = prior.get(id);
    const parent = keys.get(id) ?? null;
    const refused = (detail: string) => {
      skip(id, "changed_in_zotero", detail);
      return save(id, { zotero_status: "changed_in_zotero", refused_note: text });
    };

    // Emptied in the viewer: remove the copy, unless its words were edited in Zotero.
    if (text === "") {
      if (opts.dryRun) {
        result.details.push({ item_id: id, outcome: "would_delete" });
        return;
      }
      const key = was!.zotero_key!;
      let out = await zoteroWrite("DELETE", `${base}/items/${key}`, undefined, was!.zotero_version);
      if (out.status === 412) {
        const cur = await current(key);
        const edited = cur && (cannotHold(cur.html) || noteText(cur.html) !== noteText(noteHtml(was!.pushed_note ?? "", titleFor(id))));
        if (edited && opts.force) await keepOverwritten(db, "note", id, "zotero", { html: cur.html });
        if (edited && !opts.force) {
          await refused("edited in Zotero since it was copied, so it was not deleted");
          return;
        }
        out = cur ? await zoteroWrite("DELETE", `${base}/items/${key}`, undefined, cur.version) : { status: 404, json: null, version: null };
      }
      if (out.status !== 204 && out.status !== 404) {
        skip(id, "failed", `delete answered HTTP ${out.status}`);
        await save(id, { zotero_status: "failed" });
        return;
      }
      claimed.delete(key);
      await save(id, { zotero_key: null, zotero_version: null, pushed_note: "", zotero_status: "synced", synced_at: stamp, refused_note: null });
      result.deleted++;
      result.details.push({ item_id: id, outcome: "deleted" });
      return;
    }

    if (!parent) {
      skip(id, "no_zotero_item");
      await save(id, { zotero_status: "no_zotero_item", ...(was?.zotero_key ? {} : { pushed_note: text }) });
      return;
    }
    if (opts.dryRun) {
      result.details.push({ item_id: id, outcome: was?.zotero_key ? "would_update" : "would_create" });
      return;
    }

    const html = noteHtml(text, titleFor(id));
    const done = (key: string, version: number | null, outcome: "created" | "updated" | "found_again") => {
      claimed.add(key);
      if (outcome === "created") result.created++;
      else if (outcome === "updated") result.updated++;
      else result.taken_over++;
      result.details.push({ item_id: id, outcome });
      return save(id, { zotero_key: key, zotero_version: version, parent_key: parent, pushed_note: text, parts: partsOf.has(id) ? partList(partsOf.get(id)!) : null, zotero_status: "synced", synced_at: stamp, refused_note: null });
    };

    let key = was?.zotero_key && was.parent_key === parent ? was.zotero_key : null;
    if (was?.zotero_key && !key) {
      // The paper is now linked to another Zotero item: the copy moves with it.
      await zoteroWrite("DELETE", `${base}/items/${was.zotero_key}`, undefined, was.zotero_version);
      claimed.delete(was.zotero_key);
    }

    if (key) {
      const out = await overwrite(key, was!.zotero_version, html, was!.pushed_note, titleFor(id));
      if (out.status === 204) return done(key, out.version, "updated");
      if (out.status === 412) return refused("edited in Zotero since it was copied; left as it is there");
      if (out.status !== 404) {
        skip(id, "failed", `update answered HTTP ${out.status}`);
        await save(id, { zotero_status: "failed" });
        return;
      }
      // Deleted in Zotero: made again below.
      claimed.delete(key);
      key = null;
    }

    // Made by an earlier run whose answer was lost: take it over rather than make a second one.
    const found = await madeBefore(parent, tagFor(id));
    if (found) {
      const out = await overwrite(found.key, found.version, html, null, titleFor(id));
      if (out.status === 204) return done(found.key, out.version, "found_again");
      claimed.add(found.key);
      if (out.status === 412) return refused(`a reading note already under the item (${found.key}) was edited in Zotero; left as it is there`);
      skip(id, "failed", `the reading note already under the item answered HTTP ${out.status}`);
      await save(id, { zotero_status: "failed" });
      return;
    }

    const out = await zoteroWrite("POST", `${base}/items`, [{ itemType: "note", parentItem: parent, note: html, tags: [{ tag: tagFor(id) }] }]);
    const made = out.json?.successful?.["0"];
    const madeKey = typeof made?.key === "string" ? made.key : typeof out.json?.success?.["0"] === "string" ? out.json.success["0"] : null;
    if (out.status !== 200 || !madeKey) {
      skip(id, "failed", JSON.stringify(out.json?.failed?.["0"] ?? out.status).slice(0, 200));
      await save(id, { zotero_status: "failed" });
      return;
    }
    await done(madeKey, Number(made?.version) || out.version, "created");
  }
}
