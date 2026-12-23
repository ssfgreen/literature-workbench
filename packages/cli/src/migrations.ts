import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hasUsableAbstract } from "@lit-workbench/core/abstractPolicy";
import { normalizeArxivId, normalizeDoi } from "./config.ts";
import type { DbClient, SqlValue, Statement } from "./db.ts";
import type { Paper, ScreeningDecision } from "@lit-workbench/core/schema";

export type WorkLifecycleStatus = "candidate" | "needs_abstract" | "included" | "excluded" | "deferred";
export type IdentifierScheme = "doi" | "arxiv" | "openalex" | "s2" | "eric" | "zotero_item";

export interface SchemaMigrationResult {
  applied: string[];
  alreadyApplied: string[];
}

export interface BackfillUnifiedWorksResult {
  worksUpserted: number;
  /** Works marked retired in this run: their paper or screening record no longer projects onto them. */
  worksRetired: number;
  identifiersInserted: number;
  conflictsRecorded: number;
  screeningEventsUpserted: number;
}

export interface VerifyUnifiedWorksResult {
  ok: boolean;
  papersCount: number;
  screeningCount: number;
  worksCount: number;
  identifiersCount: number;
  conflictsCount: number;
  fkViolations: number;
  /** Works not retired whose paper or screening record is gone (0 when the table has no retired_at yet). */
  staleWorks: number;
  /** Extra live works for one paper or one lone screening record (0 when the table has no retired_at yet). */
  duplicateLiveWorks: number;
}

const DEFAULT_MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../db/migrations");
const MIGRATION_FILE_RE = /^(\d+)_([a-zA-Z0-9_-]+)\.sql$/;

