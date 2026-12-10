import { randomBytes } from "node:crypto";
import { hasUsableAbstract } from "@lit-workbench/core/abstractPolicy";
import { normalizeArxivId, normalizeDoi } from "./config.ts";
import { openDb, type DbClient, type SqlValue, type Statement } from "./db.ts";
import { deterministicWorkId, type IdentifierScheme, type WorkLifecycleStatus } from "./migrations.ts";

export type { IdentifierScheme, WorkLifecycleStatus } from "./migrations.ts";

export const WORK_LIFECYCLE_STATUSES: readonly WorkLifecycleStatus[] = [
  "candidate",
  "needs_abstract",
  "included",
  "excluded",
  "deferred",
] as const;

const STATUS_SET = new Set<string>(WORK_LIFECYCLE_STATUSES);

const WORKS_COLUMNS = [
  "work_id",
  "citekey",
  "legacy_paper_id",
  "legacy_screening_id",
  "lifecycle_status",
  "title",
  "year",
  "venue",
  "work_type",
  "discipline",
  "reading_tier",
  "read_depth",
  "has_abstract",
  "citation_count",
  "zotero_item_key",
  "zotero_pdf_key",
  "data",
  "created_at",
  "updated_at",
] as const;

export interface WorkIdentifier {
  scheme: IdentifierScheme | (string & {});
  value: string;
}

export interface ScreeningEventRecord {
  id: string;
  work_id: string;
  run_id: string | null;
  stage: string | null;
  decision: string | null;
  reason: string | null;
  decided_by: string | null;
  note: string | null;
  occurred_at: string;
  data: Record<string, unknown>;
}

