// `lit db ...`: keeps the JSONL/JSON files in the corpus directory and the Turso database in step.
//
// The database is the source of truth. The pipeline still reads and writes files, so a batch job
// runs `lit db pull`, then the usual file based commands, then `lit db push`.
//
// Tables the CLI owns (push inserts, updates and deletes rows): papers, edges, search_runs,
// search_run_hits, screening_log, documents. Tables the site owns (push never touches them):
// screening_decisions, reading_list, thesis_idea_versions, jobs (a worker reports on its own job with `lit db job`, dbJobs.ts). The one shared case is `papers`, where the site updates
// the Zotero fields; the three way comparison below keeps those changes.
//
// Every pull and push records, per row, the value on which files and database last agreed (the
// "base", kept in data/.api_cache/db_sync/, which is gitignored). A push compares three versions of
// each row: base, file, database.
//   database == base           the file version is written (insert, update or delete)
//   file == base               the database changed since the pull: it is left alone
//   both changed               merged field by field when the changes do not overlap, else a conflict
// Writes are also conditional on the database row still holding the value that was compared, so a
// change that lands between the comparison and the write is never overwritten.
import { hasUsableAbstract } from "@lit-workbench/core/abstractPolicy";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PATHS, ensureDir } from "./config.ts";
import { openDb, readSchemaSql, type DbClient } from "./db.ts";
import type { SqlValue, Statement } from "./db.ts";
import {
  loadEdges,
  loadPapers,
  loadScreeningLog,
  loadSearchRunHits,
  loadSearchRuns,
  readJsonl,
  rebuildSqliteIndex,
  saveEdges,
  savePapers,
  saveScreeningLog,
  saveSearchRunHits,
  saveSearchRuns,
  writeJsonl,
} from "./store.ts";
import type { Edge, Paper, ScreeningDecision, SearchRun, SearchRunHit } from "@lit-workbench/core/schema";
import type { CandidateLink, CandidateLinksFile } from "./candidates.ts";
import { RELEVANCE_WEIGHTS } from "./relevance.ts";
import {
  loadAnnotations,
  loadNotes,
  loadReadingStates,
  saveAnnotations,
  saveNotes,
  saveReadingStates,
  type PaperReadingState,
  type ZoteroAnnotation,
  type ZoteroNote,
} from "./zoteroReading.ts";
import { unsealDeepRead } from "./sealed.ts";
import { renameReadingListItems } from "./readingList.ts";
import {
  ZOTERO_ANNOTATION_STATE_KEY,
  ZOTERO_SYNC_STATE_KEY,
  advancesZoteroSyncState,
  clearZoteroAnnotationState,
  clearZoteroSyncState,
  readZoteroAnnotationState,
  writeZoteroAnnotationState,
  parseZoteroSyncState,
  readZoteroSyncState,
  writeZoteroSyncState,
} from "./zoteroSyncState.ts";
import { extractViewerConfig, findLitConfigPath, loadLitConfig, type ViewerConfigPayload } from "./litConfig.ts";

type Json = Record<string, unknown>;

interface TableSpec {
  name: string;
  keyCols: string[];
  /** Columns that mirror fields of `data` for querying (the key columns are not repeated here). */
  mirrorCols: string[];
  /** The table has an `updated_at` column, set whenever a push writes the row. */
  touch: boolean;
  /** `data` is a JSON object, so two sided changes can be merged field by field. */
  jsonObject: boolean;
  pageSize: number;
  /**
   * Added by a later migration: a database that does not have the table yet is read as holding no rows,
   * and the table is left out of pushes (with a warning to run `lit db migrate`), so that an old
   * database keeps working until the owner migrates it.
   */
  optional?: boolean;
}

const TABLES: TableSpec[] = [
  {
    name: "papers",
    keyCols: ["id"],
    mirrorCols: [
      "title", "year", "venue", "doi", "arxiv_id", "work_type", "discipline", "reading_tier", "read_depth",
      "zotero_status", "zotero_item_key", "zotero_pdf_key", "markdown_path", "citation_count", "has_abstract",
    ],
    touch: true,
    jsonObject: true,
    pageSize: 150,
  },
  { name: "edges", keyCols: ["source_id", "target_id", "edge_type"], mirrorCols: ["origin"], touch: false, jsonObject: true, pageSize: 2000 },
  { name: "search_runs", keyCols: ["id"], mirrorCols: ["date", "channel", "lens_id", "source", "query"], touch: false, jsonObject: true, pageSize: 500 },
  {
    name: "search_run_hits",
    keyCols: ["run_id", "rank"],
    mirrorCols: ["status", "paper_id", "screening_id", "title"],
    touch: false,
    jsonObject: true,
    pageSize: 400,
  },
  {
    name: "screening_log",
    keyCols: ["id"],
    mirrorCols: ["paper_id", "run_id", "stage", "decision", "reason", "decided_by", "date", "title", "doi", "has_abstract"],
    touch: false,
    jsonObject: true,
    pageSize: 500,
  },
  { name: "documents", keyCols: ["key"], mirrorCols: [], touch: true, jsonObject: false, pageSize: 20 },
  // The Zotero-anchored reading loop (zoteroReading.ts).
  {
    name: "zotero_annotations",
    keyCols: ["key"],
    mirrorCols: [
      "paper_id", "attachment_key", "type", "text", "comment", "color", "colour_class", "page_index", "page_label", "sort_index",
      "date_modified", "version",
    ],
    touch: false,
    jsonObject: true,
    pageSize: 500,
    optional: true,
  },
  {
    name: "zotero_notes",
    keyCols: ["key"],
    mirrorCols: ["paper_id", "html", "markdown", "is_generated_from_annotations", "date_modified", "version"],
    touch: false,
    jsonObject: true,
    pageSize: 100,
    optional: true,
  },
  {
    name: "paper_reading_state",
    keyCols: ["paper_id"],
    mirrorCols: ["read_depth", "derived_from", "annotation_count", "note_count", "comment_count", "pages_spanned", "override_tag", "updated_at"],
    touch: false,
    jsonObject: true,
    pageSize: 500,
    optional: true,
  },
  // OpenAlex candidate-to-library citation links and subject keywords (data/candidate_links.json).
  {
    name: "candidate_links",
    keyCols: ["id"],
    mirrorCols: ["openalex_id", "topic", "citation_count", "relevance_score"],
    touch: true,
    jsonObject: true,
    pageSize: 400,
    optional: true,
  },
  {
    name: "paper_keywords",
    keyCols: ["paper_id"],
    mirrorCols: [],
    touch: true,
    jsonObject: false,
    pageSize: 500,
    optional: true,
  },
];

/** Tables the site owns. Listed only so that `status` can count them; push never writes them. */
const SITE_TABLES = ["screening_decisions", "reading_list", "thesis_idea_versions", "project_entry_state", "abstract_highlights", "jobs"];

/** Row order of the files that are not sorted on save, kept in `meta` so that a pull reproduces them. */
const ORDER_KEYS = {
  search_runs: "order:search_runs",
  search_run_hits: "order:search_run_hits",
  screening_log: "order:screening_log",
} as const;
const CANDIDATE_LINKS_META_KEY = "candidate_links_meta";
const LAST_PUSH_KEY = "last_push_at";

interface Row {
  key: string;
  keyValues: SqlValue[];
  data: string;
  cols: Record<string, SqlValue>;
}

interface RemoteRow extends Row {
  /** `data` exactly as stored; `data` itself is re-serialised so that formatting differences do not count. */
  rawData: string;
}

type RowMap = Map<string, Row>;

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const int = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : null);
// Same test the screening policy uses, so the column means "an abstract a relevance decision can rest on".
const hasAbstract = (v: unknown): number => (typeof v === "string" && hasUsableAbstract(v) ? 1 : 0);
const makeKey = (values: SqlValue[]): string => (values.length === 1 ? String(values[0]) : JSON.stringify(values));

// ---------------------------------------------------------------------------------------------
// Documents: small whole-file state that is not derived from anything else.
// ---------------------------------------------------------------------------------------------

interface DocumentFile {
  key: string;
  file: string;
  /** "json": the file text is stored as is. "jsonl": stored as a JSON array, one element per line. */
  kind: "json" | "jsonl";
}

const CARD_PREFIX = "card:";
export const PROJECT_SEED_PREFIX = "project_seed:";
const PROJECT_SEED_ID_PATTERN = /^[a-z0-9-]{1,40}$/;

function fixedDocuments(): DocumentFile[] {
  return [
    { key: "lineages", file: PATHS.lineagesJson, kind: "json" },
    { key: "overrides", file: PATHS.overridesJson, kind: "json" },
    { key: "cost_priors", file: PATHS.costPriorsJson, kind: "json" },
    { key: "audit_reviewed", file: PATHS.auditReviewedJson, kind: "json" },
    { key: "ledger", file: PATHS.ledgerJsonl, kind: "jsonl" },
    { key: "ideas", file: PATHS.ideasJsonl, kind: "jsonl" },
  ];
}

function documentFileFor(key: string): DocumentFile | null {
  if (key.startsWith(CARD_PREFIX)) {
    const id = key.slice(CARD_PREFIX.length);
    if (!id || id.includes("/") || id.includes("\\") || id.startsWith(".")) return null;
    return { key, file: path.join(PATHS.cardsDir, `${id}.json`), kind: "json" };
  }
  return fixedDocuments().find((d) => d.key === key) ?? null;
}