/**
 * Split a SQL script into single executable statements, stripping `--` and `/* *\/` comments
 * outside quoted strings and identifiers so each statement can run inside a batched transaction.
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let buf = "";
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        buf += "\n";
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }

    if (!inSingle && !inDouble) {
      if (ch === "-" && next === "-") {
        inLineComment = true;
        i++;
        continue;
      }
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        i++;
        continue;
      }
      if (ch === ";") {
        const stmt = buf.trim();
        if (stmt) statements.push(stmt);
        buf = "";
        continue;
      }
    }

    if (ch === "'" && !inDouble) {
      if (inSingle && next === "'") {
        buf += "''";
        i++;
        continue;
      }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      if (inDouble && next === '"') {
        buf += '""';
        i++;
        continue;
      }
      inDouble = !inDouble;
    }

    buf += ch;
  }

  const tail = buf.trim();
  if (tail) statements.push(tail);
  return statements;
}

export async function runSchemaMigrations(
  client: DbClient,
  migrationsDir: string = DEFAULT_MIGRATIONS_DIR
): Promise<SchemaMigrationResult> {
  await client.execute(
    "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)"
  );

  const existing = await client.execute("SELECT version, name FROM schema_migrations ORDER BY version");
  const appliedVersions = new Set<number>(existing.rows.map((r) => Number(r[0])));

  if (!fs.existsSync(migrationsDir)) {
    return { applied: [], alreadyApplied: [] };
  }

  const files = fs
    .readdirSync(migrationsDir)
    .map((filename) => {
      const m = filename.match(MIGRATION_FILE_RE);
      return m ? { version: Number(m[1]), filename } : null;
    })
    .filter((x): x is { version: number; filename: string } => Boolean(x))
    .sort((a, b) => a.version - b.version || a.filename.localeCompare(b.filename));

  const applied: string[] = [];
  const alreadyApplied: string[] = [];

  const ALTER_ADD_COL_RE = /^ALTER\s+TABLE\s+["`]?([a-zA-Z_][a-zA-Z0-9_]*)["`]?\s+ADD\s+COLUMN\s+["`]?([a-zA-Z_][a-zA-Z0-9_]*)["`]?\b/i;

  for (const file of files) {
    if (appliedVersions.has(file.version)) {
      alreadyApplied.push(file.filename);
      continue;
    }
    const rawSql = fs.readFileSync(path.join(migrationsDir, file.filename), "utf8");
    const parsedSql = splitSqlStatements(rawSql);
    const stmts: Statement[] = [];
    const tableColsCache = new Map<string, Set<string>>();
    for (const sql of parsedSql) {
      const m = sql.match(ALTER_ADD_COL_RE);
      if (m) {
        const table = m[1];
        const col = m[2].toLowerCase();
        let cols = tableColsCache.get(table);
        if (!cols) {
          const info = await client.execute(`PRAGMA table_info(${table})`);
          cols = new Set(info.rows.map((r) => String(r[1]).toLowerCase()));
          tableColsCache.set(table, cols);
        }
        if (cols.has(col)) continue;
        cols.add(col);
      }
      stmts.push({ sql });
    }
    stmts.push({
      sql: "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
      args: [file.version, file.filename, new Date().toISOString()],
    });
    await client.transaction(stmts);
    appliedVersions.add(file.version);
    applied.push(file.filename);
  }

  return { applied, alreadyApplied };
}

export function deterministicWorkId(kind: "paper" | "screening", legacyId: string): string {
  const digest = createHash("sha256").update(`${kind}:${legacyId}`).digest("hex").slice(0, 16);
  return `wrk_${digest}`;
}

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const int = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : null);

function parseJsonObject<T>(raw: SqlValue | undefined): Partial<T> {
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Partial<T>) : {};
  } catch {
    return {};
  }
}

function normalizeOpenAlexId(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.replace(/^https?:\/\/openalex\.org\//i, "").trim();
  return trimmed || undefined;
}

function collectIdentifiers(src: {
  doi?: string | null;
  arxiv_id?: string | null;
  openalex_id?: string | null;
  s2_id?: string | null;
  eric_id?: string | null;
  zotero_item_key?: string | null;
}): Array<{ scheme: IdentifierScheme; value: string }> {
  const out: Array<{ scheme: IdentifierScheme; value: string }> = [];
  const doi = normalizeDoi(src.doi);
  if (doi) out.push({ scheme: "doi", value: doi });
  const arxiv = normalizeArxivId(src.arxiv_id);
  if (arxiv) out.push({ scheme: "arxiv", value: arxiv });
  const openalex = normalizeOpenAlexId(src.openalex_id);
  if (openalex) out.push({ scheme: "openalex", value: openalex });
  const s2 = str(src.s2_id?.trim());
  if (s2) out.push({ scheme: "s2", value: s2 });
  const eric = str(src.eric_id?.trim());
  if (eric) out.push({ scheme: "eric", value: eric });
  const zoteroItem = str(src.zotero_item_key?.trim());
  if (zoteroItem) out.push({ scheme: "zotero_item", value: zoteroItem });
  return out;
}

function lifecycleForPaper(paper: Partial<Paper>, readingTier: string | null): WorkLifecycleStatus {
  const tier = readingTier ?? paper.reading_tier ?? null;
  if (tier === "excluded") return "excluded";
  return "included";
}

function lifecycleForScreening(decision: string | null): WorkLifecycleStatus {
  switch (decision) {
    case "include":
      return "included";
    case "exclude":
      return "excluded";
    case "needs_abstract":
      return "needs_abstract";
    case "deferred":
      return "deferred";
    default:
      return "candidate";
  }
}

async function tableExists(client: DbClient, name: string): Promise<boolean> {
  const res = await client.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", [name]);
  return res.rows.length > 0;
}

/** Rows of `table` whose `keyColumn` is one of `ids`, fetched in batches. */
async function selectWhereIn(
  client: DbClient,
  table: string,
  columns: string[],
  keyColumn: string,
  ids: Iterable<string>
): Promise<Array<Record<string, SqlValue>>> {
  const all = [...new Set(ids)];
  const out: Array<Record<string, SqlValue>> = [];
  for (let i = 0; i < all.length; i += 200) {
    const batch = all.slice(i, i + 200);
    const res = await client.execute(
      `SELECT rowid, ${columns.join(", ")} FROM ${table} WHERE ${keyColumn} IN (${batch.map(() => "?").join(", ")})`,
      batch
    );
    for (const row of res.rows) {
      const rec: Record<string, SqlValue> = { _rowid: row[0] };
      columns.forEach((c, j) => (rec[c] = row[j + 1]));
      out.push(rec);
    }
  }
  // The full backfill reads in rowid order, and which row claims an identifier first (or is a paper's
  // primary screening record) depends on it: keep the same order here.
  return out.sort((a, b) => Number(a._rowid) - Number(b._rowid));
}

