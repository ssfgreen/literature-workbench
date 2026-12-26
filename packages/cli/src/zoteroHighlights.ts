// `lit zotero push-highlights`: copy the highlights the owner makes on abstracts in the viewer (table
// abstract_highlights, written by literature-review's /api/abstract-highlights) into Zotero, as real
// highlight annotations on each paper's PDF, so that they travel with Zotero's own annotations (the
// Obsidian import, Zotero's exports, `lit zotero sync`).
//
// For each highlight changed since it was last pushed (updated_at later than zotero_synced_at):
//   1. find the paper's PDF attachment (papers.jsonl, else the screening log: zotero_pdf_key); none, or
//      one marked as a different work, leaves the highlight as `no_pdf` / `wrong_pdf` and it is tried
//      again on the next run;
//   2. get the PDF (Zotero Desktop's local copy, else Zotero's cloud storage) and find the quote in it
//      with python/locate_quotes.py (word by word, nearest the abstract's page first). A quote that is
//      not there is `not_found` and is not tried again until the highlight changes;
//   3. where it overlaps a highlight the owner made in Zotero, keep the most recent of the two (see
//      settleOverlaps): an older one in Zotero is removed once the newer is there, with its comment
//      carried over and a copy kept in table zotero_replaced; a newer one stays, and this highlight is
//      `covered`. The same goes for highlights made on two records of one work (its screening record and
//      the catalogue paper: see supersededCopies). One that already says the same (see coveredBy) stays too, whatever its date;
//   4. create the annotation (tag LIT_TAG) or update the one made before, with Zotero's colour, the
//      comment and the position; a highlight removed in the viewer (deleted_at, kept as a tombstone
//      while it has a Zotero key) is deleted from Zotero and then from the table.
// What Zotero answers is written back with compare and set on updated_at, so an edit made in the
// viewer while this runs stays pending for the next run.
//
// First of all, what the owner changed in Zotero on these annotations is brought in (pullEdits, and
// zoteroPull.ts for the rule: the most recent edit wins): a new colour or comment goes into the row, and a
// highlight deleted in Zotero is deleted here, with a copy kept. One changed in Zotero in the moment between
// that and the write is reported as `changed_in_zotero` (HTTP 412) and settled by the next run. Writing needs a Zotero key with write access; with a
// read-only key the run stops at the first write and reports `no_write_access`.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PATHS, loadEnv } from "./config.ts";
import { readJsonl } from "./store.ts";
import { hasWrongPdf, type Paper, type ScreeningDecision } from "@lit-workbench/core/schema";
import { downloadZoteroPdf, fetchAllZoteroParallel, getZoteroHeaders, linkedEditions, resolveZoteroUserId, zoteroApiBase } from "./zotero.ts";
import { findLocalZoteroPdf } from "./zoteroIngest.ts";
import { LIT_ABSTRACT_TAG, abstractPageIndex } from "./zoteroReading.ts";
import { openDb, type SqlValue } from "./db.ts";
import { cleanComment, keepOverwritten, liveItems, mergeHighlight, parsePushed, pulledAt, shareText, zoteroIsLater } from "./zoteroPull.ts";
import { ZOTERO_HEX, colourClassOf, type ColourClass } from "@lit-workbench/core/highlights";

/** Tag on every annotation this command makes, so they can be told apart in Zotero. */
export const LIT_TAG = LIT_ABSTRACT_TAG;

export { ZOTERO_HEX };

export type ZoteroStatus = "synced" | "covered" | "no_pdf" | "wrong_pdf" | "pdf_unavailable" | "not_found" | "changed_in_zotero" | "failed";

export interface HighlightRow {
  id: string;
  paper_id: string;
  start: number;
  end: number;
  quote: string;
  colour: string;
  comment: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  zotero_key: string | null;
  zotero_version: number | null;
  zotero_status: string | null;
  zotero_synced_at: string | null;
  /** The JSON position last written to Zotero, so an unchanged range is not searched for again. */
  zotero_position: string | null;
  zotero_pdf_key: string | null;
  zotero_attempted_at: string | null;
  /** The comment of this highlight that was moved to a newer one, so that it is moved once only. */
  comment_moved: string | null;
  /** The colour and comment that this row and Zotero last had in common (JSON). */
  zotero_pushed: string | null;
}

export interface Located {
  id: string;
  found: boolean;
  reason?: string;
  page_index?: number;
  page_label?: string;
  rects?: number[][];
  sort_index?: string;
  score?: number;
}

/** Columns the CLI adds to the viewer's table (it may also be the first to create it). */
export const CREATE_TABLE = `CREATE TABLE IF NOT EXISTS abstract_highlights (
  id         TEXT PRIMARY KEY,
  paper_id   TEXT NOT NULL,
  start      INTEGER NOT NULL,
  "end"      INTEGER NOT NULL,
  quote      TEXT NOT NULL,
  colour     TEXT NOT NULL,
  comment    TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`;
export const SYNC_COLUMNS: Array<[string, string]> = [
  ["deleted_at", "TEXT"],
  ["zotero_key", "TEXT"],
  ["zotero_version", "INTEGER"],
  ["zotero_status", "TEXT"],
  ["zotero_synced_at", "TEXT"],
  ["zotero_position", "TEXT"],
  ["zotero_pdf_key", "TEXT"],
  ["zotero_attempted_at", "TEXT"],
  ["comment_moved", "TEXT"],
  ["zotero_pushed", "TEXT"],
];

/** True when the row has something to push: a tombstone, or a change since the last push. */
export function needsPush(r: Pick<HighlightRow, "deleted_at" | "updated_at" | "zotero_synced_at">): boolean {
  if (r.deleted_at) return true;
  return !r.zotero_synced_at || r.updated_at > r.zotero_synced_at;
}

/** An annotation on the PDF as Zotero lists it. */
export interface PdfAnnotation {
  key: string;
  version: number;
  data: {
    dateModified?: string;
    annotationType?: string;
    annotationText?: string;
    annotationComment?: string;
    annotationColor?: string;
    annotationPageLabel?: string;
    annotationPosition?: string;
    tags?: Array<{ tag: string }>;
  };
}