function localDocuments(): DocumentFile[] {
  const docs = fixedDocuments().filter((d) => fs.existsSync(d.file));
  if (fs.existsSync(PATHS.cardsDir)) {
    for (const f of fs.readdirSync(PATHS.cardsDir).sort()) {
      if (f.endsWith(".json")) docs.push({ key: `${CARD_PREFIX}${f.slice(0, -5)}`, file: path.join(PATHS.cardsDir, f), kind: "json" });
    }
  }
  return docs;
}

function readDocument(doc: DocumentFile): string {
  if (doc.kind === "jsonl") return JSON.stringify(readJsonl<unknown>(doc.file));
  const text = fs.readFileSync(doc.file, "utf8");
  JSON.parse(text); // refuse to store a document that is not valid JSON
  return text;
}

function writeDocument(doc: DocumentFile, data: string): void {
  if (doc.kind === "jsonl") {
    writeJsonl(doc.file, JSON.parse(data) as unknown[]);
    return;
  }
  // Stored verbatim, so the file comes back exactly as the pipeline (or a person) wrote it.
  ensureDir(path.dirname(doc.file));
  fs.writeFileSync(doc.file, data, "utf8");
}

// ---------------------------------------------------------------------------------------------
// Files -> rows
// ---------------------------------------------------------------------------------------------

function mirrorColumns(table: string, rec: Json): Record<string, SqlValue> {
  switch (table) {
    case "papers":
      return {
        title: typeof rec.title === "string" ? rec.title : "",
        year: int(rec.year),
        venue: str(rec.venue),
        doi: str(rec.doi),
        arxiv_id: str(rec.arxiv_id),
        work_type: str(rec.work_type),
        discipline: str(rec.discipline),
        reading_tier: str(rec.reading_tier),
        read_depth: str(rec.read_depth),
        zotero_status: str(rec.zotero_status),
        zotero_item_key: str(rec.zotero_item_key),
        zotero_pdf_key: str(rec.zotero_pdf_key),
        markdown_path: str(rec.markdown_path),
        citation_count: int(rec.citation_count),
        has_abstract: hasAbstract(rec.abstract),
      };
    case "edges":
      return { origin: str(rec.origin) };
    case "search_runs":
      return { date: str(rec.date), channel: str(rec.channel), lens_id: str(rec.lens_id), source: str(rec.source), query: str(rec.query) };
    case "search_run_hits":
      return { status: str(rec.status), paper_id: str(rec.paper_id), screening_id: str(rec.screening_id), title: str(rec.title) };
    case "screening_log":
      return {
        paper_id: str(rec.paper_id),
        run_id: str(rec.run_id),
        stage: str(rec.stage),
        decision: str(rec.decision),
        reason: str(rec.reason),
        decided_by: str(rec.decided_by),
        date: str(rec.date),
        title: str(rec.title),
        doi: str(rec.doi),
        has_abstract: hasAbstract(rec.abstract),
      };
    case "zotero_annotations":
      return {
        paper_id: str(rec.paper_id),
        attachment_key: str(rec.attachment_key),
        type: str(rec.type),
        text: str(rec.text),
        comment: str(rec.comment),
        color: str(rec.color),
        colour_class: str(rec.colour_class),
        page_index: int(rec.page_index),
        page_label: str(rec.page_label),
        sort_index: str(rec.sort_index),
        date_modified: str(rec.date_modified),
        version: int(rec.version),
      };
    case "zotero_notes":
      return {
        paper_id: str(rec.paper_id),
        html: typeof rec.html === "string" ? rec.html : "",
        markdown: typeof rec.markdown === "string" ? rec.markdown : "",
        is_generated_from_annotations: rec.is_generated_from_annotations ? 1 : 0,
        date_modified: str(rec.date_modified),
        version: int(rec.version),
      };
    case "paper_reading_state":
      return {
        read_depth: str(rec.read_depth),
        derived_from: str(rec.derived_from),
        annotation_count: int(rec.annotation_count) ?? 0,
        note_count: int(rec.note_count) ?? 0,
        comment_count: int(rec.comment_count) ?? 0,
        pages_spanned: int(rec.pages_spanned) ?? 0,
        override_tag: str(rec.override_tag),
        updated_at: str(rec.updated_at),
      };
    case "candidate_links": {
      const rel = rec.relevance as { score?: unknown } | undefined;
      return {
        openalex_id: str(rec.openalex_id),
        topic: str(rec.topic),
        citation_count: int(rec.citation_count),
        relevance_score: typeof rel?.score === "number" && Number.isFinite(rel.score) ? rel.score : 0,
      };
    }
    default:
      return {};
  }
}

function addRow(map: RowMap, table: string, keyValues: SqlValue[], rec: unknown): void {
  const key = makeKey(keyValues);
  if (keyValues.some((v) => v === null || v === undefined || v === "")) {
    throw new Error(`${table}: a record has an empty key (${JSON.stringify(keyValues)}); fix the file before pushing.`);
  }
  if (map.has(key)) throw new Error(`${table}: duplicate key ${key} in the files; fix the file before pushing.`);
  map.set(key, { key, keyValues, data: JSON.stringify(rec), cols: mirrorColumns(table, rec as Json) });
}

interface LocalState {
  tables: Map<string, RowMap>;
  order: Record<string, string>;
  candidateLinksMeta: string | null;
}

function loadLocal(): LocalState {
  const tables = new Map<string, RowMap>(TABLES.map((t) => [t.name, new Map()]));
  const papers = loadPapers();
  for (const p of papers) addRow(tables.get("papers")!, "papers", [p.id], p);
  for (const e of loadEdges()) addRow(tables.get("edges")!, "edges", [e.source_id, e.target_id, e.edge_type], e);
  const runs = loadSearchRuns();
  for (const r of runs) addRow(tables.get("search_runs")!, "search_runs", [r.id], r);
  const hits = loadSearchRunHits();
  for (const [runId, list] of Object.entries(hits)) {
    // The key is the position in the run's hit list, which is also the order a pull restores.
    list.forEach((h, i) => addRow(tables.get("search_run_hits")!, "search_run_hits", [runId, i + 1], h));
  }
  const screening = loadScreeningLog();
  for (const s of screening) addRow(tables.get("screening_log")!, "screening_log", [s.id], s);
  for (const a of loadAnnotations()) addRow(tables.get("zotero_annotations")!, "zotero_annotations", [a.key], a);
  for (const n of loadNotes()) addRow(tables.get("zotero_notes")!, "zotero_notes", [n.key], n);
  for (const r of loadReadingStates()) addRow(tables.get("paper_reading_state")!, "paper_reading_state", [r.paper_id], r);
  let candidateLinksMeta: string | null = null;
  if (fs.existsSync(PATHS.candidateLinksJson)) {
    const clFile = JSON.parse(fs.readFileSync(PATHS.candidateLinksJson, "utf8")) as CandidateLinksFile;
    for (const [id, link] of Object.entries(clFile.candidates ?? {})) {
      addRow(tables.get("candidate_links")!, "candidate_links", [id], link);
    }
    for (const [paperId, keywords] of Object.entries(clFile.paper_keywords ?? {})) {
      addRow(tables.get("paper_keywords")!, "paper_keywords", [paperId], keywords);
    }
    candidateLinksMeta = JSON.stringify({
      generated_at: clFile.generated_at ?? "",
      weights: clFile.weights ?? RELEVANCE_WEIGHTS,
    });
  }
  const docs = tables.get("documents")!;
  for (const d of localDocuments()) docs.set(d.key, { key: d.key, keyValues: [d.key], data: readDocument(d), cols: {} });
  return {
    tables,
    order: {
      [ORDER_KEYS.search_runs]: JSON.stringify(runs.map((r) => r.id)),
      [ORDER_KEYS.search_run_hits]: JSON.stringify(Object.keys(hits)),
      [ORDER_KEYS.screening_log]: JSON.stringify(screening.map((s) => s.id)),
    },
    candidateLinksMeta,
  };
}

// ---------------------------------------------------------------------------------------------
// Database -> rows
// ---------------------------------------------------------------------------------------------

interface RemoteState {
  tables: Map<string, Map<string, RemoteRow>>;
  meta: Map<string, string>;
  /** Optional tables the database does not have yet (`lit db migrate` adds them). */
  missing: Set<string>;
  /** All table names currently present in sqlite_master. */
  present: Set<string>;
}

function canonicalJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text));
  } catch {
    return text;
  }
}

async function fetchTable(db: DbClient, spec: TableSpec): Promise<Map<string, RemoteRow>> {
  const rows = await db.selectAll(spec.name, [...spec.keyCols, ...spec.mirrorCols, "data"], spec.pageSize);
  const map = new Map<string, RemoteRow>();
  for (const r of rows) {
    const keyValues = spec.keyCols.map((c) => r[c]);
    const key = makeKey(keyValues);
    const rawData = String(r.data ?? "");
    const cols: Record<string, SqlValue> = {};
    for (const c of spec.mirrorCols) cols[c] = r[c];
    map.set(key, { key, keyValues, rawData, data: spec.jsonObject ? canonicalJson(rawData) : rawData, cols });
  }
  return map;
}