/** Above this many ids a scoped refresh costs about as much as the full backfill, so it runs that instead. */
const MAX_SCOPED_IDS = 2000;

/**
 * Which legacy rows to project into works. Without a scope every row is projected (the full backfill).
 * With one, only these papers and screening records (and the records linked to them) are: what
 * `lit db push` uses after writing, so works stays in step without rewriting every row.
 */
export interface UnifiedWorksScope {
  /** Papers inserted, updated or deleted. */
  paperIds?: Iterable<string>;
  /** Screening records inserted, updated or deleted. */
  screeningIds?: Iterable<string>;
}

export async function backfillUnifiedWorks(client: DbClient, scope?: UnifiedWorksScope): Promise<BackfillUnifiedWorksResult> {
  const now = new Date().toISOString();

  const paperColumns = [
    "id",
    "title",
    "year",
    "venue",
    "doi",
    "arxiv_id",
    "work_type",
    "discipline",
    "reading_tier",
    "read_depth",
    "zotero_item_key",
    "zotero_pdf_key",
    "citation_count",
    "has_abstract",
    "data",
    "updated_at",
  ];
  const screeningColumns = [
    "id",
    "paper_id",
    "run_id",
    "stage",
    "decision",
    "reason",
    "decided_by",
    "date",
    "title",
    "doi",
    "has_abstract",
    "data",
  ];
  const decisionColumns = ["id", "decision", "note", "decided_at", "applied_at"];
  const hasDecisionsTable = await tableExists(client, "screening_decisions");
  const hasRetiredAt = await worksHasRetiredAt(client);

  const existingWorksRows = await client.selectAll("works", [
    "work_id",
    "legacy_paper_id",
    "legacy_screening_id",
    ...(hasRetiredAt ? ["retired_at"] : []),
  ]);
  let papersRows: Array<Record<string, SqlValue>>;
  let screeningRows: Array<Record<string, SqlValue>>;
  let decisionRows: Array<Record<string, SqlValue>>;
  const scopePaperIds = new Set(scope?.paperIds ?? []);
  const scopeScreeningIds = new Set(scope?.screeningIds ?? []);
  const scoped = scope !== undefined && scopePaperIds.size + scopeScreeningIds.size <= MAX_SCOPED_IDS;
  // The legacy ids this run projects: a work that names one of them and is not written now is retired.
  const paperIdsInScope = new Set(scopePaperIds);
  if (!scoped) {
    papersRows = await client.selectAll("papers", paperColumns);
    screeningRows = await client.selectAll("screening_log", screeningColumns);
    decisionRows = hasDecisionsTable ? await client.selectAll("screening_decisions", decisionColumns) : [];
  } else {
    // A screening record linked to a paper is projected onto that paper's work, so take the paper too;
    // and a paper brings every screening record linked to it (their identifiers and events).
    // A screening record that moved, was unlinked or was deleted also changes the work of the paper it
    // was the primary record of, so that paper comes too; deleted ids project whatever now links to them.
    const scopedScreening = await selectWhereIn(client, "screening_log", screeningColumns, "id", scopeScreeningIds);
    for (const s of scopedScreening) {
      const pid = str(s.paper_id);
      if (pid) paperIdsInScope.add(pid);
    }
    for (const w of existingWorksRows) {
      const ls = str(w.legacy_screening_id);
      const lp = str(w.legacy_paper_id);
      if (ls && lp && scopeScreeningIds.has(ls)) paperIdsInScope.add(lp);
    }
    papersRows = await selectWhereIn(client, "papers", paperColumns, "id", paperIdsInScope);
    const linked = await selectWhereIn(client, "screening_log", screeningColumns, "paper_id", paperIdsInScope);
    const byId = new Map<string, Record<string, SqlValue>>();
    for (const s of [...scopedScreening, ...linked]) byId.set(String(s.id), s);
    screeningRows = [...byId.values()].sort((a, b) => Number(a._rowid) - Number(b._rowid));
    decisionRows = hasDecisionsTable
      ? await selectWhereIn(client, "screening_decisions", decisionColumns, "id", [...byId.keys(), ...papersRows.map((p) => String(p.id))])
      : [];
  }


  const existingIdentifierRows = await client.selectAll("work_identifiers", ["scheme", "value", "work_id"]);
  const existingConflictRows = await client.selectAll("work_identifier_conflicts", [
    "scheme",
    "value",
    "existing_work_id",
    "incoming_legacy_id",
  ]);

  const existingWorkByPaperId = new Map<string, string>();
  for (const row of existingWorksRows) {
    const workId = String(row.work_id);
    const lp = str(row.legacy_paper_id);
    if (lp) existingWorkByPaperId.set(lp, workId);
  }

  const claimedIdentifiers = new Map<string, string>();
  for (const row of existingIdentifierRows) {
    claimedIdentifiers.set(`${String(row.scheme)}\0${String(row.value)}`, String(row.work_id));
  }
  const recordedConflicts = new Set<string>();
  for (const row of existingConflictRows) {
    recordedConflicts.add(
      `${String(row.scheme)}\0${String(row.value)}\0${String(row.existing_work_id)}\0${String(row.incoming_legacy_id)}`
    );
  }

  const paperIds = new Set(papersRows.map((r) => String(r.id)));

  // Map paper_id -> linked screening_log rows (preferring included or earliest row for legacy_screening_id)
  const linkedScreeningByPaper = new Map<string, Array<Record<string, SqlValue>>>();
  for (const s of screeningRows) {
    const pid = str(s.paper_id);
    if (pid && paperIds.has(pid)) {
      const list = linkedScreeningByPaper.get(pid) ?? [];
      list.push(s);
      linkedScreeningByPaper.set(pid, list);
    }
  }

  const workStmts: Statement[] = [];
  const identifierStmts: Statement[] = [];
  const conflictStmts: Statement[] = [];
  const eventStmts: Statement[] = [];
  let identifiersInserted = 0;
  let conflictsRecorded = 0;

  const claimIdentifiers = (
    workId: string,
    incomingLegacyId: string,
    ids: Array<{ scheme: IdentifierScheme; value: string }>
  ) => {
    for (const { scheme, value } of ids) {
      const key = `${scheme}\0${value}`;
      const existingWorkId = claimedIdentifiers.get(key);
      if (!existingWorkId) {
        claimedIdentifiers.set(key, workId);
        identifierStmts.push({
          sql: "INSERT INTO work_identifiers (scheme, value, work_id) VALUES (?, ?, ?) ON CONFLICT(scheme, value) DO NOTHING",
          args: [scheme, value, workId],
        });
        identifiersInserted++;
      } else if (existingWorkId !== workId) {
        const cKey = `${scheme}\0${value}\0${existingWorkId}\0${incomingLegacyId}`;
        if (!recordedConflicts.has(cKey)) {
          recordedConflicts.add(cKey);
          conflictStmts.push({
            sql: "INSERT INTO work_identifier_conflicts (scheme, value, existing_work_id, incoming_legacy_id, detected_at) VALUES (?, ?, ?, ?, ?)",
            args: [scheme, value, existingWorkId, incomingLegacyId, now],
          });
          conflictsRecorded++;
        }
      }
    }
  };

  const workUpsertSql = `
    INSERT INTO works (
      work_id, citekey, legacy_paper_id, legacy_screening_id, lifecycle_status,
      title, year, venue, work_type, discipline, reading_tier, read_depth,
      has_abstract, citation_count, zotero_item_key, zotero_pdf_key, data,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(work_id) DO UPDATE SET
      citekey = excluded.citekey,
      legacy_paper_id = excluded.legacy_paper_id,
      legacy_screening_id = excluded.legacy_screening_id,
      lifecycle_status = excluded.lifecycle_status,
      title = excluded.title,
      year = excluded.year,
      venue = excluded.venue,
      work_type = excluded.work_type,
      discipline = excluded.discipline,
      reading_tier = excluded.reading_tier,
      read_depth = excluded.read_depth,
      has_abstract = excluded.has_abstract,
      citation_count = excluded.citation_count,
      zotero_item_key = excluded.zotero_item_key,
      zotero_pdf_key = excluded.zotero_pdf_key,
      data = excluded.data,
      updated_at = excluded.updated_at${hasRetiredAt ? ", retired_at = NULL" : ""}
  `;

  const paperWorkIdById = new Map<string, string>();
  const screeningWorkIdById = new Map<string, string>();
  // Works that belong to a paper (in the table, or given to one in this run) are never handed to a
  // standalone screening record or to another paper.
  const paperOwnedWorkIds = new Set<string>();
  const unownedWorkByScreeningId = new Map<string, string>();
  for (const row of existingWorksRows) {
    const ls = str(row.legacy_screening_id);
    if (str(row.legacy_paper_id)) paperOwnedWorkIds.add(String(row.work_id));
    else if (ls) unownedWorkByScreeningId.set(ls, String(row.work_id));
  }
  const claimedWorkIds = new Set<string>();

  for (const p of papersRows) {
    const paperId = String(p.id);
    const parsed = parseJsonObject<Paper>(p.data);
    const linkedList = linkedScreeningByPaper.get(paperId) ?? [];
    const primaryLinked =
      linkedList.find((s) => str(s.decision) === "include") ?? linkedList[0] ?? null;
    const primaryScreeningId = primaryLinked ? str(primaryLinked.id) : null;

    // A paper keeps its work; a new paper takes over the work of its primary screening record only
    // when that work belongs to no paper (a record moved from another paper leaves that paper its work).
    let workId = existingWorkByPaperId.get(paperId);
    if (!workId && primaryScreeningId) {
      const candidate = unownedWorkByScreeningId.get(primaryScreeningId);
      if (candidate && !claimedWorkIds.has(candidate)) workId = candidate;
    }
    if (!workId) {
      workId = deterministicWorkId("paper", paperId);
    }
    claimedWorkIds.add(workId);
    paperWorkIdById.set(paperId, workId);
    for (const ls of linkedList) {
      screeningWorkIdById.set(String(ls.id), workId);
    }

    const title = str(p.title) ?? str(parsed.title) ?? paperId;
    const year = int(p.year) ?? int(parsed.year);
    const venue = str(p.venue) ?? str(parsed.venue);
    const workType = str(p.work_type) ?? str(parsed.work_type);
    const discipline = str(p.discipline) ?? str(parsed.discipline);
    const readingTier = str(p.reading_tier) ?? str(parsed.reading_tier);
    const readDepth = str(p.read_depth) ?? str(parsed.read_depth);
    const hasAbs =
      int(p.has_abstract) ?? (typeof parsed.abstract === "string" && hasUsableAbstract(parsed.abstract) ? 1 : 0);
    const citationCount = int(p.citation_count) ?? int(parsed.citation_count);
    const zoteroItemKey = str(p.zotero_item_key) ?? str(parsed.zotero_item_key);
    const zoteroPdfKey = str(p.zotero_pdf_key) ?? str(parsed.zotero_pdf_key);
    const updatedAt = str(p.updated_at) ?? str(parsed.updated_at) ?? now;
    const createdAt = str(parsed.created_at) ?? updatedAt;
    const data = typeof p.data === "string" && p.data ? p.data : JSON.stringify(parsed);

    workStmts.push({
      sql: workUpsertSql,
      args: [
        workId,
        paperId,
        paperId,
        primaryScreeningId,
        lifecycleForPaper(parsed, readingTier),
        title,
        year,
        venue,
        workType,
        discipline,
        readingTier,
        readDepth,
        hasAbs,
        citationCount,
        zoteroItemKey,
        zoteroPdfKey,
        data,
        createdAt,
        updatedAt,
      ],
    });

    claimIdentifiers(
      workId,
      paperId,
      collectIdentifiers({
        doi: str(p.doi) ?? str(parsed.doi),
        arxiv_id: str(p.arxiv_id) ?? str(parsed.arxiv_id),
        openalex_id: str(parsed.openalex_id),
        s2_id: str(parsed.s2_id),
        eric_id: str(parsed.eric_id),
        zotero_item_key: zoteroItemKey,
      })
    );
  }

  for (const s of screeningRows) {
    const screeningId = String(s.id);
    const parsed = parseJsonObject<ScreeningDecision & { openalex_id?: string; s2_id?: string }>(s.data);
    const linkedPaperId = str(s.paper_id);
    const linkedWorkId = linkedPaperId ? paperWorkIdById.get(linkedPaperId) : undefined;

    if (linkedWorkId) {
      screeningWorkIdById.set(screeningId, linkedWorkId);
      claimIdentifiers(
        linkedWorkId,
        screeningId,
        collectIdentifiers({
          doi: str(s.doi) ?? str(parsed.doi),
          arxiv_id: str(parsed.arxiv_id),
          openalex_id: str(parsed.openalex_id),
          s2_id: str(parsed.s2_id),
          eric_id: str(parsed.eric_id),
          zotero_item_key: str(parsed.zotero_item_key),
        })
      );
      continue;
    }

    // A record that was a paper's primary record (and is now unlinked, or its paper deleted) leaves
    // that work to the paper and gets a work of its own. Its deterministic id may itself be the paper's
    // (the paper took over the record's work when it was linked), hence the salted ids, tried until one is free.
    const previous = unownedWorkByScreeningId.get(screeningId);
    const free = (id: string) => !paperOwnedWorkIds.has(id) && !claimedWorkIds.has(id);
    let workId = previous && free(previous) ? previous : deterministicWorkId("screening", screeningId);
    for (let n = 1; !free(workId); n++) {
      workId = deterministicWorkId("screening", n === 1 ? `${screeningId}#unlinked` : `${screeningId}#unlinked${n}`);
    }
    claimedWorkIds.add(workId);
    screeningWorkIdById.set(screeningId, workId);

    const title = str(s.title) ?? str(parsed.title) ?? screeningId;
    const year = int(parsed.year);
    const venue = str(parsed.venue);
    const hasAbs =
      int(s.has_abstract) ?? (typeof parsed.abstract === "string" && hasUsableAbstract(parsed.abstract) ? 1 : 0);
    const citationCount = int(parsed.citation_count);
    const zoteroItemKey = str(parsed.zotero_item_key);
    const zoteroPdfKey = str(parsed.zotero_pdf_key);
    const updatedAt = str(s.date) ?? str(parsed.date) ?? now;
    const createdAt = str(parsed.zotero_added_at) ?? updatedAt;
    const data = typeof s.data === "string" && s.data ? s.data : JSON.stringify(parsed);

    workStmts.push({
      sql: workUpsertSql,
      args: [
        workId,
        null,
        null,
        screeningId,
        lifecycleForScreening(str(s.decision) ?? str(parsed.decision)),
        title,
        year,
        venue,
        "paper",
        null,
        null,
        null,
        hasAbs,
        citationCount,
        zoteroItemKey,
        zoteroPdfKey,
        data,
        createdAt,
        updatedAt,
      ],
    });

    claimIdentifiers(
      workId,
      screeningId,
      collectIdentifiers({
        doi: str(s.doi) ?? str(parsed.doi),
        arxiv_id: str(parsed.arxiv_id),
        openalex_id: str(parsed.openalex_id),
        s2_id: str(parsed.s2_id),
        eric_id: str(parsed.eric_id),
        zotero_item_key: zoteroItemKey,
      })
    );
  }

  const eventUpsertSql = `
    INSERT INTO screening_events (id, work_id, run_id, stage, decision, reason, decided_by, note, occurred_at, data)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      work_id = excluded.work_id,
      run_id = excluded.run_id,
      stage = excluded.stage,
      decision = excluded.decision,
      reason = excluded.reason,
      decided_by = excluded.decided_by,
      note = excluded.note,
      occurred_at = excluded.occurred_at,
      data = excluded.data
  `;

  for (const s of screeningRows) {
    const screeningId = String(s.id);
    const workId = screeningWorkIdById.get(screeningId);
    if (!workId) continue;
    const parsed = parseJsonObject<ScreeningDecision>(s.data);
    const data = typeof s.data === "string" && s.data ? s.data : JSON.stringify(parsed);
    eventStmts.push({
      sql: eventUpsertSql,
      args: [
        `scr:${screeningId}`,
        workId,
        str(s.run_id) ?? str(parsed.run_id),
        str(s.stage) ?? str(parsed.stage),
        str(s.decision) ?? str(parsed.decision),
        str(s.reason) ?? str(parsed.reason),
        str(s.decided_by) ?? str(parsed.decided_by),
        str(parsed.rationale),
        str(s.date) ?? str(parsed.date) ?? now,
        data,
      ],
    });
  }

  for (const d of decisionRows) {
    const decisionId = String(d.id);
    const workId = screeningWorkIdById.get(decisionId) ?? paperWorkIdById.get(decisionId);
    if (!workId) continue;
    const decidedAt = str(d.decided_at) ?? now;
    const payload = {
      id: decisionId,
      decision: str(d.decision),
      note: str(d.note),
      decided_at: decidedAt,
      applied_at: str(d.applied_at),
    };
    eventStmts.push({
      sql: eventUpsertSql,
      args: [
        `dec:${decisionId}:${decidedAt}`,
        workId,
        null,
        "human_screening",
        str(d.decision),
        null,
        "human_verified",
        str(d.note),
        decidedAt,
        JSON.stringify(payload),
      ],
    });
  }

  // Retire the works this run would have written had their rows still projected onto them. In a scoped
  // run that is the works naming an in-scope id; a full run checks every work.
  const writtenWorkIds = new Set(workStmts.map((st) => String(st.args![0])));
  const retireStmts: Statement[] = [];
  if (hasRetiredAt) {
    // Every record read in this run is projected (a returning paper brings records that had works of
    // their own while it was gone), as is every in-scope id, deleted ones included.
    const screeningIdsInRun = new Set([...scopeScreeningIds, ...screeningRows.map((r) => String(r.id))]);
    for (const w of existingWorksRows) {
      const workId = String(w.work_id);
      if (writtenWorkIds.has(workId) || str(w.retired_at)) continue;
      const lp = str(w.legacy_paper_id);
      const ls = str(w.legacy_screening_id);
      // A paper's work is decided by its paper alone (a deleted paper is always in scope); a lone
      // record's work by its record.
      const inScope = !scoped || (lp !== null ? paperIdsInScope.has(lp) : ls !== null && screeningIdsInRun.has(ls));
      if (!inScope) continue;
      retireStmts.push({ sql: "UPDATE works SET retired_at = ? WHERE work_id = ? AND retired_at IS NULL", args: [now, workId] });
    }
  }

  await client.writeChunked([...workStmts, ...retireStmts]);
  await client.writeChunked([...identifierStmts, ...conflictStmts, ...eventStmts]);

  // Keep reading_list.work_id and screening_decisions.work_id linked to live works when those columns exist.
  const liveFilter = hasRetiredAt ? "w.retired_at IS NULL AND " : "";
  const [rlCols, sdCols] = await Promise.all([
    client.execute("PRAGMA table_info(reading_list)"),
    client.execute("PRAGMA table_info(screening_decisions)"),
  ]);
  const linkStmts: Statement[] = [];
  if (rlCols.rows.some((r) => String(r[1]) === "work_id")) {
    linkStmts.push({
      sql: `UPDATE reading_list
            SET work_id = COALESCE(
              (SELECT w.work_id FROM works w WHERE ${liveFilter}w.work_id = reading_list.item_id LIMIT 1),
              (SELECT w.work_id FROM works w WHERE ${liveFilter}w.legacy_paper_id = reading_list.item_id ORDER BY w.work_id LIMIT 1),
              (SELECT w.work_id FROM works w WHERE ${liveFilter}w.citekey = reading_list.item_id ORDER BY w.work_id LIMIT 1),
              (SELECT w.work_id FROM works w WHERE ${liveFilter}w.legacy_screening_id = reading_list.item_id ORDER BY w.work_id LIMIT 1)
            )
            WHERE work_id IS NULL${hasRetiredAt ? " OR EXISTS (SELECT 1 FROM works w WHERE w.work_id = reading_list.work_id AND w.retired_at IS NOT NULL)" : ""}`,
    });
  }
  if (sdCols.rows.some((r) => String(r[1]) === "work_id")) {
    linkStmts.push({
      sql: `UPDATE screening_decisions
            SET work_id = COALESCE(
              (SELECT w.work_id FROM works w WHERE ${liveFilter}w.work_id = screening_decisions.id LIMIT 1),
              (SELECT w.work_id FROM works w WHERE ${liveFilter}w.legacy_screening_id = screening_decisions.id ORDER BY w.work_id LIMIT 1),
              (SELECT w.work_id FROM works w WHERE ${liveFilter}w.legacy_paper_id = screening_decisions.id ORDER BY w.work_id LIMIT 1)
            )
            WHERE work_id IS NULL${hasRetiredAt ? " OR EXISTS (SELECT 1 FROM works w WHERE w.work_id = screening_decisions.work_id AND w.retired_at IS NOT NULL)" : ""}`,
    });
  }
  if (linkStmts.length > 0) {
    await client.transaction(linkStmts);
  }

  return {
    worksUpserted: workStmts.length,
    worksRetired: retireStmts.length,
    identifiersInserted,
    conflictsRecorded,
    screeningEventsUpserted: eventStmts.length,
  };
}