/** Text as its words alone, with a space at each end so that only whole words match. */
const words = (s: string | null | undefined) => ` ${(s ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
const squash = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
const isOurs = (a: PdfAnnotation) => Boolean(a.data.tags?.some((t) => t.tag === LIT_TAG));

/**
 * The owner's own Zotero highlight that already says all this one does: the same colour (colours carry
 * meaning), text that holds all of its text, and no comment here that is missing there. Anything less
 * is copied beside it, so that neither side's colour or comment is lost.
 */
export function coveredBy(r: Pick<HighlightRow, "quote" | "colour" | "comment">, annotations: PdfAnnotation[]): PdfAnnotation | null {
  const quote = words(r.quote);
  const comment = squash(r.comment);
  return (
    annotations.find(
      (a) =>
        !isOurs(a) &&
        (a.data.annotationType === "highlight" || a.data.annotationType === "underline") &&
        colourClassOf(a.data.annotationColor) === r.colour &&
        words(a.data.annotationText).includes(quote) &&
        (!comment || squash(a.data.annotationComment) === comment)
    ) ?? null
  );
}

export interface Position {
  pageIndex: number;
  rects: number[][];
}

function parsePosition(raw: string | null | undefined): Position | null {
  try {
    const p = JSON.parse(raw ?? "") as Position;
    return Number.isInteger(p.pageIndex) && Array.isArray(p.rects) ? p : null;
  } catch {
    return null;
  }
}

/** How much text (in points of line width) two highlights share; 0 when they only touch. */
export function overlapOf(a: Position | null, b: Position | null): number {
  if (!a || !b || a.pageIndex !== b.pageIndex) return 0;
  let shared = 0;
  for (const p of a.rects) {
    for (const q of b.rects) {
      const width = Math.min(p[2], q[2]) - Math.max(p[0], q[0]);
      const height = Math.min(p[3], q[3]) - Math.max(p[1], q[1]);
      if (width > 3 && height > 0.5 * Math.min(p[3] - p[1], q[3] - q[1])) shared += width;
    }
  }
  return shared;
}

export interface Placed {
  row: HighlightRow;
  position: Position;
}

/**
 * Where the viewer's highlights and the owner's Zotero ones overlap, which are kept. A Zotero highlight
 * stays when it covers every highlight on it (coveredBy) or is newer than all of them; otherwise it is
 * replaced by them. `covered` holds the ids of the highlights that a kept one stands for.
 */
export function settleOverlaps(placed: Placed[], annotations: PdfAnnotation[]): { covered: Set<string>; replaced: Array<{ annotation: PdfAnnotation; by: HighlightRow[] }> } {
  const covered = new Set<string>();
  const replaced: Array<{ annotation: PdfAnnotation; by: HighlightRow[] }> = [];
  for (const a of annotations) {
    if (isOurs(a) || (a.data.annotationType !== "highlight" && a.data.annotationType !== "underline")) continue;
    const at = parsePosition(a.data.annotationPosition);
    const by = placed
      .map((p) => ({ row: p.row, shared: overlapOf(p.position, at) }))
      .filter((p) => p.shared > 0)
      .sort((x, y) => y.shared - x.shared)
      .map((p) => p.row);
    if (!by.length) continue;
    const modified = Date.parse(a.data.dateModified ?? "");
    const newerHere = by.some((r) => Date.parse(r.updated_at) > modified);
    if (!newerHere || by.every((r) => coveredBy(r, [a]))) for (const r of by) covered.add(r.id);
    else replaced.push({ annotation: a, by });
  }
  // A highlight that a kept one stands for is not copied, so it cannot take another's place.
  return { covered, replaced: replaced.filter((x) => x.by.every((r) => !covered.has(r.id))) };
}

const isNewer = (a: HighlightRow, b: HighlightRow) =>
  // A change made to many at once (a new set of colours, say) leaves equal times: then the one made last.
  a.updated_at === b.updated_at ? a.created_at > b.created_at : a.updated_at > b.updated_at;

/**
 * A work can be highlighted twice in the viewer: as a screening record, then as a catalogue paper. Both
 * go to one PDF, so where they overlap only the most recent is wanted. Maps each older highlight to the
 * newer one, on the other record, that shares most text with it.
 */
export function supersededCopies(placed: Placed[]): Map<string, HighlightRow> {
  const out = new Map<string, HighlightRow>();
  for (const old of placed) {
    const newer = placed
      .filter((p) => p.row.paper_id !== old.row.paper_id && isNewer(p.row, old.row))
      .map((p) => ({ row: p.row, shared: overlapOf(p.position, old.position) }))
      .filter((p) => p.shared > 0)
      .sort((a, b) => b.shared - a.shared)[0];
    if (newer) out.set(old.row.id, newer.row);
  }
  return out;
}

/**
 * Zotero annotations removed because a newer highlight took their place, as they were, so they can be made
 * again. A row is written, as pending, before anything is changed, so that a run cut short is finished by the next.
 */
export const CREATE_REPLACED_TABLE = `CREATE TABLE IF NOT EXISTS zotero_replaced (
  key         TEXT PRIMARY KEY,
  paper_id    TEXT NOT NULL,
  data        TEXT NOT NULL,
  replaced_by TEXT NOT NULL,
  replaced_at TEXT NOT NULL,
  pending     INTEGER NOT NULL DEFAULT 0
)`;

/** The page label Zotero itself gave this page (a journal's page number, say), from an annotation the owner made on it. */
export function pageLabelFrom(annotations: PdfAnnotation[], pageIndex: number): string | null {
  for (const a of annotations) {
    if (isOurs(a) || !a.data.annotationPageLabel) continue;
    try {
      if (JSON.parse(a.data.annotationPosition ?? "").pageIndex === pageIndex) return a.data.annotationPageLabel;
    } catch {
      // No readable position: not a guide to the page.
    }
  }
  return null;
}

/** The Zotero item for a located highlight (a new one, or the fields of an update). */
export function annotationItem(r: Pick<HighlightRow, "quote" | "colour" | "comment">, loc: Located, pdfKey: string): Record<string, unknown> {
  return {
    itemType: "annotation",
    parentItem: pdfKey,
    annotationType: "highlight",
    annotationText: r.quote.replace(/\s+/g, " ").trim(),
    annotationComment: r.comment ?? "",
    annotationColor: ZOTERO_HEX[r.colour as ColourClass] ?? ZOTERO_HEX.yellow,
    annotationPageLabel: loc.page_label ?? String((loc.page_index ?? 0) + 1),
    annotationSortIndex: loc.sort_index,
    annotationPosition: positionOf(loc),
    tags: [{ tag: LIT_TAG }],
  };
}

export function positionOf(loc: Located): string {
  return JSON.stringify({ pageIndex: loc.page_index ?? 0, rects: loc.rects ?? [] });
}

/** Paper or screening record id -> its PDF attachment key, and whether that PDF is marked as another work. */
export function pdfKeys(papers: Paper[], screening: ScreeningDecision[]): Map<string, { key: string; wrong: boolean; paper?: Paper }> {
  const m = new Map<string, { key: string; wrong: boolean; paper?: Paper }>();
  for (const s of screening) if (s.zotero_pdf_key) m.set(s.id, { key: s.zotero_pdf_key, wrong: false });
  for (const [id, p] of linkedEditions(papers)) if (p.zotero_pdf_key) m.set(id, { key: p.zotero_pdf_key, wrong: hasWrongPdf(p), paper: p });
  for (const p of papers) if (p.zotero_pdf_key) m.set(p.id, { key: p.zotero_pdf_key, wrong: hasWrongPdf(p), paper: p });
  return m;
}

export interface PushResult {
  checked: number;
  created: number;
  updated: number;
  deleted: number;
  /** The owner's older Zotero highlights that newer ones took the place of. */
  replaced: number;
  /** Highlights changed here because the owner edited or deleted them in Zotero. */
  pulled: number;
  /** Highlights left as they are, by reason. */
  skipped: Partial<Record<ZoteroStatus | "no_write_access", number>>;
  /** Set when the Zotero key cannot write: nothing more was tried. */
  stopped?: string;
  /** Highlights left for the next run by --time-budget-min. */
  out_of_time?: number;
  details: Array<{ id: string; paper_id: string; outcome: string; page?: string }>;
}

interface PushOptions {
  dryRun?: boolean;
  paper?: string;
  /** Start no new paper after this many minutes (what is left waits for the next run). */
  timeBudgetMin?: number;
}

const LOCATOR = () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const monorepoPath = path.resolve(dir, "../../../python/locate_quotes.py");
  if (fs.existsSync(monorepoPath)) return monorepoPath;
  const pkgPath = path.resolve(dir, "../python/locate_quotes.py");
  if (fs.existsSync(pkgPath)) return pkgPath;
  return monorepoPath;
};

function locate(pdf: string, quotes: Array<{ id: string; quote: string; near_page: number; occurrence: number }>): Located[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lit-locate-"));
  try {
    const req = path.join(dir, "request.json");
    fs.writeFileSync(req, JSON.stringify({ pdf, quotes }), "utf8");
    // LIT_QUOTE_LOCATOR replaces the script (tests use a stub that needs no Python).
    const custom = process.env.LIT_QUOTE_LOCATOR?.trim().split(/\s+/);
    const [cmd, ...args] = custom?.length ? [...custom, req] : ["uv", "run", "--quiet", LOCATOR(), req];
    const res = spawnSync(cmd, args, { encoding: "utf8", timeout: 5 * 60_000, maxBuffer: 64 * 1024 * 1024 });
    if (res.status !== 0) throw new Error(`locate_quotes.py failed: ${(res.stderr || res.error?.message || "").slice(-400)}`);
    return JSON.parse(res.stdout) as Located[];
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
  if (method === "POST") headers["Zotero-Write-Token"] = cryptoToken();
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

function cryptoToken(): string {
  return Array.from({ length: 32 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
}

/** Which occurrence of `quote` in `abstract` the range [start, end) is, counting from 0 (0 when unknown). */
export function occurrenceOf(abstract: string | undefined | null, quote: string, start: number): number {
  if (!abstract || abstract.slice(start, start + quote.length) !== quote) return 0;
  let n = 0;
  for (let i = abstract.indexOf(quote); i !== -1 && i < start; i = abstract.indexOf(quote, i + quote.length)) n++;
  return n;
}

/** The longest comment the viewer's API accepts. */
const MAX_COMMENT = 4000;

/** Hours a highlight whose PDF could not be had waits before it is tried again. */
export const RETRY_UNAVAILABLE_HOURS = 24;

export async function runPushHighlights(opts: PushOptions = {}): Promise<PushResult> {
  const result: PushResult = { checked: 0, created: 0, updated: 0, deleted: 0, replaced: 0, pulled: 0, skipped: {}, details: [] };
  const started = Date.now();
  const skip = (r: HighlightRow, outcome: ZoteroStatus | "no_write_access", detail?: string) => {
    result.skipped[outcome] = (result.skipped[outcome] ?? 0) + 1;
    result.details.push({ id: r.id, paper_id: r.paper_id, outcome: detail ? `${outcome}: ${detail}` : outcome });
  };
  const db = openDb();
  await db.execute(CREATE_TABLE);
  await db.execute(CREATE_REPLACED_TABLE);
  if (!(await db.execute("PRAGMA table_info(zotero_replaced)")).rows.some((r) => String(r[1]) === "pending"))
    await db.execute("ALTER TABLE zotero_replaced ADD COLUMN pending INTEGER NOT NULL DEFAULT 0").catch((err) => {
      if (!/duplicate column/i.test(err instanceof Error ? err.message : String(err))) throw err;
    });
  const unfinished = new Set<string>();
  for (const r of (await db.execute("SELECT replaced_by FROM zotero_replaced WHERE pending = 1")).rows) for (const id of JSON.parse(String(r[0])) as string[]) unfinished.add(id);
  const cols = new Set((await db.execute("PRAGMA table_info(abstract_highlights)")).rows.map((r) => String(r[1])));
  for (const [name, type] of SYNC_COLUMNS) {
    if (cols.has(name)) continue;
    try {
      await db.execute(`ALTER TABLE abstract_highlights ADD COLUMN ${name} ${type}`);
    } catch (err) {
      // The viewer may have added it a moment ago.
      if (!/duplicate column/i.test(err instanceof Error ? err.message : String(err))) throw err;
    }
  }

  const res = await db.execute(
    `SELECT id, paper_id, start, "end", quote, colour, comment, created_at, updated_at, deleted_at, zotero_key, zotero_version,
            zotero_status, zotero_synced_at, zotero_position, zotero_pdf_key, zotero_attempted_at, comment_moved, zotero_pushed
       FROM abstract_highlights ORDER BY paper_id, start`
  );
  let rows: HighlightRow[] = res.rows.map((v) => Object.fromEntries(res.columns.map((c, i) => [c, v[i]])) as unknown as HighlightRow);
  // One that Zotero refused waits for an edit, as any other does.
  for (const r of rows) if (!r.zotero_key && r.zotero_status === "failed" && !needsPush(r)) unfinished.delete(r.id);
  const papers = readJsonl<Paper>(PATHS.papersJsonl);
  const screening = readJsonl<ScreeningDecision>(PATHS.screeningLogJsonl);
  const keys = pdfKeys(papers, screening);
  const abstracts = new Map<string, string>();
  for (const s of screening) if (s.abstract) abstracts.set(s.id, s.abstract);
  for (const p of papers) if (p.abstract) abstracts.set(p.id, p.abstract);
  /** Records of one work share a PDF, and are handled together. */
  const groupOf = (paperId: string) => keys.get(paperId)?.key ?? paperId;
  const inScope = (r: HighlightRow) => !opts.paper || r.paper_id === opts.paper || groupOf(r.paper_id) === groupOf(opts.paper);
  if (!rows.some(inScope)) return result;
  const who = await resolveZoteroUserId();
  await pullEdits();
  const now = Date.now();
  const waiting = (r: HighlightRow) =>
    r.zotero_status === "pdf_unavailable" && r.zotero_attempted_at && now - Date.parse(r.zotero_attempted_at) < RETRY_UNAVAILABLE_HOURS * 3600_000;
  // Changed since the last push, removed, or on a PDF the paper no longer has.
  const todo = rows.filter(
    (r) =>
      inScope(r) &&
      (needsPush(r) || r.zotero_status === "covered" || unfinished.has(r.id) || Boolean(r.zotero_key && r.zotero_pdf_key && keys.get(r.paper_id)?.key !== r.zotero_pdf_key)) &&
      // A PDF that could not be had is tried again once a day, or at once after an edit.
      !(waiting(r) && !r.deleted_at && r.updated_at <= (r.zotero_attempted_at ?? ""))
  );
  result.checked = todo.length;
  if (!todo.length) return result;

  const access = who.access as { user?: { write?: boolean } } | undefined;
  if (access?.user && access.user.write === false) {
    result.stopped = "The Zotero API key cannot write to the library. Give it write access at https://www.zotero.org/settings/keys.";
    result.skipped.no_write_access = todo.length;
    return result;
  }
  const base = `${zoteroApiBase()}/users/${who.userId}`;
  const { zoteroDataDir } = loadEnv();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lit-highlights-"));
  const stamp = new Date().toISOString();

  /** What Zotero now holds is always kept; status and "pushed" only while the row is as it was read. */
  const record = async (r: HighlightRow, zotero: Record<string, SqlValue>, status: string | null): Promise<boolean> => {
    if (opts.dryRun) return true;
    const names = Object.keys(zotero);
    if (names.length) await db.execute(`UPDATE abstract_highlights SET ${names.map((n) => `${n} = ?`).join(", ")} WHERE id = ?`, [...names.map((n) => zotero[n]), r.id]);
    const out = await db.execute(
      "UPDATE abstract_highlights SET zotero_status = ?, zotero_synced_at = ?, zotero_attempted_at = ? WHERE id = ? AND updated_at = ? AND deleted_at IS NULL",
      [status, r.updated_at, stamp, r.id, r.updated_at]
    );
    return out.affected > 0;
  };
  /** A status that does not count as pushed: tried again on a later run. */
  const note = async (r: HighlightRow, status: ZoteroStatus) => {
    if (!opts.dryRun) await db.execute(
        "UPDATE abstract_highlights SET zotero_status = ?, zotero_attempted_at = ?, zotero_synced_at = CASE WHEN zotero_key IS NULL THEN NULL ELSE zotero_synced_at END WHERE id = ?",
        [status, stamp, r.id]
      );
  };

  /** Every annotation on a PDF, the owner's and those this command made. Read once per PDF. */
  const onPdf = new Map<string, PdfAnnotation[]>();
  const annotationsOn = async (pdfKey: string): Promise<PdfAnnotation[]> => {
    if (!onPdf.has(pdfKey)) {
      const { items } = await fetchAllZoteroParallel<PdfAnnotation>(`${base}/items/${pdfKey}/children?itemType=annotation`, `annotations on ${pdfKey}`);
      onPdf.set(pdfKey, items);
    }
    return onPdf.get(pdfKey)!;
  };
  const claimed = new Set(rows.map((r) => r.zotero_key).filter(Boolean) as string[]);

  try {
    // Removals first: they need no PDF.
    for (const r of todo.filter((x) => x.deleted_at)) {
      if (opts.dryRun) {
        result.details.push({ id: r.id, paper_id: r.paper_id, outcome: "would_delete" });
        continue;
      }
      if (r.zotero_key) {
        let out = await zoteroWrite("DELETE", `${base}/items/${r.zotero_key}`, undefined, r.zotero_version);
        if (out.status === 412 || out.status === 428) {
          // Changed in Zotero since: it was removed in the viewer, so remove it anyway at its current version.
          const cur = await fetch(`${base}/items/${r.zotero_key}`, { headers: getZoteroHeaders() });
          const v = Number(cur.headers.get("Last-Modified-Version"));
          out = cur.ok ? await zoteroWrite("DELETE", `${base}/items/${r.zotero_key}`, undefined, v) : { status: cur.status, json: null, version: null };
        }
        if (out.status !== 204 && out.status !== 404) {
          skip(r, "failed", `delete answered HTTP ${out.status}`);
          continue;
        }
      }
      // Only while it is still the tombstone that was read: brought back in the meantime, it keeps its
      // row but loses the annotation just deleted, and is made again on the next run.
      const gone = await db.execute("DELETE FROM abstract_highlights WHERE id = ? AND updated_at = ? AND deleted_at IS NOT NULL", [r.id, r.updated_at]);
      if (!gone.affected) await db.execute("UPDATE abstract_highlights SET zotero_key = NULL, zotero_version = NULL, zotero_position = NULL, zotero_pdf_key = NULL, zotero_status = NULL, zotero_pushed = NULL WHERE id = ?", [r.id]);
      result.deleted++;
      result.details.push({ id: r.id, paper_id: r.paper_id, outcome: "deleted" });
    }

    // The rest, one PDF at a time.
    const byPaper = new Map<string, HighlightRow[]>();
    for (const r of todo.filter((x) => !x.deleted_at)) byPaper.set(groupOf(r.paper_id), [...(byPaper.get(groupOf(r.paper_id)) ?? []), r]);

    for (const [group, list] of byPaper) {
      if (opts.timeBudgetMin && Date.now() - started > opts.timeBudgetMin * 60_000) {
        result.out_of_time = (result.out_of_time ?? 0) + list.length;
        continue;
      }
      try {
        await pushPaper(group, list);
      } catch (err) {
        if (err instanceof NoWriteAccess) throw err;
        // One bad PDF must not hold up the others: record it and go on.
        const why = err instanceof Error ? err.message : String(err);
        for (const r of list) {
          skip(r, "failed", why.slice(0, 200));
          // One that is in Zotero as it stands stays so, whatever failed after it.
          if (!r.zotero_key || needsPush(r)) await note(r, "failed");
        }
      }
    }
  } catch (err) {
    if (err instanceof NoWriteAccess) {
      result.stopped = err.message;
      result.skipped.no_write_access = (result.skipped.no_write_access ?? 0) + 1;
      return result;
    }
    throw err;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return result;

  /** Bring in what the owner changed in Zotero on the highlights copied there (most recent edit wins). */
  async function pullEdits() {
    const copied = rows.filter((r) => r.zotero_key && inScope(r));
    const live = await liveItems(who.userId, copied.map((r) => r.zotero_key!), "copied highlights");
    const gone = (key: string) => !live.has(key) || Boolean(live.get(key)!.data.deleted);
    // A PDF that was itself deleted or replaced takes its annotations with it: that is not the owner deleting them.
    const missing = copied.filter((r) => gone(r.zotero_key!));
    const pdfs = await liveItems(who.userId, [...new Set(missing.map((r) => r.zotero_pdf_key).filter(Boolean) as string[])], "their PDFs");
    // On a PDF the paper no longer has, it may be this command that deleted it (to make it again on the new one).
    const pdfThere = (r: HighlightRow) => Boolean(r.zotero_pdf_key && r.zotero_pdf_key === keys.get(r.paper_id)?.key && pdfs.has(r.zotero_pdf_key) && !pdfs.get(r.zotero_pdf_key)!.data.deleted);
    // A key that may not read notes sees none of them, and a great many gone at once is more likely a fault than a choice.
    const deleted = missing.filter((r) => !r.deleted_at && r.zotero_status !== "covered" && pdfThere(r));
    const access = who.access as { user?: { notes?: boolean } } | undefined;
    const believe = access?.user?.notes !== false && !(deleted.length >= 10 && deleted.length > copied.length / 2);
    if (deleted.length && !believe) result.details.push({ id: "-", paper_id: "-", outcome: `${deleted.length} of ${copied.length} copied highlights are gone from Zotero: too many to take as deleted, so none was deleted here` });
    const changedHere = (r: HighlightRow) => {
      const base = parsePushed(r.zotero_pushed);
      return base ? base.colour !== r.colour || base.comment !== cleanComment(r.comment) : needsPush(r) || r.zotero_status !== "synced";
    };
    const unknownBase: string[] = [];
    const told = (r: HighlightRow, outcome: string) => {
      result.pulled++;
      result.details.push({ id: r.id, paper_id: r.paper_id, outcome: opts.dryRun ? `would be ${outcome}` : outcome });
    };

    for (const r of copied) {
      if (gone(r.zotero_key!)) {
        if (!believe || !deleted.includes(r)) continue;
        if (changedHere(r)) {
          // Edited here since: that edit stands, and the highlight is made again below.
          if (opts.dryRun) continue;
          await db.execute("UPDATE abstract_highlights SET zotero_key = NULL, zotero_version = NULL, zotero_position = NULL, zotero_pdf_key = NULL, zotero_status = NULL, zotero_synced_at = NULL, zotero_pushed = NULL WHERE id = ?", [r.id]);
          Object.assign(r, { zotero_key: null, zotero_version: null, zotero_position: null, zotero_pdf_key: null, zotero_status: null, zotero_synced_at: null, zotero_pushed: null });
          continue;
        }
        // An older copy of the same passage on the work's other record goes too, or it would take this one's place.
        const older = rows.filter((x) => !x.zotero_key && x.zotero_status === "covered" && !needsPush(x) && x.paper_id !== r.paper_id && groupOf(x.paper_id) === groupOf(r.paper_id) && shareText(x.quote, r.quote));
        for (const x of [r, ...older]) {
          if (!opts.dryRun) {
            await keepOverwritten(db, "highlight", x.id, "viewer", x);
            const out = await db.execute("DELETE FROM abstract_highlights WHERE id = ? AND updated_at = ?", [x.id, x.updated_at]);
            if (!out.affected) continue;
          }
          rows = rows.filter((y) => y !== x);
          told(x, "deleted here: deleted in Zotero");
        }
        continue;
      }

      const item = live.get(r.zotero_key!)!;
      // Copied before zotero_pushed was kept: the row itself is what was copied, unless it was changed since. Removing it changes neither field.
      const asCopied = r.deleted_at || (!needsPush(r) && r.zotero_status === "synced");
      const base = parsePushed(r.zotero_pushed) ?? (asCopied ? { colour: r.colour, comment: cleanComment(r.comment) } : undefined);
      if (item.version === r.zotero_version) {
        if (!r.zotero_pushed && !r.deleted_at && asCopied) unknownBase.push(r.id);
        continue;
      }
      const m = mergeHighlight(r, item, base);
      if (r.deleted_at) {
        // Removed here, then edited in Zotero after that: the edit is the later of the two, so it comes back.
        const edited = !base || m.there.colour !== base.colour || m.there.comment !== base.comment;
        if (!edited) continue;
        if (!zoteroIsLater(item.data.dateModified, r.deleted_at)) {
          if (!opts.dryRun) await keepOverwritten(db, "highlight", r.id, "zotero", item.data);
          continue;
        }
        m.colour = m.there.colour;
        m.comment = m.there.comment;
        m.tookZotero = true;
      }
      if (m.comment.length > MAX_COMMENT) {
        // Removed here, so the annotation is about to go.
        if (r.deleted_at && !opts.dryRun) await keepOverwritten(db, "highlight", r.id, "zotero", item.data);
        result.details.push({ id: r.id, paper_id: r.paper_id, outcome: `comment in Zotero is over ${MAX_COMMENT} characters: not brought in` });
        continue;
      }
      const inStep = m.colour === m.there.colour && m.comment === m.there.comment;
      const at = m.tookZotero ? pulledAt(item.data.dateModified, r.updated_at) : r.updated_at;
      const next = {
        colour: m.colour,
        comment: m.comment || null,
        updated_at: at,
        deleted_at: m.tookZotero ? null : r.deleted_at,
        zotero_version: item.version,
        zotero_pushed: JSON.stringify(m.there),
        zotero_status: inStep ? "synced" : r.zotero_status,
        // Not in step: what is here still has to go to Zotero.
        zotero_synced_at: inStep ? at : null,
      };
      if (!opts.dryRun) {
        if (m.tookZotero && !m.lost.includes("zotero")) await keepOverwritten(db, "highlight", r.id, "zotero", item.data);
        for (const side of m.lost) await keepOverwritten(db, "highlight", r.id, side, side === "viewer" ? { colour: r.colour, comment: r.comment, updated_at: r.updated_at } : item.data);
        const names = Object.keys(next) as Array<keyof typeof next>;
        const out = await db.execute(`UPDATE abstract_highlights SET ${names.map((n) => `${n} = ?`).join(", ")} WHERE id = ? AND updated_at = ?`, [...names.map((n) => next[n]), r.id, r.updated_at]);
        // Edited in the viewer just now: the next run compares again.
        if (!out.affected) continue;
      }
      Object.assign(r, next);
      if (m.tookZotero) told(r, "updated from Zotero");
    }
    // The starting point for later comparisons, where it was not kept yet: the row and Zotero are in step.
    if (unknownBase.length && !opts.dryRun)
      await db.execute(
        `UPDATE abstract_highlights
            SET zotero_pushed = json_object('colour', colour, 'comment', trim(replace(COALESCE(comment, ''), char(13) || char(10), char(10)), char(32, 9, 10, 13)))
          WHERE zotero_pushed IS NULL AND zotero_status = 'synced' AND zotero_synced_at >= updated_at AND deleted_at IS NULL
            AND id IN (${unknownBase.map(() => "?").join(", ")})`,
        unknownBase
      );
  }

  async function pushPaper(group: string, list: HighlightRow[]) {
    // The catalogue paper's record where there is one: it knows its Markdown, and whether the PDF is wrong.
    const ids = [...new Set(rows.filter((r) => groupOf(r.paper_id) === group).map((r) => r.paper_id))];
    const paperId = ids.find((id) => keys.get(id)?.paper) ?? ids[0];
    const k = keys.get(paperId);
    if (!k || k.wrong) {
      // Not counted as pushed: tried again on every run (cheaply: no PDF is read), until there is a PDF.
      for (const r of list) {
        skip(r, k ? "wrong_pdf" : "no_pdf");
        await note(r, k ? "wrong_pdf" : "no_pdf");
      }
      return;
    }

    // A highlight's range never changes once made (only its colour and comment can), so one already in
    // Zotero on this PDF is only patched, and the PDF is read just for the others.
    const inZotero = (r: HighlightRow) => Boolean(r.zotero_key && r.zotero_position && r.zotero_pdf_key === k.key);
    const readPdfList = !list.every((r) => inZotero(r) && !unfinished.has(r.id));
    const annotations = readPdfList ? await annotationsOn(k.key) : [];
    /** Written to Zotero, comment and all, by this run. */
    const written = new Set<string>();
    // Nothing new, and what stood for these highlights still does: no need to read the PDF.
    if (list.every((r) => r.zotero_status === "covered" && !r.zotero_key && !needsPush(r) && coveredBy(r, annotations))) {
      for (const r of list) skip(r, "covered");
      return;
    }
    const needLocate = list.filter((r) => !inZotero(r));
    let located = new Map<string, Located>();
    let pdfMissing: string | null = null;
    if (needLocate.length) {
      let pdf = zoteroDataDir ? findLocalZoteroPdf(k.key, zoteroDataDir) : null;
      if (!pdf) {
        const file = path.join(tmp, `${k.key}.pdf`);
        const got = await downloadZoteroPdf(who.userId, k.key, file);
        if (got.ok) pdf = file;
        else pdfMissing = got.reason;
      }
      if (pdf) {
        const md = k.paper?.markdown_path ? safeRead(path.join(PATHS.repoRoot, k.paper.markdown_path)) : null;
        const near = abstractPageIndex(md, k.paper?.abstract ?? null);
        const quotes = needLocate.map((r) => ({ id: r.id, quote: r.quote, near_page: near, occurrence: occurrenceOf(abstracts.get(r.paper_id), r.quote, r.start) }));
        located = new Map(locate(pdf, quotes).map((l) => [l.id, l]));
      }
    }

    const placed: Placed[] = [];
    for (const row of rows.filter((x) => groupOf(x.paper_id) === group && !x.deleted_at)) {
      const loc = located.get(row.id);
      const position = loc?.found ? parsePosition(positionOf(loc)) : inZotero(row) ? parsePosition(row.zotero_position) : null;
      if (position) placed.push({ row, position });
    }
    /** A comment on a highlight that gives way is the owner's writing: it moves to the one that takes its place. */
    const inherit = async (heir: HighlightRow, raw: string | null | undefined) => {
      const comment = (raw ?? "").trim();
      if (!comment || opts.dryRun || squash(heir.comment).includes(squash(comment))) return;
      const merged = [heir.comment?.trim(), comment].filter(Boolean).join("\n\n");
      // Its time stays the owner's own, so that a comment moved here does not make it the newer of two:
      // one millisecond on is enough to have it pushed again.
      const at = new Date(Date.parse(heir.updated_at) + 1).toISOString();
      const out = await db.execute("UPDATE abstract_highlights SET comment = ?, updated_at = ? WHERE id = ? AND updated_at = ? AND deleted_at IS NULL", [merged, at, heir.id, heir.updated_at]);
      if (!out.affected) return;
      heir.comment = merged;
      heir.updated_at = at;
      if (!list.includes(heir)) list = [...list, heir];
    };

    const superseded = supersededCopies(placed);
    for (const { row } of placed) {
      const heir = superseded.get(row.id);
      if (!heir) continue;
      if (!row.comment || row.comment === row.comment_moved || opts.dryRun) continue;
      await inherit(heir, row.comment);
      // Once only: after that the owner may edit it there, or take it out.
      if (squash(heir.comment).includes(squash(row.comment))) await db.execute("UPDATE abstract_highlights SET comment_moved = ? WHERE id = ?", [row.comment, row.id]);
    }
    const { covered, replaced } = settleOverlaps(placed.filter((p) => !superseded.has(p.row.id)), annotations);
    for (const id of superseded.keys()) covered.add(id);
    if (!opts.dryRun && readPdfList) {
      const there = new Set(annotations.map((a) => a.key));
      for (const id of ids)
        for (const [key] of (await db.execute("SELECT key FROM zotero_replaced WHERE pending = 1 AND paper_id = ?", [id])).rows) {
          // Gone from Zotero: the last run did remove it, and this is the only copy. Still there: decided again now.
          if (there.has(String(key))) await db.execute("DELETE FROM zotero_replaced WHERE key = ? AND pending = 1", [key]);
          else await db.execute("UPDATE zotero_replaced SET pending = 0 WHERE key = ?", [key]);
        }
      for (const { annotation, by } of replaced)
        await db.execute("INSERT OR REPLACE INTO zotero_replaced (key, paper_id, data, replaced_by, replaced_at, pending) VALUES (?, ?, ?, ?, ?, 1)", [
          annotation.key,
          paperId,
          JSON.stringify(annotation.data),
          JSON.stringify(by.map((r) => r.id)),
          stamp,
        ]);
    }
    for (const { annotation, by } of replaced) await inherit(by[0], annotation.data.annotationComment);

    for (const r of list) {
      if (!r.zotero_key && covered.has(r.id)) {
        skip(r, "covered");
        await record(r, {}, "covered");
        continue;
      }
      // Copied before a newer one was made on the work's other record: taken out below, once that one is in.
      if (superseded.has(r.id)) continue;
      // Here only for a replacement that was not finished.
      if (inZotero(r) && !needsPush(r)) continue;
      if (inZotero(r)) {
        const pushed = JSON.stringify({ colour: r.colour, comment: cleanComment(r.comment) });
        const patch = { annotationColor: ZOTERO_HEX[r.colour as ColourClass] ?? ZOTERO_HEX.yellow, annotationComment: r.comment ?? "" };
        if (opts.dryRun) {
          result.details.push({ id: r.id, paper_id: r.paper_id, outcome: "would_update" });
          continue;
        }
        let version = r.zotero_version;
        if (version === null || version === undefined) {
          const cur = await fetch(`${base}/items/${r.zotero_key}`, { headers: getZoteroHeaders() });
          version = cur.ok ? Number(cur.headers.get("Last-Modified-Version")) || null : null;
        }
        const out = await zoteroWrite("PATCH", `${base}/items/${r.zotero_key}`, patch, version);
        if (out.status === 204) {
          written.add(r.id);
          result.updated++;
          result.details.push({ id: r.id, paper_id: r.paper_id, outcome: "updated" });
          if (await record(r, { zotero_version: out.version ?? version, zotero_pushed: pushed }, "synced")) r.zotero_synced_at = r.updated_at;
        } else if (out.status === 412) {
          skip(r, "changed_in_zotero");
          await record(r, {}, "changed_in_zotero");
        } else if (out.status === 404) {
          // Deleted in Zotero: forget it, so the next run finds it in the PDF and makes it again.
          skip(r, "failed", "deleted in Zotero; made again on the next run");
          if (!opts.dryRun) await db.execute("UPDATE abstract_highlights SET zotero_key = NULL, zotero_version = NULL, zotero_position = NULL, zotero_status = NULL, zotero_pushed = NULL WHERE id = ?", [r.id]);
        } else {
          skip(r, "failed", `update answered HTTP ${out.status}`);
          if (out.status >= 400 && out.status < 500 && out.status !== 429) await record(r, {}, "failed");
        }
        continue;
      }
      if (pdfMissing !== null) {
        skip(r, "pdf_unavailable", pdfMissing);
        await note(r, "pdf_unavailable");
        continue;
      }
      const loc = located.get(r.id);
      if (!loc?.found) {
        skip(r, "not_found", loc?.reason);
        await record(r, {}, "not_found");
        continue;
      }
      const pushed = JSON.stringify({ colour: r.colour, comment: cleanComment(r.comment) });
      const item = annotationItem(r, { ...loc, page_label: pageLabelFrom(annotations, loc.page_index ?? 0) ?? loc.page_label }, k.key);
      const page = String(item.annotationPageLabel);
      if (opts.dryRun) {
        result.details.push({ id: r.id, paper_id: r.paper_id, outcome: "would_create", page });
        continue;
      }
      if (r.zotero_key) {
        // Made on a PDF the paper no longer has: remove that one, it belongs to the old file.
        await zoteroWrite("DELETE", `${base}/items/${r.zotero_key}`, undefined, r.zotero_version);
        await db.execute("UPDATE abstract_highlights SET zotero_key = NULL, zotero_version = NULL, zotero_position = NULL, zotero_pdf_key = NULL WHERE id = ?", [r.id]);
      }
      // Made by an earlier run whose answer was lost (a timeout, an edit during that run): take it over.
      const text = String(item.annotationText);
      const prior = annotations.find((a) => isOurs(a) && !claimed.has(a.key) && (a.data.annotationText ?? "").replace(/\s+/g, " ").trim() === text);
      let key: string | null = null;
      let version: number | null = null;
      if (prior) {
        claimed.add(prior.key);
        const { itemType: _t, parentItem: _p, tags: _g, ...patch } = item;
        const out = await zoteroWrite("PATCH", `${base}/items/${prior.key}`, patch, prior.version);
        if (out.status === 204) {
          key = prior.key;
          version = out.version;
        }
      }
      if (!key) {
        const out = await zoteroWrite("POST", `${base}/items`, [item]);
        const made = out.json?.successful?.["0"];
        key = typeof made?.key === "string" ? made.key : typeof out.json?.success?.["0"] === "string" ? out.json.success["0"] : null;
        version = Number(made?.version) || out.version;
        if (out.status !== 200 || !key) {
          const why = JSON.stringify(out.json?.failed?.["0"] ?? out.status).slice(0, 200);
          skip(r, "failed", why);
          // Zotero refused the item itself: do not read the PDF again until it changes.
          if (out.status === 200 || (out.status >= 400 && out.status < 500 && out.status !== 429)) await record(r, {}, "failed");
          continue;
        }
        claimed.add(key);
      }
      written.add(r.id);
      result.created++;
      result.details.push({ id: r.id, paper_id: r.paper_id, outcome: prior && key === prior.key ? "found_again" : "created", page });
      const kept = await record(r, { zotero_key: key, zotero_version: version, zotero_position: positionOf(loc), zotero_pdf_key: k.key, zotero_pushed: pushed }, "synced");
      if (!kept) {
        // Edited in the viewer while this ran: the key is kept and the edit goes on the next run.
        // Removed in the meantime (gone, or a tombstone): it must not stay in Zotero.
        const now = await db.execute("SELECT deleted_at FROM abstract_highlights WHERE id = ?", [r.id]);
        if (!now.rows.length) await zoteroWrite("DELETE", `${base}/items/${key}`, undefined, version);
      } else {
        r.zotero_key = key;
        r.zotero_synced_at = r.updated_at;
      }
    }

    for (const { row } of placed) {
      const heir = superseded.get(row.id);
      if (!heir?.zotero_key || needsPush(heir) || !row.zotero_key || opts.dryRun) continue;
      // Marked first: `covered` rows are looked at on every run, so a removal that fails is tried again.
      await record(row, {}, "covered");
      const out = await zoteroWrite("DELETE", `${base}/items/${row.zotero_key}`, undefined, row.zotero_version);
      if (out.status !== 204 && out.status !== 404) continue;
      await record(row, { zotero_key: null, zotero_version: null, zotero_position: null, zotero_pdf_key: null }, "covered");
      row.zotero_key = null;
    }

    // Last, and only where every highlight that takes its place is in Zotero with its comment.
    for (const { annotation, by } of replaced) {
      const outcome = { id: annotation.key, paper_id: paperId };
      if (opts.dryRun) {
        result.details.push({ ...outcome, outcome: "would_replace" });
        continue;
      }
      const comment = squash(annotation.data.annotationComment);
      if (!by.every((r) => r.zotero_key && !needsPush(r)) || !squash(by[0].comment).includes(comment)) continue;
      // What the table says is not enough to remove the owner's highlight on: what takes its place must have
      // been written just now, or be in Zotero as listed, with the comment.
      const inPlace = by.every((r, i) => {
        if (written.has(r.id)) return true;
        const live = annotations.find((a) => a.key === r.zotero_key);
        return Boolean(live) && (i > 0 || squash(live!.data.annotationComment).includes(comment));
      });
      if (!inPlace) {
        await db.execute("DELETE FROM zotero_replaced WHERE key = ? AND pending = 1", [annotation.key]);
        result.details.push({ ...outcome, outcome: "not replaced: the newer highlight was changed or removed in Zotero" });
        continue;
      }
      let out: Awaited<ReturnType<typeof zoteroWrite>>;
      try {
        out = await zoteroWrite("DELETE", `${base}/items/${annotation.key}`, undefined, annotation.version);
      } catch (err) {
        if (err instanceof NoWriteAccess) throw err;
        out = { status: 0, json: null, version: null };
      }
      if (out.status === 204 || out.status === 404) {
        await db.execute("UPDATE zotero_replaced SET pending = 0 WHERE key = ?", [annotation.key]);
        result.replaced++;
        result.details.push({ ...outcome, outcome: "replaced" });
      } else {
        // Still pending, so the next run compares the two again (it may have been changed in Zotero just now).
        result.details.push({ ...outcome, outcome: `not replaced yet: delete ${out.status ? `answered HTTP ${out.status}` : "got no answer"}` });
      }
    }
  }
}

function safeRead(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}