async function fetchRemote(db: DbClient): Promise<RemoteState> {
  const present = new Set((await db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")).rows.map((r) => String(r[0])));
  const missing = new Set(TABLES.filter((t) => t.optional && !present.has(t.name)).map((t) => t.name));
  if (missing.size) {
    process.stderr.write(`  The database has no ${[...missing].join(", ")} table(s) yet: they are left out until \`lit db migrate\` has run.\n`);
  }
  const fetched = await Promise.all(TABLES.map((t) => (missing.has(t.name) ? Promise.resolve(new Map<string, RemoteRow>()) : fetchTable(db, t))));
  const meta = new Map<string, string>();
  for (const row of (await db.execute("SELECT key, value FROM meta")).rows) meta.set(String(row[0]), String(row[1]));
  return { tables: new Map(TABLES.map((t, i) => [t.name, fetched[i]])), meta, missing, present };
}

// ---------------------------------------------------------------------------------------------
// The base: what files and database last agreed on
// ---------------------------------------------------------------------------------------------

type Base = Map<string, Map<string, string>>;

function loadBase(db: DbClient): Base | null {
  const infoPath = path.join(PATHS.dbSyncStateDir, "state.json");
  if (!fs.existsSync(infoPath)) return null;
  try {
    const info = JSON.parse(fs.readFileSync(infoPath, "utf8")) as { url?: string };
    if (info.url !== db.url) return null;
    const base: Base = new Map();
    for (const t of TABLES) {
      const file = path.join(PATHS.dbSyncStateDir, `${t.name}.json`);
      const obj = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, string>) : {};
      base.set(t.name, new Map(Object.entries(obj)));
    }
    return base;
  } catch {
    return null;
  }
}

function saveBase(db: DbClient, base: Base, event: "pull" | "push"): void {
  ensureDir(PATHS.dbSyncStateDir);
  for (const t of TABLES) {
    const obj: Record<string, string> = Object.create(null);
    for (const [k, v] of base.get(t.name) ?? []) obj[k] = v;
    fs.writeFileSync(path.join(PATHS.dbSyncStateDir, `${t.name}.json`), JSON.stringify(obj), "utf8");
  }
  fs.writeFileSync(
    path.join(PATHS.dbSyncStateDir, "state.json"),
    JSON.stringify({ url: db.url, event, at: new Date().toISOString() }, null, 2) + "\n",
    "utf8"
  );
}

// ---------------------------------------------------------------------------------------------
// Three way comparison
// ---------------------------------------------------------------------------------------------

type Action = "none" | "insert" | "update" | "delete" | "keep_remote" | "conflict";

interface PlanItem {
  table: string;
  key: string;
  keyValues: SqlValue[];
  action: Action;
  local?: Row;
  remote?: RemoteRow;
  /** The row to write for insert and update (the file version, or the merge of both sides). */
  write?: Row;
  merged?: boolean;
  why?: string;
}

/** Merge two changed versions of a JSON object field by field, or list the fields that changed on both sides. */
function mergeObjects(baseText: string, localText: string, remoteText: string): { merged: string } | { fields: string[] } {
  const base = JSON.parse(baseText) as Json;
  const local = JSON.parse(localText) as Json;
  const remote = JSON.parse(remoteText) as Json;
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const out: Json = {};
  const clashes: string[] = [];
  const keys = [...Object.keys(local), ...Object.keys(remote).filter((k) => !(k in local))];
  for (const k of keys) {
    const l = local[k];
    const r = remote[k];
    const b = base[k];
    let value: unknown;
    if (same(l, r)) value = l;
    else if (same(l, b)) value = r;
    else if (same(r, b)) value = l;
    else if (k === "updated_at" && typeof l === "string" && typeof r === "string") value = l > r ? l : r;
    else {
      clashes.push(k);
      continue;
    }
    if (value !== undefined) out[k] = value;
  }
  return clashes.length ? { fields: clashes } : { merged: JSON.stringify(out) };
}

function sameCols(spec: TableSpec, a: Record<string, SqlValue>, b: Record<string, SqlValue>): boolean {
  return spec.mirrorCols.every((c) => (a[c] ?? null) === (b[c] ?? null));
}

function planTable(spec: TableSpec, local: RowMap, remote: Map<string, RemoteRow>, base: Map<string, string> | undefined): PlanItem[] {
  const items: PlanItem[] = [];
  const keys = new Set<string>([...local.keys(), ...remote.keys()]);
  for (const key of keys) {
    const l = local.get(key);
    const r = remote.get(key);
    if (spec.name === "documents" && (key.startsWith(PROJECT_SEED_PREFIX) || (!l && r && !documentFileFor(key)))) {
      continue;
    }
    const b = base?.get(key);
    const item: PlanItem = { table: spec.name, key, keyValues: (l ?? r)!.keyValues, action: "none", local: l, remote: r };
    if (l && r && l.data === r.data) {
      // Same record; rewrite only if a mirror column has drifted from it.
      if (!sameCols(spec, l.cols, r.cols)) {
        item.action = "update";
        item.write = l;
        item.why = "mirror columns differ from data";
      }
    } else if (r?.data === b) {
      item.action = l ? (r ? "update" : "insert") : "delete";
      item.write = l;
    } else if (l?.data === b) {
      item.action = "keep_remote";
      item.why = r ? (l ? "changed in the database" : "added in the database") : "deleted in the database";
    } else if (l && r && b !== undefined && spec.jsonObject) {
      const res = mergeObjects(b, l.data, r.data);
      if ("merged" in res) {
        item.merged = true;
        if (res.merged === r.data) {
          item.action = "keep_remote";
          item.why = "already merged in the database";
        } else {
          item.action = "update";
          item.write = { ...l, data: res.merged, cols: mirrorColumns(spec.name, JSON.parse(res.merged) as Json) };
        }
      } else {
        item.action = "conflict";
        item.why = `changed in both places: ${res.fields.join(", ")}`;
      }
    } else {
      item.action = "conflict";
      item.why =
        l && r
          ? b === undefined
            ? "differs from the database and there is no record of a pull"
            : "changed in both places"
          : l
            ? "changed in the files, deleted in the database"
            : "deleted from the files, changed in the database";
    }
    items.push(item);
  }
  return items;
}

interface Plan {
  items: PlanItem[];
  order: Array<{ key: string; value: string }>;
  candidateLinksMeta: string | null;
}

function buildPlan(local: LocalState, remote: RemoteState, base: Base | null): Plan {
  const items = TABLES.filter((t) => !remote.missing.has(t.name)).flatMap((t) =>
    planTable(t, local.tables.get(t.name)!, remote.tables.get(t.name)!, base?.get(t.name))
  );
  const order = Object.entries(local.order)
    .filter(([key, value]) => remote.meta.get(key) !== value)
    .map(([key, value]) => ({ key, value }));
  const candidateLinksMeta =
    !remote.missing.has("candidate_links") &&
    !remote.missing.has("paper_keywords") &&
    local.candidateLinksMeta !== null &&
    remote.meta.get(CANDIDATE_LINKS_META_KEY) !== local.candidateLinksMeta
      ? local.candidateLinksMeta
      : null;
  return { items, order, candidateLinksMeta };
}

interface TableSummary {
  inserted: number;
  updated: number;
  deleted: number;
  unchanged: number;
  kept_remote: number;
  conflicts: number;
}

function summarise(items: PlanItem[]): Record<string, TableSummary> {
  const out: Record<string, TableSummary> = {};
  for (const t of TABLES) out[t.name] = { inserted: 0, updated: 0, deleted: 0, unchanged: 0, kept_remote: 0, conflicts: 0 };
  const field: Record<Action, keyof TableSummary> = {
    none: "unchanged",
    insert: "inserted",
    update: "updated",
    delete: "deleted",
    keep_remote: "kept_remote",
    conflict: "conflicts",
  };
  for (const i of items) out[i.table][field[i.action]]++;
  return out;
}

function describeItems(items: PlanItem[], action: Action, limit = 20): string[] {
  const picked = items.filter((i) => i.action === action);
  const lines = picked.slice(0, limit).map((i) => `  ${i.table} ${i.key}: ${i.why ?? action}`);
  if (picked.length > limit) lines.push(`  ... and ${picked.length - limit} more`);
  return lines;
}

// ---------------------------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------------------------

function statementFor(spec: TableSpec, item: PlanItem, now: string): Statement {
  const keyWhere = spec.keyCols.map((c) => `${c} = ?`).join(" AND ");
  if (item.action === "delete") {
    return { sql: `DELETE FROM ${spec.name} WHERE ${keyWhere} AND data = ?`, args: [...item.keyValues, item.remote!.rawData] };
  }
  const row = item.write!;
  const valueCols = [...spec.mirrorCols, "data", ...(spec.touch ? ["updated_at"] : [])];
  const values: SqlValue[] = [...spec.mirrorCols.map((c) => row.cols[c] ?? null), row.data, ...(spec.touch ? [now] : [])];
  if (item.action === "insert") {
    const cols = [...spec.keyCols, ...valueCols];
    return {
      sql: `INSERT INTO ${spec.name} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")}) ON CONFLICT DO NOTHING`,
      args: [...item.keyValues, ...values],
    };
  }
  return {
    sql: `UPDATE ${spec.name} SET ${valueCols.map((c) => `${c} = ?`).join(", ")} WHERE ${keyWhere} AND data = ?`,
    args: [...values, ...item.keyValues, item.remote!.rawData],
  };
}

/** After a write that touched no row, see whether the database nevertheless holds the intended value. */
async function landed(db: DbClient, spec: TableSpec, item: PlanItem): Promise<boolean> {
  const res = await db.execute(
    `SELECT data FROM ${spec.name} WHERE ${spec.keyCols.map((c) => `${c} = ?`).join(" AND ")}`,
    item.keyValues
  );
  if (item.action === "delete") return res.rows.length === 0;
  if (res.rows.length === 0) return false;
  const stored = String(res.rows[0][0]);
  return (spec.jsonObject ? canonicalJson(stored) : stored) === item.write!.data;
}

function printSummary(summary: Record<string, TableSummary>): void {
  console.table(summary);
}

export interface PushOptions {
  dryRun?: boolean;
  onConflict?: "fail" | "local" | "remote";
}

export async function runDbPush(opts: PushOptions = {}): Promise<void> {
  const db = openDb();
  const local = loadLocal();
  process.stderr.write("Reading the database...\n");
  const remote = await fetchRemote(db);
  // Rows in the files for a table the database does not have yet would silently never land: refuse.
  const stranded = [...remote.missing].filter((t) => local.tables.get(t)!.size > 0);
  if (stranded.length) {
    throw new Error(
      `The files hold rows for ${stranded.join(", ")}, which the database does not have yet. Run \`lit db migrate\` first, then push again. Nothing was written.`
    );
  }
  const base = loadBase(db);
  const plan = buildPlan(local, remote, base);

  const conflicts = plan.items.filter((i) => i.action === "conflict");
  const conflictLines = describeItems(plan.items, "conflict");
  if (conflicts.length && opts.onConflict === "local") {
    for (const i of conflicts) {
      i.action = i.local ? (i.remote ? "update" : "insert") : "delete";
      i.write = i.local;
    }
  } else if (conflicts.length && opts.onConflict === "remote") {
    for (const i of conflicts) i.action = "keep_remote";
  }

  const summary = summarise(plan.items);
  const writes = plan.items.filter((i) => i.action === "insert" || i.action === "update" || i.action === "delete");
  const keptLines = describeItems(plan.items.filter((i) => !conflicts.includes(i)), "keep_remote");
  const merged = plan.items.filter((i) => i.merged && i.action === "update").length;

  const report = (heading: string) => {
    console.log(heading);
    printSummary(summary);
    if (merged) console.log(`${merged} of the updated rows merge a change from the database with a change from the files.`);
    if (plan.order.length) console.log(`Row order to record: ${plan.order.map((o) => o.key.replace("order:", "")).join(", ")}`);
    if (keptLines.length) {
      console.log("Changed in the database since the last pull and left as they are (run `lit db pull` to bring them into the files):");
      console.log(keptLines.join("\n"));
    }
    if (conflicts.length) {
      console.log(`Conflicts${opts.onConflict && opts.onConflict !== "fail" ? ` (resolved in favour of ${opts.onConflict})` : ""}:`);
      console.log(conflictLines.join("\n"));
    }
  };

  // The Zotero sync watermark (zoteroSyncState.ts): written only when it does not lower the one in the database.
  const localWatermark = readZoteroSyncState();
  const watermarkToPush =
    localWatermark &&
    advancesZoteroSyncState(parseZoteroSyncState(remote.meta.get(ZOTERO_SYNC_STATE_KEY)), localWatermark) &&
    remote.meta.get(ZOTERO_SYNC_STATE_KEY) !== JSON.stringify(localWatermark)
      ? localWatermark
      : null;

  // The annotation watermark follows the same rules, and only once its tables exist in the database.
  const localAnnWatermark = remote.missing.has("zotero_annotations") ? null : readZoteroAnnotationState();
  const annWatermarkToPush =
    localAnnWatermark &&
    advancesZoteroSyncState(parseZoteroSyncState(remote.meta.get(ZOTERO_ANNOTATION_STATE_KEY)), localAnnWatermark) &&
    remote.meta.get(ZOTERO_ANNOTATION_STATE_KEY) !== JSON.stringify(localAnnWatermark)
      ? localAnnWatermark
      : null;

  if (opts.dryRun) {
    report(`Dry run against ${db.url}: nothing was written.`);
    if (plan.candidateLinksMeta) console.log("Candidate links metadata to record.");
    if (watermarkToPush) console.log(`Zotero sync watermark to record: library version ${watermarkToPush.libraryVersion}.`);
    if (annWatermarkToPush) console.log(`Zotero annotation watermark to record: library version ${annWatermarkToPush.libraryVersion}.`);
    return;
  }
  if (conflicts.length && (opts.onConflict ?? "fail") === "fail") {
    report(`Push to ${db.url} refused: nothing was written.`);
    throw new Error(
      `${conflicts.length} row(s) changed both in the files and in the database. Run \`lit db pull\` first (it will ask for --force), ` +
        "or push again with --on-conflict local (the files win) or --on-conflict remote (the database wins)."
    );
  }

  const now = new Date().toISOString();
  const specs = new Map(TABLES.map((t) => [t.name, t]));
  // Deletes after the other writes, so that a failure part way through leaves extra rows, never missing ones. Reading
  // states come after the deletes: a state row says its paper's annotations were read in full, so it
  // must not land while the annotations it replaced are still there (a re-run would not read them again).
  // Search runs likewise come after their hits and screening records: a run row in the database then
  // means the whole run landed (`lit search-job` treats a recorded run as done).
  const isState = (i: PlanItem) => i.table === "paper_reading_state";
  const isRun = (i: PlanItem) => i.table === "search_runs";
  const ordered = [
    ...writes.filter((i) => i.action !== "delete" && !isState(i) && !isRun(i)),
    ...writes.filter((i) => i.action === "delete"),
    ...writes.filter((i) => i.action !== "delete" && isRun(i)),
    ...writes.filter((i) => i.action !== "delete" && isState(i)),
  ];
  // On Turso each chunk is its own transaction, so a failure can leave some rows written. Works are
  // projected from what the database holds either way: a re-run finds those rows unchanged and would
  // never project them.
  let results: Awaited<ReturnType<DbClient["writeChunked"]>>;
  try {
    results = await db.writeChunked(
      ordered.map((i) => statementFor(specs.get(i.table)!, i, now)),
      (done, total) => process.stderr.write(`  wrote ${done}/${total} rows\n`)
    );
  } catch (err) {
    await refreshWorksAfterPush(db, ordered);
    throw err;
  }

  // A statement that touched nothing means the row changed after it was read. Check before giving up
  // on it: a retried request can also report nothing because its first attempt already applied.
  const raced: PlanItem[] = [];
  for (let i = 0; i < ordered.length; i++) {
    if (results[i].affected > 0) continue;
    const item = ordered[i];
    if (await landed(db, specs.get(item.table)!, item)) continue;
    raced.push(item);
    const s = summary[item.table];
    s[item.action === "insert" ? "inserted" : item.action === "update" ? "updated" : "deleted"]--;
    s.kept_remote++;
  }

  const metaWrites: Statement[] = plan.order.map((o) => ({
    sql: "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    args: [o.key, o.value],
  }));
  if (plan.candidateLinksMeta) {
    metaWrites.push({
      sql: "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      args: [CANDIDATE_LINKS_META_KEY, plan.candidateLinksMeta],
    });
  }
  if (ordered.length || plan.order.length || plan.candidateLinksMeta || !remote.meta.has(LAST_PUSH_KEY)) {
    metaWrites.push({
      sql: "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      args: [LAST_PUSH_KEY, now],
    });
  }
  // The watermark says every row up to that library version is in the database. When some of this
  // push's rows did not land (raced, or set aside by --on-conflict remote), it would claim more than is
  // there, and the next sync would skip those items: leave it for a later push instead.
  const notLanded = raced.length + (opts.onConflict === "remote" ? conflicts.length : 0);
  // Both watermarks are held back: either would claim rows that are not in the database.
  const watermarkHeld = Boolean((watermarkToPush || annWatermarkToPush) && notLanded);
  if (watermarkHeld) {
    const which = [
      watermarkToPush ? `Zotero sync watermark (library version ${watermarkToPush.libraryVersion})` : "",
      annWatermarkToPush ? `Zotero annotation watermark (library version ${annWatermarkToPush.libraryVersion})` : "",
    ].filter(Boolean);
    process.stderr.write(
      `${which.join(" and ")} not recorded: ${notLanded} row(s) of this push did not land. ` +
        "Run `lit db pull` and sync again, or push again once the rows are in.\n"
    );
  }
  // Conditional in SQL as well, so that a higher version written since the read above is never lowered.
  const watermarkSql = `INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value
            WHERE json_extract(meta.value, '$.userId') IS NOT json_extract(excluded.value, '$.userId')
               OR COALESCE(json_extract(meta.value, '$.libraryVersion'), 0) <= json_extract(excluded.value, '$.libraryVersion')`;
  if (watermarkToPush && !watermarkHeld) metaWrites.push({ sql: watermarkSql, args: [ZOTERO_SYNC_STATE_KEY, JSON.stringify(watermarkToPush)] });
  if (annWatermarkToPush && !watermarkHeld) metaWrites.push({ sql: watermarkSql, args: [ZOTERO_ANNOTATION_STATE_KEY, JSON.stringify(annWatermarkToPush)] });
  try {
    await db.writeChunked(metaWrites);
  } catch (err) {
    await refreshWorksAfterPush(db, ordered);
    throw err;
  }

  // Raced rows are projected too: works follow what the database now holds, whoever wrote it.
  await refreshWorksAfterPush(db, ordered);

  // Advance the base only for rows on which files and database now agree.
  const newBase: Base = base ?? new Map();
  for (const t of TABLES) if (!newBase.has(t.name)) newBase.set(t.name, new Map());
  for (const item of plan.items) {
    const tableBase = newBase.get(item.table)!;
    if (raced.includes(item)) continue;
    if (item.action === "none") tableBase.set(item.key, item.local!.data);
    else if (item.action === "delete") tableBase.delete(item.key);
    else if ((item.action === "insert" || item.action === "update") && item.write!.data === item.local?.data) {
      tableBase.set(item.key, item.write!.data);
    }
  }
  saveBase(db, newBase, "push");

  // Write first, then compare: agent artifacts of papers the owner has now deep-read (in Zotero) are unsealed.
  const unsealed = await unsealDeepRead(db, now);

  report(`Pushed to ${db.url}.`);
  if (watermarkToPush && !watermarkHeld) console.log(`Zotero sync watermark recorded: library version ${watermarkToPush.libraryVersion}.`);
  if (annWatermarkToPush && !watermarkHeld) console.log(`Zotero annotation watermark recorded: library version ${annWatermarkToPush.libraryVersion}.`);
  if (unsealed) console.log(`Unsealed ${unsealed} agent artifact(s) of deep-read papers (\`lit export\` writes them to library/extractions/).`);
  if (raced.length) {
    console.log(`${raced.length} row(s) changed in the database while the push ran and were left alone:`);
    console.log(raced.slice(0, 20).map((i) => `  ${i.table} ${i.key}`).join("\n"));
  }
}

// ---------------------------------------------------------------------------------------------
// Screening decisions (owned by the site; the CLI reads them and marks them applied)
// ---------------------------------------------------------------------------------------------

interface DecisionLine {
  id: string;
  decision: "include" | "exclude" | "clear";
  note?: string;
  decided_at?: string;
}

function readDecisionLines(): DecisionLine[] {
  if (!fs.existsSync(PATHS.screeningDecisionsJsonl)) return [];
  return readJsonl<DecisionLine>(PATHS.screeningDecisionsJsonl).filter((r) => r && typeof r.id === "string");
}

function isPendingDecision(decidedAt: SqlValue, appliedAt: SqlValue): boolean {
  if (appliedAt === null || appliedAt === undefined) return true;
  return typeof decidedAt === "string" && typeof appliedAt === "string" && decidedAt > appliedAt;
}

/**
 * Write data/screening_decisions.jsonl, the file `lit candidates apply` reads: one line per decision
 * in the database that has not been applied yet (or was revised after it was last applied). Lines
 * already in the file for candidates the database has never heard of (saved by the earlier, file
 * based viewer) are kept while their candidate is still undecided, so that nothing a person decided
 * is dropped.
 */
async function writeDecisionsFile(db: DbClient): Promise<{ pending: number; kept_from_file: number }> {
  const res = await db.execute("SELECT id, decision, note, decided_at, applied_at FROM screening_decisions ORDER BY decided_at, id");
  const known = new Set(res.rows.map((r) => String(r[0])));
  const undecided = new Set(loadScreeningLog().filter((s) => s.decision === "maybe").map((s) => s.id));
  const lines: DecisionLine[] = readDecisionLines().filter((l) => !known.has(l.id) && undecided.has(l.id));
  const keptFromFile = lines.length;
  let pending = 0;
  for (const [id, decision, note, decidedAt, appliedAt] of res.rows) {
    if (!isPendingDecision(decidedAt, appliedAt)) continue;
    pending++;
    lines.push({
      id: String(id),
      decision: decision as "include" | "exclude",
      ...(typeof note === "string" && note !== "" ? { note } : {}),
      decided_at: String(decidedAt),
    });
  }
  if (lines.length) writeJsonl(PATHS.screeningDecisionsJsonl, lines);
  else if (fs.existsSync(PATHS.screeningDecisionsJsonl)) fs.rmSync(PATHS.screeningDecisionsJsonl);
  return { pending, kept_from_file: keptFromFile };
}

/**
 * Mark the decisions that `lit db pull` wrote to the file as applied. A decision is marked only if
 * it is unchanged since the pull (same decided_at) and the candidate's record in the database
 * matches the decision, which is true once `lit candidates apply` has run and `lit db push` has landed.
 */
export async function runDbMarkApplied(opts: { dryRun?: boolean } = {}): Promise<void> {
  const db = openDb();
  const latest = new Map<string, DecisionLine>();
  for (const l of readDecisionLines()) latest.set(l.id, l);
  const pulled = [...latest.values()].filter((l) => (l.decision === "include" || l.decision === "exclude") && l.decided_at);
  const now = new Date().toISOString();
  const condition =
    "id = ? AND decided_at = ? AND (applied_at IS NULL OR decided_at > applied_at) AND EXISTS (SELECT 1 FROM screening_log s WHERE s.id = screening_decisions.id AND s.decision = screening_decisions.decision)";
  const marked: string[] = [];
  const left: string[] = [];
  if (opts.dryRun) {
    for (const l of pulled) {
      const res = await db.execute(`SELECT 1 FROM screening_decisions WHERE ${condition}`, [l.id, l.decided_at!]);
      (res.rows.length ? marked : left).push(l.id);
    }
  } else {
    const results = await db.writeChunked(
      pulled.map((l) => ({ sql: `UPDATE screening_decisions SET applied_at = ? WHERE ${condition}`, args: [now, l.id, l.decided_at!] }))
    );
    pulled.forEach((l, i) => (results[i].affected > 0 ? marked : left).push(l.id));
  }
  // Reading list rows saved against a candidate's id follow it to the id `lit candidates apply` gave it.
  const renames = new Map<string, string>();
  for (const s of loadScreeningLog()) if (s.decision === "include" && s.paper_id) renames.set(s.id, s.paper_id);
  // Safe to repeat, so a failure here is reported and left to the next run rather than failing the
  // step (which would skip the workflow's commit and viewer push after the decisions were marked).
  let readingListMoved: Awaited<ReturnType<typeof renameReadingListItems>> | { error: string };
  try {
    readingListMoved = await renameReadingListItems(db, renames, { dryRun: opts.dryRun });
  } catch (err) {
    readingListMoved = { error: err instanceof Error ? err.message : String(err) };
  }
  const file = opts.dryRun ? null : await writeDecisionsFile(db);
  console.log(
    JSON.stringify(
      {
        dry_run: Boolean(opts.dryRun),
        decisions_in_file: pulled.length,
        marked_applied: marked.length,
        // Already marked, changed or withdrawn since the pull, or the candidate is still undecided in the database.
        not_marked: left,
        still_pending: file ? file.pending + file.kept_from_file : undefined,
        reading_list_moved: readingListMoved,
      },
      null,
      2
    )
  );
}

// ---------------------------------------------------------------------------------------------
// Database -> files
// ---------------------------------------------------------------------------------------------

function parseOrder(meta: Map<string, string>, key: string): string[] {
  try {
    const v = JSON.parse(meta.get(key) ?? "[]") as unknown;
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

/** Put `ids` in the recorded order; ids the record does not mention follow in the order given. */
function applyOrder(ids: string[], recorded: string[]): string[] {
  const present = new Set(ids);
  const placed = new Set<string>();
  const out: string[] = [];
  for (const id of recorded) {
    if (present.has(id) && !placed.has(id)) {
      placed.add(id);
      out.push(id);
    }
  }
  for (const id of ids) if (!placed.has(id)) out.push(id);
  return out;
}

export async function runDbPull(opts: { force?: boolean } = {}): Promise<void> {
  const db = openDb();
  process.stderr.write("Reading the database...\n");
  const remote = await fetchRemote(db);
  if (!remote.meta.has(LAST_PUSH_KEY)) {
    throw new Error(`${db.url} has never been loaded (no ${LAST_PUSH_KEY} in meta). Run \`lit db push\` first; a pull now would empty the files.`);
  }

  // With a record of an earlier pull or push, changes made to the files since then are known: do not discard them silently.
  const base = loadBase(db);
  if (base && !opts.force) {
    const plan = buildPlan(loadLocal(), remote, base);
    const unpushed = plan.items.filter((i) => i.action !== "none" && i.action !== "keep_remote");
    if (unpushed.length) {
      console.log(describeItems(unpushed, "insert", 5).concat(describeItems(unpushed, "update", 5), describeItems(unpushed, "delete", 5), describeItems(unpushed, "conflict", 5)).join("\n"));
      throw new Error(
        `${unpushed.length} row(s) in the files have changes that are not in the database. Run \`lit db push\` first, or \`lit db pull --force\` to discard them.`
      );
    }
  }

  // A database with empty tables and no annotation watermark has never received the reading loop's rows:
  // emptying non-empty files from it would throw away a backfill that was not pushed.
  const readingFiles: Array<[string, number]> = [
    ["zotero_annotations", loadAnnotations().length],
    ["zotero_notes", loadNotes().length],
    ["paper_reading_state", loadReadingStates().length],
  ];
  const wouldEmpty = readingFiles.filter(
    ([t, n]) => n > 0 && !remote.missing.has(t) && remote.tables.get(t)!.size === 0 && !remote.meta.has(ZOTERO_ANNOTATION_STATE_KEY)
  );
  if (wouldEmpty.length && !opts.force) {
    throw new Error(
      `The database has no ${wouldEmpty.map(([t]) => t).join(", ")} rows and no annotation watermark, but the files do: a pull would empty them. ` +
        "Run `lit db push` first (after `lit db migrate`), or `lit db pull --force` to discard them."
    );
  }

  const parsed = <T>(table: string): Array<{ row: RemoteRow; rec: T }> =>
    [...remote.tables.get(table)!.values()].map((row) => ({ row, rec: JSON.parse(row.rawData) as T }));

  savePapers(parsed<Paper>("papers").map((x) => x.rec));
  saveEdges(parsed<Edge>("edges").map((x) => x.rec));

  const runs = new Map(parsed<SearchRun>("search_runs").map((x) => [x.row.key, x.rec]));
  saveSearchRuns(applyOrder([...runs.keys()], parseOrder(remote.meta, ORDER_KEYS.search_runs)).map((id) => runs.get(id)!));

  const hitsByRun = new Map<string, Array<{ rank: number; hit: SearchRunHit }>>();
  for (const { row, rec } of parsed<SearchRunHit>("search_run_hits")) {
    const runId = String(row.keyValues[0]);
    if (!hitsByRun.has(runId)) hitsByRun.set(runId, []);
    hitsByRun.get(runId)!.push({ rank: Number(row.keyValues[1]), hit: rec });
  }
  // The recorded order also lists runs whose hit list is empty, which have no rows of their own.
  const recordedRuns = parseOrder(remote.meta, ORDER_KEYS.search_run_hits);
  const hitsOut: Record<string, SearchRunHit[]> = {};
  for (const runId of applyOrder([...new Set([...recordedRuns, ...hitsByRun.keys()])], recordedRuns)) {
    hitsOut[runId] = (hitsByRun.get(runId) ?? []).sort((a, b) => a.rank - b.rank).map((x) => x.hit);
  }
  saveSearchRunHits(hitsOut);

  const screening = new Map(parsed<ScreeningDecision>("screening_log").map((x) => [x.row.key, x.rec]));
  saveScreeningLog(applyOrder([...screening.keys()], parseOrder(remote.meta, ORDER_KEYS.screening_log)).map((id) => screening.get(id)!));

  // The reading loop's tables, unless the database does not have them yet (then the files are kept).
  if (!remote.missing.has("zotero_annotations")) saveAnnotations(parsed<ZoteroAnnotation>("zotero_annotations").map((x) => x.rec));
  if (!remote.missing.has("zotero_notes")) saveNotes(parsed<ZoteroNote>("zotero_notes").map((x) => x.rec));
  if (!remote.missing.has("paper_reading_state")) saveReadingStates(parsed<PaperReadingState>("paper_reading_state").map((x) => x.rec));

  // Candidate links and paper keywords (data/candidate_links.json), unless the database lacks the tables
  // or both tables are empty.
  const remoteCandidatesCount = remote.tables.get("candidate_links")!.size;
  const remotePaperKeywordsCount = remote.tables.get("paper_keywords")!.size;
  if ((!remote.missing.has("candidate_links") || !remote.missing.has("paper_keywords")) && (remoteCandidatesCount > 0 || remotePaperKeywordsCount > 0)) {
    let generatedAt = new Date().toISOString();
    let weights: typeof RELEVANCE_WEIGHTS = RELEVANCE_WEIGHTS;
    const rawMeta = remote.meta.get(CANDIDATE_LINKS_META_KEY);
    if (rawMeta) {
      try {
        const parsedMeta = JSON.parse(rawMeta) as { generated_at?: unknown; weights?: unknown };
        if (typeof parsedMeta.generated_at === "string" && parsedMeta.generated_at) generatedAt = parsedMeta.generated_at;
        if (parsedMeta.weights && typeof parsedMeta.weights === "object") weights = parsedMeta.weights as typeof RELEVANCE_WEIGHTS;
      } catch {
        // fall back to RELEVANCE_WEIGHTS
      }
    }
    const candidates: Record<string, CandidateLink> = {};
    for (const { row, rec } of parsed<CandidateLink>("candidate_links")) candidates[row.key] = rec;
    const paperKeywords: Record<string, string[]> = {};
    for (const { row, rec } of parsed<string[]>("paper_keywords")) paperKeywords[row.key] = rec;
    const clOut: CandidateLinksFile = {
      generated_at: generatedAt,
      weights,
      candidates,
      paper_keywords: paperKeywords,
    };
    ensureDir(path.dirname(PATHS.candidateLinksJson));
    fs.writeFileSync(PATHS.candidateLinksJson, JSON.stringify(clOut, null, 1) + "\n", "utf8");
  }

  const remoteDocs = remote.tables.get("documents")!;
  let documentsWritten = 0;
  for (const [key, row] of remoteDocs) {
    const doc = documentFileFor(key);
    if (!doc) {
      process.stderr.write(`  documents: no file is mapped to key "${key}"; left in the database only.\n`);
      continue;
    }
    writeDocument(doc, row.rawData);
    documentsWritten++;
  }
  for (const doc of localDocuments()) if (!remoteDocs.has(doc.key)) fs.rmSync(doc.file);

  const index = rebuildSqliteIndex();
  const decisions = await writeDecisionsFile(db);

  // The Zotero sync watermark, so that the next `lit zotero sync` reads only what changed since. The
  // pull has just replaced the rows with the database's, so the watermark must be the database's too:
  // a local one that is further along describes rows this pull discarded (a sync not pushed yet, or
  // one `--force` threw away), and keeping it would skip that delta for good. Re-reading a delta is
  // harmless. When the database has none, the local file goes as well.
  const remoteWatermark = parseZoteroSyncState(remote.meta.get(ZOTERO_SYNC_STATE_KEY));
  const localWatermark = readZoteroSyncState();
  if (remoteWatermark) writeZoteroSyncState(remoteWatermark);
  else clearZoteroSyncState();
  if (localWatermark && (!remoteWatermark || localWatermark.userId !== remoteWatermark.userId || localWatermark.libraryVersion > remoteWatermark.libraryVersion)) {
    process.stderr.write(
      remoteWatermark
        ? `  Zotero sync watermark: the local library version ${localWatermark.libraryVersion} was ahead of the database's ` +
            `(${remoteWatermark.libraryVersion}); the database's is used, so the next sync reads that range again.\n`
        : `  Zotero sync watermark: the database has none, so the local one (library version ${localWatermark.libraryVersion}) was removed.\n`
    );
  }

  // The annotation watermark, by the same rule (kept as it is while the database lacks the tables).
  if (!remote.missing.has("zotero_annotations")) {
    const remoteAnn = parseZoteroSyncState(remote.meta.get(ZOTERO_ANNOTATION_STATE_KEY));
    if (remoteAnn) writeZoteroAnnotationState(remoteAnn);
    else clearZoteroAnnotationState();
  }

  const newBase: Base = new Map();
  for (const t of TABLES) newBase.set(t.name, new Map([...remote.tables.get(t.name)!].map(([k, r]) => [k, r.data])));
  saveBase(db, newBase, "pull");

  console.log(
    JSON.stringify(
      {
        from: db.url,
        papers: remote.tables.get("papers")!.size,
        edges: remote.tables.get("edges")!.size,
        search_runs: runs.size,
        search_run_hits: remote.tables.get("search_run_hits")!.size,
        screening_log: screening.size,
        zotero_annotations: remote.tables.get("zotero_annotations")!.size,
        zotero_notes: remote.tables.get("zotero_notes")!.size,
        paper_reading_state: remote.tables.get("paper_reading_state")!.size,
        candidate_links: remoteCandidatesCount,
        paper_keywords: remotePaperKeywordsCount,
        documents: documentsWritten,
        screening_decisions_pending: decisions.pending,
        screening_decisions_kept_from_file: decisions.kept_from_file,
        zotero_library_version: remoteWatermark?.libraryVersion ?? null,
        local_index: index,
      },
      null,
      2
    )
  );
}

// ---------------------------------------------------------------------------------------------
// Status and migrate
// ---------------------------------------------------------------------------------------------

export async function runDbStatus(opts: { check?: boolean } = {}): Promise<void> {
  const db = openDb();
  const local = loadLocal();
  const remote = await fetchRemote(db);
  const base = loadBase(db);
  const plan = buildPlan(local, remote, base);
  const summary = summarise(plan.items);

  const counts: Record<string, { database: number; files: number | string; differing: number | string; owner: string }> = {};
  let differing = 0;
  for (const t of TABLES) {
    const s = summary[t.name];
    const diff = s.inserted + s.updated + s.deleted + s.kept_remote + s.conflicts;
    differing += diff;
    counts[t.name] = { database: remote.tables.get(t.name)!.size, files: local.tables.get(t.name)!.size, differing: diff, owner: "cli" };
  }
  const presentSite = SITE_TABLES.filter((t) => remote.present.has(t));
  if (presentSite.length) {
    const siteCounts = await db.execute(presentSite.map((t) => `SELECT '${t}', count(*) FROM ${t}`).join(" UNION ALL "));
    for (const [name, n] of siteCounts.rows) counts[String(name)] = { database: Number(n), files: "", differing: "", owner: "site" };
  }
  for (const t of SITE_TABLES) {
    if (!remote.present.has(t)) counts[t] = { database: 0, files: "(not migrated)", differing: "", owner: "site" };
  }
  const pending = remote.present.has("screening_decisions")
    ? Number((await db.execute("SELECT count(*) FROM screening_decisions WHERE applied_at IS NULL OR decided_at > applied_at")).rows[0][0])
    : 0;
  // The site updates Zotero fields in `data` and in the mirror columns; flag rows where the two disagree.
  const drift = Number(
    (
      await db.execute(
        "SELECT count(*) FROM papers WHERE zotero_status IS NOT json_extract(data, '$.zotero_status') OR zotero_item_key IS NOT json_extract(data, '$.zotero_item_key') OR zotero_pdf_key IS NOT json_extract(data, '$.zotero_pdf_key')"
      )
    ).rows[0][0]
  );

  console.log(`Database: ${db.url}`);
  console.log(`Last push: ${remote.meta.get(LAST_PUSH_KEY) ?? "never"}. Local record of a pull or push: ${base ? "yes" : "no"}.`);
  console.table(counts);
  console.log(`Screening decisions waiting to be applied: ${pending}`);
  if (drift) console.log(`Warning: ${drift} paper row(s) have Zotero columns that disagree with their data JSON.`);
  if (differing === 0 && plan.order.length === 0 && !plan.candidateLinksMeta) {
    console.log("Files and database are in sync.");
    return;
  }
  console.log("Files and database differ. What `lit db push` would do:");
  printSummary(summary);
  if (plan.order.length) console.log(`Row order differs for: ${plan.order.map((o) => o.key.replace("order:", "")).join(", ")}`);
  if (plan.candidateLinksMeta) console.log("Metadata differs for: candidate_links_meta");
  for (const action of ["keep_remote", "conflict"] as const) {
    const lines = describeItems(plan.items, action, 10);
    if (lines.length) console.log(`${action === "conflict" ? "Conflicts" : "Changed in the database (a pull brings these into the files)"}:\n${lines.join("\n")}`);
  }
  if (opts.check) process.exitCode = 1;
}

export interface CandidateLinksVerifySide {
  local: number;
  remote: number;
  missing: number;
  extra: number;
  mismatched: number;
}

export interface CandidateLinksVerifyResult {
  ok: boolean;
  candidates: CandidateLinksVerifySide;
  paper_keywords: CandidateLinksVerifySide;
  missing_tables?: string[];
  samples?: {
    candidates?: { missing?: string[]; extra?: string[]; mismatched?: string[] };
    paper_keywords?: { missing?: string[]; extra?: string[]; mismatched?: string[] };
  };
}

function jsonDeepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!jsonDeepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, k)) return false;
    if (!jsonDeepEqual(objA[k], objB[k])) return false;
  }
  return true;
}