async function worksHasRetiredAt(client: DbClient): Promise<boolean> {
  const res = await client.execute("SELECT 1 FROM pragma_table_info('works') WHERE name = 'retired_at'");
  return res.rows.length > 0;
}

export async function verifyUnifiedWorks(client: DbClient): Promise<VerifyUnifiedWorksResult> {
  const papers = await client.selectAll("papers", ["id"]);
  const screening = await client.selectAll("screening_log", ["id", "paper_id"]);
  const hasRetiredAt = await worksHasRetiredAt(client);
  const works = await client.selectAll("works", [
    "work_id",
    "legacy_paper_id",
    "legacy_screening_id",
    ...(hasRetiredAt ? ["retired_at"] : []),
  ]);

  let missingPapers = 0;
  let missingScreening = 0;
  let staleWorks = 0;
  let duplicateLiveWorks = 0;
  if (hasRetiredAt) {
    // The live works must mirror the legacy rows exactly: one per paper, one per record not linked to
    // an existing paper (a record whose paper is gone is projected on its own), and nothing else.
    const paperIds = new Set(papers.map((p) => str(p.id)).filter((id): id is string => id !== null));
    const loneScreeningIds = new Set<string>();
    for (const s of screening) {
      const pid = str(s.paper_id);
      if (!(pid && paperIds.has(pid))) loneScreeningIds.add(String(s.id));
    }
    const livePerPaper = new Map<string, number>();
    const livePerLone = new Map<string, number>();
    for (const w of works) {
      if (str(w.retired_at)) continue;
      const lp = str(w.legacy_paper_id);
      const ls = str(w.legacy_screening_id);
      if (lp) {
        if (paperIds.has(lp)) livePerPaper.set(lp, (livePerPaper.get(lp) ?? 0) + 1);
        else staleWorks++;
      } else if (ls && loneScreeningIds.has(ls)) {
        livePerLone.set(ls, (livePerLone.get(ls) ?? 0) + 1);
      } else {
        staleWorks++;
      }
    }
    for (const id of paperIds) {
      const n = livePerPaper.get(id) ?? 0;
      if (n === 0) missingPapers++;
      else if (n > 1) duplicateLiveWorks += n - 1;
    }
    for (const id of loneScreeningIds) {
      const n = livePerLone.get(id) ?? 0;
      if (n === 0) missingScreening++;
      else if (n > 1) duplicateLiveWorks += n - 1;
    }
  } else {
    const coveredPaperIds = new Set<string>();
    const coveredScreeningIds = new Set<string>();
    for (const w of works) {
      const lp = str(w.legacy_paper_id);
      const ls = str(w.legacy_screening_id);
      if (lp) coveredPaperIds.add(lp);
      if (ls) coveredScreeningIds.add(ls);
    }
    for (const p of papers) {
      if (!coveredPaperIds.has(String(p.id))) missingPapers++;
    }
    for (const s of screening) {
      const sid = String(s.id);
      const pid = str(s.paper_id);
      if (!coveredScreeningIds.has(sid) && !(pid && coveredPaperIds.has(pid))) missingScreening++;
    }
  }

  const idCountRes = await client.execute("SELECT count(*) FROM work_identifiers");
  const conflictCountRes = await client.execute("SELECT count(*) FROM work_identifier_conflicts");
  const fkRes = await client.execute("PRAGMA foreign_key_check");

  const identifiersCount = Number(idCountRes.rows[0]?.[0] ?? 0);
  const conflictsCount = Number(conflictCountRes.rows[0]?.[0] ?? 0);
  const fkViolations = fkRes.rows.length;

  return {
    ok: missingPapers === 0 && missingScreening === 0 && fkViolations === 0 && staleWorks === 0 && duplicateLiveWorks === 0,
    papersCount: papers.length,
    screeningCount: screening.length,
    worksCount: works.length,
    identifiersCount,
    conflictsCount,
    fkViolations,
    staleWorks,
    duplicateLiveWorks,
  };
}