export interface WorkRecord {
  work_id: string;
  citekey: string | null;
  legacy_paper_id: string | null;
  legacy_screening_id: string | null;
  lifecycle_status: WorkLifecycleStatus;
  title: string;
  year: number | null;
  venue: string | null;
  work_type: string | null;
  discipline: string | null;
  reading_tier: string | null;
  read_depth: string | null;
  has_abstract: boolean;
  citation_count: number | null;
  zotero_item_key: string | null;
  zotero_pdf_key: string | null;
  data: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface WorkDetail extends WorkRecord {
  identifiers: WorkIdentifier[];
  screening_events: ScreeningEventRecord[];
}

export interface WorkListFilter {
  status?: WorkLifecycleStatus | WorkLifecycleStatus[];
  discipline?: string;
  search?: string;
  limit?: number;
  offset?: number;
}

export interface WorkUpsertInput {
  work_id?: string;
  citekey?: string | null;
  legacy_paper_id?: string | null;
  legacy_screening_id?: string | null;
  lifecycle_status: WorkLifecycleStatus;
  title: string;
  year?: number | null;
  venue?: string | null;
  work_type?: string | null;
  discipline?: string | null;
  reading_tier?: string | null;
  read_depth?: string | null;
  has_abstract?: boolean | number;
  citation_count?: number | null;
  zotero_item_key?: string | null;
  zotero_pdf_key?: string | null;
  data?: Record<string, unknown> | string;
  created_at?: string;
  updated_at?: string;
}

export interface IdentifierConflict {
  scheme: string;
  value: string;
  existing_work_id: string;
  incoming_legacy_id: string;
  detected_at: string;
}

export interface WorkUpsertResult {
  work: WorkDetail;
  created: boolean;
  identifiersInserted: number;
  conflicts: IdentifierConflict[];
}

export interface TransitionEventInput {
  id?: string;
  run_id?: string | null;
  stage?: string | null;
  decision?: string | null;
  reason?: string | null;
  decided_by?: string | null;
  note?: string | null;
  occurred_at?: string;
  data?: Record<string, unknown>;
}

export interface TransitionStatusResult {
  work: WorkDetail;
  previousStatus: WorkLifecycleStatus;
  event: ScreeningEventRecord;
}

export interface RenameCitekeyResult {
  work: WorkDetail;
  previousCitekey: string | null;
  citekey: string;
}

const str = (v: SqlValue | undefined): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: SqlValue | undefined): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function parseJsonRecord(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function assertValidStatus(status: string): WorkLifecycleStatus {
  if (!STATUS_SET.has(status)) {
    throw new Error(
      `Invalid lifecycle_status "${status}". Expected one of: ${WORK_LIFECYCLE_STATUSES.join(", ")}.`
    );
  }
  return status as WorkLifecycleStatus;
}

export function normalizeIdentifierValue(scheme: string, raw: string): string {
  const s = scheme.trim().toLowerCase();
  const v = raw.trim();
  if (!v) return "";
  if (s === "doi") {
    return normalizeDoi(v) ?? v.toLowerCase().replace(/^https?:\/\/(dx\.)?doi\.org\//i, "").replace(/^doi:\s*/i, "");
  }
  if (s === "arxiv") {
    return normalizeArxivId(v) ?? v.toLowerCase().replace(/^arxiv:/i, "").replace(/v\d+$/, "");
  }
  if (s === "openalex") {
    return v.replace(/^https?:\/\/openalex\.org\//i, "").trim();
  }
  return v;
}

function escapeLike(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function rowToWorkRecord(row: SqlValue[]): WorkRecord {
  return {
    work_id: String(row[0]),
    citekey: str(row[1]),
    legacy_paper_id: str(row[2]),
    legacy_screening_id: str(row[3]),
    lifecycle_status: assertValidStatus(String(row[4])),
    title: String(row[5]),
    year: num(row[6]),
    venue: str(row[7]),
    work_type: str(row[8]),
    discipline: str(row[9]),
    reading_tier: str(row[10]),
    read_depth: str(row[11]),
    has_abstract: Boolean(Number(row[12] ?? 0)),
    citation_count: num(row[13]),
    zotero_item_key: str(row[14]),
    zotero_pdf_key: str(row[15]),
    data: parseJsonRecord(row[16]),
    created_at: String(row[17]),
    updated_at: String(row[18]),
  };
}

function rowToScreeningEvent(row: SqlValue[]): ScreeningEventRecord {
  return {
    id: String(row[0]),
    work_id: String(row[1]),
    run_id: str(row[2]),
    stage: str(row[3]),
    decision: str(row[4]),
    reason: str(row[5]),
    decided_by: str(row[6]),
    note: str(row[7]),
    occurred_at: String(row[8]),
    data: parseJsonRecord(row[9]),
  };
}

export class WorkRepository {
  private readonly db: DbClient;

  constructor(db: DbClient) {
    this.db = db;
  }

  private async hydrateWork(record: WorkRecord): Promise<WorkDetail> {
    const [idRes, evtRes] = await Promise.all([
      this.db.execute(
        "SELECT scheme, value FROM work_identifiers WHERE work_id = ? ORDER BY scheme ASC, value ASC",
        [record.work_id]
      ),
      this.db.execute(
        "SELECT id, work_id, run_id, stage, decision, reason, decided_by, note, occurred_at, data FROM screening_events WHERE work_id = ? ORDER BY occurred_at ASC, id ASC",
        [record.work_id]
      ),
    ]);
    return {
      ...record,
      identifiers: idRes.rows.map((r) => ({ scheme: String(r[0]), value: String(r[1]) })),
      screening_events: evtRes.rows.map(rowToScreeningEvent),
    };
  }

  async getById(workId: string): Promise<WorkDetail | null> {
    const res = await this.db.execute(
      `SELECT ${WORKS_COLUMNS.join(", ")} FROM works WHERE work_id = ? LIMIT 1`,
      [workId]
    );
    if (res.rows.length === 0) return null;
    return this.hydrateWork(rowToWorkRecord(res.rows[0]));
  }

  async getByCitekey(citekey: string): Promise<WorkDetail | null> {
    const res = await this.db.execute(
      `SELECT ${WORKS_COLUMNS.join(", ")} FROM works WHERE citekey = ? LIMIT 1`,
      [citekey]
    );
    if (res.rows.length === 0) return null;
    return this.hydrateWork(rowToWorkRecord(res.rows[0]));
  }

  async findByIdentifier(scheme: string, value: string): Promise<WorkDetail | null> {
    const normScheme = scheme.trim().toLowerCase();
    const normValue = normalizeIdentifierValue(normScheme, value);
    if (!normScheme || !normValue) return null;

    const selectCols = WORKS_COLUMNS.map((c) => `w.${c}`).join(", ");
    const res = await this.db.execute(
      `SELECT ${selectCols}
       FROM works w
       INNER JOIN work_identifiers wi ON wi.work_id = w.work_id
       WHERE wi.scheme = ? AND wi.value = ?
       LIMIT 1`,
      [normScheme, normValue]
    );
    if (res.rows.length === 0) return null;
    return this.hydrateWork(rowToWorkRecord(res.rows[0]));
  }

  async list(filter: WorkListFilter = {}): Promise<WorkRecord[]> {
    const where: string[] = [];
    const args: SqlValue[] = [];

    if (filter.status !== undefined) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      const valid = statuses.map((s) => assertValidStatus(s));
      if (valid.length === 1) {
        where.push("lifecycle_status = ?");
        args.push(valid[0]);
      } else if (valid.length > 1) {
        where.push(`lifecycle_status IN (${valid.map(() => "?").join(", ")})`);
        args.push(...valid);
      }
    }

    if (typeof filter.discipline === "string" && filter.discipline.trim()) {
      where.push("LOWER(COALESCE(discipline, '')) = LOWER(?)");
      args.push(filter.discipline.trim());
    }

    if (typeof filter.search === "string" && filter.search.trim()) {
      const pattern = `%${escapeLike(filter.search.trim().toLowerCase())}%`;
      where.push(
        "(LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(citekey, '')) LIKE ? ESCAPE '\\' OR LOWER(work_id) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(venue, '')) LIKE ? ESCAPE '\\')"
      );
      args.push(pattern, pattern, pattern, pattern);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    let limitSql = "";
    const hasLimit = filter.limit !== undefined && Number.isFinite(filter.limit) && filter.limit > 0;
    const hasOffset = filter.offset !== undefined && Number.isFinite(filter.offset) && filter.offset > 0;
    if (hasLimit) {
      limitSql = " LIMIT ?";
      args.push(Math.trunc(filter.limit!));
      if (hasOffset) {
        limitSql += " OFFSET ?";
        args.push(Math.trunc(filter.offset!));
      }
    } else if (hasOffset) {
      limitSql = " LIMIT -1 OFFSET ?";
      args.push(Math.trunc(filter.offset!));
    }

    const res = await this.db.execute(
      `SELECT ${WORKS_COLUMNS.join(", ")} FROM works ${whereSql} ORDER BY updated_at DESC, work_id ASC${limitSql}`,
      args
    );
    return res.rows.map(rowToWorkRecord);
  }

  async upsert(work: WorkUpsertInput, identifiers: WorkIdentifier[] = []): Promise<WorkUpsertResult> {
    const lifecycleStatus = assertValidStatus(work.lifecycle_status);
    const title = typeof work.title === "string" ? work.title.trim() : "";
    if (!title) {
      throw new Error("Work title must be a non-empty string.");
    }

    const workId =
      work.work_id?.trim() ||
      (work.legacy_paper_id?.trim()
        ? deterministicWorkId("paper", work.legacy_paper_id.trim())
        : work.legacy_screening_id?.trim()
          ? deterministicWorkId("screening", work.legacy_screening_id.trim())
          : `wrk_${randomBytes(8).toString("hex")}`);

    const existing = await this.getById(workId);
    const now = new Date().toISOString();
    const createdAt = work.created_at?.trim() || existing?.created_at || now;
    const updatedAt = work.updated_at?.trim() || now;

    const citekey = work.citekey !== undefined ? (work.citekey?.trim() || null) : (existing?.citekey ?? null);
    const legacyPaperId =
      work.legacy_paper_id !== undefined ? (work.legacy_paper_id?.trim() || null) : (existing?.legacy_paper_id ?? null);
    const legacyScreeningId =
      work.legacy_screening_id !== undefined
        ? (work.legacy_screening_id?.trim() || null)
        : (existing?.legacy_screening_id ?? null);
    const year = work.year !== undefined ? (work.year ?? null) : (existing?.year ?? null);
    const venue = work.venue !== undefined ? (work.venue ?? null) : (existing?.venue ?? null);
    const workType = work.work_type !== undefined ? (work.work_type ?? null) : (existing?.work_type ?? null);
    const discipline = work.discipline !== undefined ? (work.discipline ?? null) : (existing?.discipline ?? null);
    const readingTier = work.reading_tier !== undefined ? (work.reading_tier ?? null) : (existing?.reading_tier ?? null);
    const readDepth = work.read_depth !== undefined ? (work.read_depth ?? null) : (existing?.read_depth ?? null);
    const citationCount =
      work.citation_count !== undefined ? (work.citation_count ?? null) : (existing?.citation_count ?? null);
    const zoteroItemKey =
      work.zotero_item_key !== undefined ? (work.zotero_item_key ?? null) : (existing?.zotero_item_key ?? null);
    const zoteroPdfKey =
      work.zotero_pdf_key !== undefined ? (work.zotero_pdf_key ?? null) : (existing?.zotero_pdf_key ?? null);

    let dataObj: Record<string, unknown>;
    let dataJson: string;
    if (work.data !== undefined) {
      dataObj = parseJsonRecord(work.data);
      dataJson = typeof work.data === "string" ? work.data : JSON.stringify(dataObj);
    } else if (existing) {
      dataObj = existing.data;
      dataJson = JSON.stringify(existing.data);
    } else {
      dataObj = {};
      dataJson = "{}";
    }

    const hasAbs =
      work.has_abstract !== undefined
        ? work.has_abstract
          ? 1
          : 0
        : work.data !== undefined
          ? typeof dataObj.abstract === "string" && hasUsableAbstract(dataObj.abstract)
            ? 1
            : 0
          : existing?.has_abstract
            ? 1
            : 0;

    // Deduplicate and normalize incoming identifiers
    const normalizedIds: Array<{ scheme: string; value: string }> = [];
    const seenIds = new Set<string>();
    for (const item of identifiers) {
      const scheme = item.scheme.trim().toLowerCase();
      const value = normalizeIdentifierValue(scheme, item.value);
      if (!scheme || !value) continue;
      const k = `${scheme}\0${value}`;
      if (seenIds.has(k)) continue;
      seenIds.add(k);
      normalizedIds.push({ scheme, value });
    }

    const existingOwnerByKey = new Map<string, string>();
    if (normalizedIds.length > 0) {
      const clauses = normalizedIds.map(() => "(scheme = ? AND value = ?)").join(" OR ");
      const idArgs: SqlValue[] = [];
      for (const id of normalizedIds) idArgs.push(id.scheme, id.value);
      const idRes = await this.db.execute(
        `SELECT scheme, value, work_id FROM work_identifiers WHERE ${clauses}`,
        idArgs
      );
      for (const row of idRes.rows) {
        existingOwnerByKey.set(`${String(row[0])}\0${String(row[1])}`, String(row[2]));
      }
    }

    const incomingLegacyId = legacyPaperId ?? legacyScreeningId ?? citekey ?? workId;
    const statements: Statement[] = [
      {
        sql: `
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
            updated_at = excluded.updated_at
        `,
        args: [
          workId,
          citekey,
          legacyPaperId,
          legacyScreeningId,
          lifecycleStatus,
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
          dataJson,
          createdAt,
          updatedAt,
        ],
      },
    ];

    let identifiersInserted = 0;
    const conflicts: IdentifierConflict[] = [];

    for (const { scheme, value } of normalizedIds) {
      const owner = existingOwnerByKey.get(`${scheme}\0${value}`);
      if (!owner) {
        statements.push({
          sql: "INSERT INTO work_identifiers (scheme, value, work_id) VALUES (?, ?, ?) ON CONFLICT(scheme, value) DO NOTHING",
          args: [scheme, value, workId],
        });
        identifiersInserted++;
      } else if (owner !== workId) {
        const conflict: IdentifierConflict = {
          scheme,
          value,
          existing_work_id: owner,
          incoming_legacy_id: incomingLegacyId,
          detected_at: now,
        };
        conflicts.push(conflict);
        statements.push({
          sql: `INSERT INTO work_identifier_conflicts (scheme, value, existing_work_id, incoming_legacy_id, detected_at)
                SELECT ?, ?, ?, ?, ?
                WHERE NOT EXISTS (
                  SELECT 1 FROM work_identifier_conflicts
                  WHERE scheme = ? AND value = ? AND existing_work_id = ? AND incoming_legacy_id = ?
                )`,
          args: [
            conflict.scheme,
            conflict.value,
            conflict.existing_work_id,
            conflict.incoming_legacy_id,
            conflict.detected_at,
            conflict.scheme,
            conflict.value,
            conflict.existing_work_id,
            conflict.incoming_legacy_id,
          ],
        });
      }
    }

    await this.db.transaction(statements);
    const updated = await this.getById(workId);
    if (!updated) {
      throw new Error(`Upserted work ${workId} could not be reloaded.`);
    }
    return {
      work: updated,
      created: !existing,
      identifiersInserted,
      conflicts,
    };
  }

  async transitionStatus(
    workId: string,
    nextStatus: WorkLifecycleStatus,
    event: TransitionEventInput
  ): Promise<TransitionStatusResult> {
    const validatedStatus = assertValidStatus(nextStatus);
    const existing = await this.getById(workId);
    if (!existing) {
      throw new Error(`Work not found: ${workId}`);
    }

    const now = new Date().toISOString();
    const occurredAt = event.occurred_at?.trim() || now;
    const eventId = event.id?.trim() || `evt_${randomBytes(8).toString("hex")}`;
    const eventData = event.data ?? {
      from_status: existing.lifecycle_status,
      to_status: validatedStatus,
      ...(event.run_id ? { run_id: event.run_id } : {}),
      ...(event.stage ? { stage: event.stage } : {}),
      ...(event.decision ? { decision: event.decision } : {}),
      ...(event.reason ? { reason: event.reason } : {}),
      ...(event.decided_by ? { decided_by: event.decided_by } : {}),
      ...(event.note ? { note: event.note } : {}),
      occurred_at: occurredAt,
    };

    const statements: Statement[] = [
      {
        sql: `INSERT INTO screening_events (id, work_id, run_id, stage, decision, reason, decided_by, note, occurred_at, data)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          eventId,
          workId,
          event.run_id ?? null,
          event.stage ?? null,
          event.decision ?? null,
          event.reason ?? null,
          event.decided_by ?? null,
          event.note ?? null,
          occurredAt,
          JSON.stringify(eventData),
        ],
      },
      {
        sql: "UPDATE works SET lifecycle_status = ?, updated_at = ? WHERE work_id = ?",
        args: [validatedStatus, now, workId],
      },
    ];

    await this.db.transaction(statements);
    const updated = await this.getById(workId);
    if (!updated) {
      throw new Error(`Work ${workId} disappeared after transitionStatus.`);
    }
    const recordedEvent = updated.screening_events.find((e) => e.id === eventId) ?? {
      id: eventId,
      work_id: workId,
      run_id: event.run_id ?? null,
      stage: event.stage ?? null,
      decision: event.decision ?? null,
      reason: event.reason ?? null,
      decided_by: event.decided_by ?? null,
      note: event.note ?? null,
      occurred_at: occurredAt,
      data: eventData,
    };

    return {
      work: updated,
      previousStatus: existing.lifecycle_status,
      event: recordedEvent,
    };
  }

  async renameCitekey(workId: string, newCitekey: string): Promise<RenameCitekeyResult> {
    const trimmed = newCitekey.trim();
    if (!trimmed || /\s/.test(trimmed)) {
      throw new Error(`Invalid citekey "${newCitekey}": must be non-empty and contain no whitespace.`);
    }

    const existing = await this.getById(workId);
    if (!existing) {
      throw new Error(`Work not found: ${workId}`);
    }

    const clash = await this.db.execute(
      "SELECT work_id FROM works WHERE citekey = ? AND work_id != ? LIMIT 1",
      [trimmed, workId]
    );
    if (clash.rows.length > 0) {
      throw new Error(`Citekey "${trimmed}" is already assigned to work ${String(clash.rows[0][0])}.`);
    }

    const now = new Date().toISOString();
    await this.db.execute(
      "UPDATE works SET citekey = ?, updated_at = ? WHERE work_id = ?",
      [trimmed, now, workId]
    );

    const updated = await this.getById(workId);
    if (!updated) {
      throw new Error(`Work ${workId} disappeared after renameCitekey.`);
    }
    return {
      work: updated,
      previousCitekey: existing.citekey,
      citekey: trimmed,
    };
  }
}

export async function runWorksCommand(
  positional: string[],
  flags: Record<string, string | boolean>
): Promise<void> {
  const sub = positional[0] || "list";
  const db = openDb();
  const repo = new WorkRepository(db);

  if (sub === "list") {
    const statusRaw = typeof flags.status === "string" ? flags.status.trim() : undefined;
    const status = statusRaw
      ? (statusRaw.split(",").map((s) => assertValidStatus(s.trim())) as WorkLifecycleStatus[])
      : undefined;
    const discipline = typeof flags.discipline === "string" ? flags.discipline : undefined;
    const search = typeof flags.search === "string" ? flags.search : undefined;
    const limit =
      flags.limit !== undefined && flags.limit !== true
        ? Number(flags.limit)
        : flags.json
          ? undefined
          : 50;
    const offset =
      flags.offset !== undefined && flags.offset !== true ? Number(flags.offset) : undefined;

    const works = await repo.list({
      status: status && status.length === 1 ? status[0] : status,
      discipline,
      search,
      limit: limit !== undefined && Number.isFinite(limit) && limit > 0 ? limit : undefined,
      offset: offset !== undefined && Number.isFinite(offset) && offset > 0 ? offset : undefined,
    });

    if (flags.json) {
      console.log(JSON.stringify({ count: works.length, works }, null, 2));
      return;
    }

    if (works.length === 0) {
      console.log("No works found.");
      return;
    }

    console.table(
      works.map((w) => ({
        work_id: w.work_id,
        citekey: w.citekey ?? "",
        status: w.lifecycle_status,
        year: w.year ?? "",
        discipline: w.discipline ?? "",
        title: w.title.length > 72 ? `${w.title.slice(0, 69)}...` : w.title,
      }))
    );
    return;
  }

  if (sub === "get") {
    const key = positional[1]?.trim();
    if (!key) {
      throw new Error("Usage: lit works get <work_id|citekey>");
    }
    const work = (await repo.getById(key)) ?? (await repo.getByCitekey(key));
    if (!work) {
      throw new Error(`Work not found: ${key}`);
    }
    console.log(JSON.stringify(work, null, 2));
    return;
  }

  if (sub === "rename-citekey") {
    const workId = positional[1]?.trim();
    const newCitekey = positional[2]?.trim();
    if (!workId || !newCitekey) {
      throw new Error("Usage: lit works rename-citekey <work_id> <new_citekey>");
    }
    const res = await repo.renameCitekey(workId, newCitekey);
    console.log(
      JSON.stringify(
        {
          work_id: res.work.work_id,
          previous_citekey: res.previousCitekey,
          citekey: res.citekey,
          updated_at: res.work.updated_at,
        },
        null,
        2
      )
    );
    return;
  }

  throw new Error(
    "Usage: lit works <list [--status ...] [--discipline ...] [--search ...] [--limit N] [--json] | get <work_id|citekey> | rename-citekey <work_id> <new_citekey>>"
  );
}