function compareJsonMap(
  localMap: Record<string, unknown>,
  remoteMap: Map<string, RemoteRow>
): { summary: CandidateLinksVerifySide; missing: string[]; extra: string[]; mismatched: string[] } {
  const localEntries = Object.entries(localMap);
  const localKeys = new Set(localEntries.map(([k]) => k));
  const missing: string[] = [];
  const extra: string[] = [];
  const mismatched: string[] = [];

  for (const [k, localVal] of localEntries) {
    const remoteRow = remoteMap.get(k);
    if (!remoteRow) {
      missing.push(k);
      continue;
    }
    try {
      const remoteVal = JSON.parse(remoteRow.rawData) as unknown;
      if (!jsonDeepEqual(localVal, remoteVal)) mismatched.push(k);
    } catch {
      mismatched.push(k);
    }
  }
  for (const k of remoteMap.keys()) {
    if (!localKeys.has(k)) extra.push(k);
  }
  return {
    summary: {
      local: localEntries.length,
      remote: remoteMap.size,
      missing: missing.length,
      extra: extra.length,
      mismatched: mismatched.length,
    },
    missing,
    extra,
    mismatched,
  };
}

export async function runDbVerifyCandidateLinks(opts: { quiet?: boolean } = {}): Promise<CandidateLinksVerifyResult> {
  const db = openDb();
  const clFile: CandidateLinksFile | null = fs.existsSync(PATHS.candidateLinksJson)
    ? (JSON.parse(fs.readFileSync(PATHS.candidateLinksJson, "utf8")) as CandidateLinksFile)
    : null;
  const localCandidates = (clFile?.candidates ?? {}) as Record<string, unknown>;
  const localKeywords = (clFile?.paper_keywords ?? {}) as Record<string, unknown>;

  const present = new Set((await db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")).rows.map((r) => String(r[0])));
  const missingTables = ["candidate_links", "paper_keywords"].filter((t) => !present.has(t));

  const candSpec = TABLES.find((t) => t.name === "candidate_links")!;
  const kwSpec = TABLES.find((t) => t.name === "paper_keywords")!;
  const remoteCandidates = present.has("candidate_links") ? await fetchTable(db, candSpec) : new Map<string, RemoteRow>();
  const remoteKeywords = present.has("paper_keywords") ? await fetchTable(db, kwSpec) : new Map<string, RemoteRow>();

  const candCmp = compareJsonMap(localCandidates, remoteCandidates);
  const kwCmp = compareJsonMap(localKeywords, remoteKeywords);

  const ok =
    missingTables.length === 0 &&
    candCmp.summary.missing === 0 &&
    candCmp.summary.extra === 0 &&
    candCmp.summary.mismatched === 0 &&
    candCmp.summary.local === candCmp.summary.remote &&
    kwCmp.summary.missing === 0 &&
    kwCmp.summary.extra === 0 &&
    kwCmp.summary.mismatched === 0 &&
    kwCmp.summary.local === kwCmp.summary.remote;

  if (!ok) process.exitCode = 1;

  const sampleFor = (c: { missing: string[]; extra: string[]; mismatched: string[] }) => {
    const out: { missing?: string[]; extra?: string[]; mismatched?: string[] } = {};
    if (c.missing.length) out.missing = c.missing.slice(0, 10);
    if (c.extra.length) out.extra = c.extra.slice(0, 10);
    if (c.mismatched.length) out.mismatched = c.mismatched.slice(0, 10);
    return out;
  };
  const candSamples = sampleFor(candCmp);
  const kwSamples = sampleFor(kwCmp);
  const hasSamples = Object.keys(candSamples).length > 0 || Object.keys(kwSamples).length > 0;

  const result: CandidateLinksVerifyResult = {
    ok,
    candidates: candCmp.summary,
    paper_keywords: kwCmp.summary,
    ...(missingTables.length ? { missing_tables: missingTables } : {}),
    ...(!ok && hasSamples
      ? {
          samples: {
            ...(Object.keys(candSamples).length ? { candidates: candSamples } : {}),
            ...(Object.keys(kwSamples).length ? { paper_keywords: kwSamples } : {}),
          },
        }
      : {}),
  };

  if (!opts.quiet) {
    console.log(JSON.stringify(result, null, 2));
  }
  return result;
}

export interface BackupTableEntry {
  name: string;
  rows: number;
  sha256: string;
}

export interface BackupManifest {
  backed_up_at: string;
  tables: BackupTableEntry[];
}

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

export async function runDbBackup(outDir: string, opts: { pageSize?: number } = {}): Promise<BackupManifest> {
  const db = openDb();
  const resolvedOut = path.resolve(outDir);
  ensureDir(resolvedOut);
  const pageSize = opts.pageSize && opts.pageSize > 0 ? Math.floor(opts.pageSize) : 500;

  const tablesRes = await db.execute(
    "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
  );
  const schemaRes = await db.execute(
    "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END, name"
  );
  const schemaDump =
    schemaRes.rows.map((r) => `${String(r[2]).trim().replace(/;+$/, "")};`).join("\n\n") +
    (schemaRes.rows.length ? "\n" : "");
  fs.writeFileSync(path.join(resolvedOut, "schema_dump.sql"), schemaDump, "utf8");

  const manifestTables: BackupTableEntry[] = [];
  for (const [rawName] of tablesRes.rows) {
    const name = String(rawName);
    if (!name || name.includes("/") || name.includes("\\") || name === "..") {
      throw new Error(`Unsafe table name in sqlite_master: ${name}`);
    }
    const quoted = quoteIdent(name);
    const filePath = path.join(resolvedOut, `${name}.jsonl`);
    const fd = fs.openSync(filePath, "w");
    const hash = createHash("sha256");
    let rowCount = 0;

    const writeLine = (line: string) => {
      const buf = Buffer.from(line, "utf8");
      fs.writeSync(fd, buf);
      hash.update(buf);
    };

    try {
      let useRowid = true;
      let after: SqlValue | null = null;
      let offset = 0;

      for (;;) {
        let res;
        if (useRowid) {
          try {
            res =
              after === null
                ? await db.execute(`SELECT rowid AS __lit_backup_rowid, * FROM ${quoted} ORDER BY rowid LIMIT ?`, [pageSize])
                : await db.execute(`SELECT rowid AS __lit_backup_rowid, * FROM ${quoted} WHERE rowid > ? ORDER BY rowid LIMIT ?`, [
                    after,
                    pageSize,
                  ]);
          } catch (err) {
            // WITHOUT ROWID tables have no rowid column; fall back to LIMIT/OFFSET on the first page.
            if (after === null && err instanceof Error && /no such column:\s*rowid/i.test(err.message)) {
              useRowid = false;
              res = await db.execute(`SELECT * FROM ${quoted} LIMIT ? OFFSET ?`, [pageSize, offset]);
            } else {
              throw err;
            }
          }
        } else {
          res = await db.execute(`SELECT * FROM ${quoted} LIMIT ? OFFSET ?`, [pageSize, offset]);
        }

        const startCol = useRowid ? 1 : 0;
        const colNames = res.columns.slice(startCol);
        for (const row of res.rows) {
          const obj: Record<string, SqlValue> = {};
          for (let i = 0; i < colNames.length; i++) obj[colNames[i]] = row[startCol + i];
          writeLine(`${JSON.stringify(obj)}\n`);
          rowCount++;
        }

        if (res.rows.length < pageSize) break;
        if (useRowid) after = res.rows[res.rows.length - 1][0];
        else offset += res.rows.length;
      }
    } finally {
      fs.closeSync(fd);
    }

    manifestTables.push({ name, rows: rowCount, sha256: hash.digest("hex") });
  }

  const manifest: BackupManifest = {
    backed_up_at: new Date().toISOString(),
    tables: manifestTables,
  };
  fs.writeFileSync(path.join(resolvedOut, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return manifest;
}

export async function runDbMigrate(): Promise<void> {
  const db = openDb();
  await db.executeScript(readSchemaSql());
  const cols = await db.execute("PRAGMA table_info(reading_list)");
  const hasProjects = cols.rows.some((r) => String(r[1]) === "projects");
  if (!hasProjects) {
    await db.execute("ALTER TABLE reading_list ADD COLUMN projects TEXT NOT NULL DEFAULT '[]'");
    console.log("Added column reading_list.projects (TEXT NOT NULL DEFAULT '[]').");
  }
  const res = await db.execute("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type DESC, name");
  console.log(`Schema applied to ${db.url} (safe to repeat).`);
  console.log(res.rows.map((r) => `  ${r[0]} ${r[1]}`).join("\n"));
}

export async function runDbMigrateWorks(opts: { verify?: boolean; quiet?: boolean } = {}) {
  const db = openDb();
  const { runSchemaMigrations, backfillUnifiedWorks, verifyUnifiedWorks } = await import("./migrations.ts");
  const migrations = await runSchemaMigrations(db);
  const backfill = await backfillUnifiedWorks(db);
  const verify = opts.verify ? await verifyUnifiedWorks(db) : undefined;
  if (verify && !verify.ok) {
    process.exitCode = 1;
  }
  const summary = { migrations, backfill, ...(verify ? { verify } : {}) };
  if (!opts.quiet) {
    console.log(JSON.stringify(summary, null, 2));
  }
  return summary;
}

export async function runDbCommand(positional: string[], flags: Record<string, string | boolean>): Promise<void> {
  const sub = positional[0];
  const dryRun = Boolean(flags["dry-run"]);
  switch (sub) {
    case "migrate":
      return runDbMigrate();
    case "migrate-works":
      await runDbMigrateWorks({ verify: Boolean(flags.verify) });
      return;
    case "push": {
      const onConflict = typeof flags["on-conflict"] === "string" ? flags["on-conflict"] : "fail";
      if (onConflict !== "fail" && onConflict !== "local" && onConflict !== "remote") {
        throw new Error("--on-conflict must be fail, local or remote.");
      }
      return runDbPush({ dryRun, onConflict });
    }
    case "pull":
      return runDbPull({ force: Boolean(flags.force) });
    case "status":
      return runDbStatus({ check: Boolean(flags.check) });
    case "backup": {
      if (!positional[1]) throw new Error("Usage: lit db backup <outDir>");
      const manifest = await runDbBackup(positional[1]);
      console.log(JSON.stringify(manifest, null, 2));
      return;
    }
    case "mark-applied":
      return runDbMarkApplied({ dryRun });
    case "verify-candidate-links":
      await runDbVerifyCandidateLinks();
      return;
    case "job": {
      const { runJobCommand } = await import("./dbJobs.ts");
      return runJobCommand(positional.slice(1), flags);
    }
    default:
      throw new Error(
        "Usage: lit db <migrate|migrate-works [--verify]|push [--dry-run] [--on-conflict fail|local|remote]|pull [--force]|status [--check]|backup <outDir>|mark-applied [--dry-run]|verify-candidate-links|job <start|progress|finish|fail|show> <id>>"
      );
  }
}

/**
 * Keep the unified works tables (works, work_identifiers, screening_events) in step with the papers
 * and screening records this push wrote, so they never wait for the next full `lit db migrate-works`.
 * Skipped until that migration has created the tables. A failure here does not undo the push: the
 * legacy rows are written, and `lit db migrate-works` brings works up to date. Only rows this push
 * wrote are projected: writes made elsewhere (the site's screening decisions, `lit db mark-applied`)
 * reach works on the next push of the same row, or on the next full backfill.
 */
async function refreshWorksAfterPush(db: DbClient, landed: PlanItem[]): Promise<void> {
  // Deleted ids stay in the scope: their works are retired, and whatever now links to them (a paper
  // whose primary screening record went) is projected again.
  const changed = landed.filter((i) => i.action === "insert" || i.action === "update" || i.action === "delete");
  const paperIds = changed.filter((i) => i.table === "papers").map((i) => i.key);
  const screeningIds = changed.filter((i) => i.table === "screening_log").map((i) => i.key);
  if (!paperIds.length && !screeningIds.length) return;
  try {
    const exists = await db.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'works'");
    if (!exists.rows.length) return;
    const { backfillUnifiedWorks } = await import("./migrations.ts");
    const r = await backfillUnifiedWorks(db, { paperIds, screeningIds });
    process.stderr.write(
      `Works updated: ${r.worksUpserted} work(s), ${r.screeningEventsUpserted} screening event(s), ${r.identifiersInserted} new identifier(s)` +
        (r.worksRetired ? `, ${r.worksRetired} retired` : "") +
        (r.conflictsRecorded ? `, ${r.conflictsRecorded} identifier conflict(s) recorded` : "") +
        ".\n"
    );
  } catch (err) {
    process.stderr.write(
      `Warning: the push landed, but updating the works tables failed: ${err instanceof Error ? err.message : String(err)}. ` +
        "Run `lit db migrate-works` to bring them up to date.\n"
    );
  }
}

export interface ConfigPushOptions {
  dryRun?: boolean;
  repoRoot?: string;
  db?: DbClient;
}

export interface ConfigPushResult {
  pushed: boolean;
  dry_run: boolean;
  config_file: string | null;
  viewer_config: ViewerConfigPayload;
  updated_at?: string;
}

export async function runConfigPush(opts: ConfigPushOptions = {}): Promise<ConfigPushResult> {
  const configPath = findLitConfigPath(opts.repoRoot);
  if (!configPath) {
    throw new Error("No lit.config.yaml (or research/lit.config.yaml) found. Run `lit config init` first or pass --repo.");
  }
  const cfg = loadLitConfig(opts.repoRoot);
  const viewerConfig = extractViewerConfig(cfg);
  const dryRun = Boolean(opts.dryRun);
  if (dryRun) {
    return {
      pushed: false,
      dry_run: true,
      config_file: configPath,
      viewer_config: viewerConfig,
    };
  }
  const db = opts.db ?? openDb();
  const updatedAt = new Date().toISOString();
  await db.execute(
    "INSERT INTO documents (key, data, updated_at) VALUES ('lit_config', ?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
    [JSON.stringify(viewerConfig), updatedAt]
  );
  return {
    pushed: true,
    dry_run: false,
    config_file: configPath,
    viewer_config: viewerConfig,
    updated_at: updatedAt,
  };
}

export interface ProjectsPushOptions {
  dryRun?: boolean;
  repoRoot?: string;
  db?: DbClient;
  quiet?: boolean;
}

export interface ProjectsPushResult {
  ok: true;
  count: number;
  ids: string[];
  dry_run: boolean;
}

export async function runProjectsPush(opts: ProjectsPushOptions = {}): Promise<ProjectsPushResult> {
  const repoRoot = opts.repoRoot ?? PATHS.repoRoot;
  const projectsDir = path.join(repoRoot, "projects");
  const dryRun = Boolean(opts.dryRun);
  const finish = (res: ProjectsPushResult): ProjectsPushResult => {
    if (!opts.quiet) console.log(JSON.stringify(res, null, 2));
    return res;
  };

  if (!fs.existsSync(projectsDir) || !fs.statSync(projectsDir).isDirectory()) {
    return finish({ ok: true, count: 0, ids: [], dry_run: dryRun });
  }

  const files = fs
    .readdirSync(projectsDir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith(".json") && d.name !== "index.json")
    .map((d) => d.name)
    .sort();

  if (files.length === 0) {
    return finish({ ok: true, count: 0, ids: [], dry_run: dryRun });
  }

  const seeds: Array<{ id: string; data: string }> = [];
  const seenIds = new Set<string>();
  for (const file of files) {
    const fullPath = path.join(projectsDir, file);
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(fullPath, "utf8"));
    } catch (err) {
      throw new Error(`Invalid JSON in project seed ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Invalid project seed ${file}: expected a JSON object.`);
    }
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.id !== "string" || !PROJECT_SEED_ID_PATTERN.test(obj.id)) {
      throw new Error(`Invalid project seed ${file}: id must be a string matching ${PROJECT_SEED_ID_PATTERN}.`);
    }
    if (typeof obj.title !== "string" || obj.title.trim().length === 0) {
      throw new Error(`Invalid project seed ${file}: title must be a non-empty string.`);
    }
    if (seenIds.has(obj.id)) {
      throw new Error(`Duplicate project seed id "${obj.id}" in ${file}.`);
    }
    seenIds.add(obj.id);
    seeds.push({ id: obj.id, data: JSON.stringify(obj) });
  }

  const ids = seeds.map((s) => s.id);
  if (!dryRun) {
    const db = opts.db ?? openDb();
    const now = new Date().toISOString();
    await db.writeChunked(
      seeds.map((s) => ({
        sql: "INSERT INTO documents (key, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
        args: [`${PROJECT_SEED_PREFIX}${s.id}`, s.data, now],
      }))
    );
  }

  return finish({ ok: true, count: seeds.length, ids, dry_run: dryRun });
}
