// A small libSQL (Turso) client over HTTP, speaking Hrana's JSON pipeline (`POST /v2/pipeline`).
// It uses Node's built-in fetch, so the CLI keeps `yaml` as its only runtime dependency.
//
// Environment: TURSO_DATABASE_URL (libsql:// or https://) and TURSO_AUTH_TOKEN. With no token the
// request is sent without an Authorization header, which is what a network proxy that injects the
// token itself expects (a Claude cloud session works that way).
import fs from "node:fs";
import { loadEnv } from "./config.ts";
import { SqliteDbClient, resolveFileUrl } from "./sqliteDb.ts";

export type SqlValue = string | number | null;

export interface Statement {
  sql: string;
  args?: SqlValue[];
}

export interface ResultSet {
  columns: string[];
  rows: SqlValue[][];
  affected: number;
}

type HranaValue =
  | { type: "null" }
  | { type: "integer"; value: string }
  | { type: "float"; value: number }
  | { type: "text"; value: string }
  | { type: "blob"; base64: string };

interface HranaStmtResult {
  cols: Array<{ name: string | null }>;
  rows: HranaValue[][];
  affected_row_count: number;
}

interface HranaError {
  message: string;
  code?: string;
}

type HranaCondition =
  | { type: "ok"; step: number }
  | { type: "not"; cond: HranaCondition };

interface HranaBatchResult {
  step_results: Array<HranaStmtResult | null>;
  step_errors: Array<HranaError | null>;
}

type HranaResponse =
  | { type: "ok"; response: { type: string; result?: HranaStmtResult | HranaBatchResult } }
  | { type: "error"; error: HranaError };

/** Upper bounds for one HTTP request of writes; a large push is split into several requests. */
const MAX_CHUNK_BYTES = 900_000;
const MAX_CHUNK_STATEMENTS = 400;
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_ATTEMPTS = 4;

function encodeValue(v: SqlValue | undefined): HranaValue {
  if (v === null || v === undefined) return { type: "null" };
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return { type: "null" };
    return Number.isInteger(v) ? { type: "integer", value: String(v) } : { type: "float", value: v };
  }
  return { type: "text", value: v };
}

function decodeValue(v: HranaValue): SqlValue {
  switch (v.type) {
    case "null":
      return null;
    case "integer":
      return Number(v.value);
    case "float":
      return v.value;
    case "text":
      return v.value;
    default:
      throw new Error(`Database returned a ${v.type} value, which this client does not support.`);
  }
}

function toResultSet(r: HranaStmtResult): ResultSet {
  return {
    columns: r.cols.map((c) => c.name ?? ""),
    rows: r.rows.map((row) => row.map(decodeValue)),
    affected: r.affected_row_count ?? 0,
  };
}

function encodeStatement(s: Statement): { sql: string; args: HranaValue[] } {
  return { sql: s.sql, args: (s.args ?? []).map(encodeValue) };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export class DbError extends Error {}

/**
 * What the CLI needs from a database. `HttpDbClient` talks to Turso over HTTP; `SqliteDbClient`
 * (sqliteDb.ts) is a local file, so the CLI also works offline with no Turso account.
 */
export interface DbClient {
  readonly url: string;
  execute(sql: string, args?: SqlValue[]): Promise<ResultSet>;
  /** Run a script of several statements separated by semicolons (used for the schema). */
  executeScript(sql: string): Promise<void>;
  /** Run statements in one transaction: either all of them apply or none does. */
  transaction(statements: Statement[]): Promise<ResultSet[]>;
  /** Run any number of write statements, in transactions of bounded size. Statements must be safe to repeat. */
  writeChunked(statements: Statement[], onProgress?: (done: number, total: number) => void): Promise<ResultSet[]>;
  /** Read every row of a table in pages (keyset pagination on rowid). */
  selectAll(table: string, columns: string[], pageSize?: number): Promise<Array<Record<string, SqlValue>>>;
}

/** Turso (libSQL) over HTTP. */
export class HttpDbClient implements DbClient {
  readonly url: string;
  private readonly token: string | undefined;

  constructor(url: string, token?: string) {
    this.url = url.replace(/^libsql:\/\//i, "https://").replace(/^wss?:\/\//i, "https://").replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(this.url)) {
      throw new DbError(`TURSO_DATABASE_URL must start with libsql:// or https:// (got "${url}").`);
    }
    this.token = token && token !== "proxy-injected" ? token : undefined;
  }

  /** One HTTP round trip. Retries only failures where nothing can have been half applied. */
  private async pipeline(requests: unknown[]): Promise<HranaResponse[]> {
    const body = JSON.stringify({ requests: [...requests, { type: "close" }] });
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    let lastError = "";
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      if (attempt > 1) await sleep(500 * 2 ** (attempt - 2));
      let status = 0;
      let text = "";
      try {
        const res = await fetch(`${this.url}/v2/pipeline`, {
          method: "POST",
          headers,
          body,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        status = res.status;
        text = await res.text();
      } catch (err) {
        const cause = err instanceof Error && err.cause ? ` (${String((err.cause as Error).message ?? err.cause)})` : "";
        lastError = `network error: ${err instanceof Error ? err.message : String(err)}${cause}`;
        continue;
      }
      if (status === 429 || status >= 500) {
        lastError = `HTTP ${status}: ${text.slice(0, 500)}`;
        continue;
      }
      if (status < 200 || status >= 300) {
        let message = text.slice(0, 500);
        try {
          const parsed = JSON.parse(text) as { error?: string; message?: string };
          message = parsed.error ?? parsed.message ?? message;
        } catch {
          // keep the raw text
        }
        const hint =
          status === 401 || status === 403
            ? this.token
              ? " Check TURSO_AUTH_TOKEN."
              : " TURSO_AUTH_TOKEN is not set. Behind a proxy that injects the token, run Node with NODE_USE_ENV_PROXY=1 so that fetch uses the proxy."
            : "";
        throw new DbError(`Database request failed (HTTP ${status}): ${message}.${hint}`);
      }
      try {
        return (JSON.parse(text) as { results: HranaResponse[] }).results;
      } catch {
        throw new DbError(`Database returned a response that is not JSON: ${text.slice(0, 200)}`);
      }
    }
    throw new DbError(`Database request failed after ${MAX_ATTEMPTS} attempts: ${lastError}`);
  }

  async execute(sql: string, args: SqlValue[] = []): Promise<ResultSet> {
    const [res] = await this.pipeline([{ type: "execute", stmt: encodeStatement({ sql, args }) }]);
    if (res.type === "error") throw new DbError(`${res.error.message}\n  in: ${sql.slice(0, 300)}`);
    return toResultSet(res.response.result as HranaStmtResult);
  }

  /** Run a script of several statements separated by semicolons (used for the schema). */
  async executeScript(sql: string): Promise<void> {
    const [res] = await this.pipeline([{ type: "sequence", sql }]);
    if (res.type === "error") throw new DbError(res.error.message);
  }

  /**
   * Run statements in one request and one transaction: either all of them apply or none does.
   * Each step runs only if the one before it succeeded; a failure rolls the transaction back.
   */
  async transaction(statements: Statement[]): Promise<ResultSet[]> {
    if (statements.length === 0) return [];
    const steps: Array<{ stmt: { sql: string; args: HranaValue[] }; condition?: HranaCondition }> = [
      { stmt: { sql: "BEGIN IMMEDIATE", args: [] } },
    ];
    for (const s of statements) {
      steps.push({ stmt: encodeStatement(s), condition: { type: "ok", step: steps.length - 1 } });
    }
    const commitStep = steps.length;
    steps.push({ stmt: { sql: "COMMIT", args: [] }, condition: { type: "ok", step: commitStep - 1 } });
    steps.push({ stmt: { sql: "ROLLBACK", args: [] }, condition: { type: "not", cond: { type: "ok", step: commitStep } } });

    const [res] = await this.pipeline([{ type: "batch", batch: { steps } }]);
    if (res.type === "error") throw new DbError(res.error.message);
    const batch = res.response.result as HranaBatchResult;
    const failed = batch.step_errors.findIndex((e, i) => e && i <= commitStep);
    if (failed !== -1) {
      const sql = steps[failed].stmt.sql;
      throw new DbError(`${batch.step_errors[failed]!.message}\n  in: ${sql.slice(0, 300)}\n  (the transaction was rolled back)`);
    }
    if (!batch.step_results[commitStep]) throw new DbError("The transaction did not commit (no result for COMMIT).");
    return batch.step_results.slice(1, commitStep).map((r) => toResultSet(r as HranaStmtResult));
  }

  /**
   * Run any number of write statements, split into requests that stay under the size limits.
   * Each request is its own transaction, so a failure leaves earlier chunks applied: callers must
   * make their statements safe to repeat. Returns one result per statement, in order.
   */
  async writeChunked(statements: Statement[], onProgress?: (done: number, total: number) => void): Promise<ResultSet[]> {
    const results: ResultSet[] = [];
    let chunk: Statement[] = [];
    let bytes = 0;
    const flush = async () => {
      if (chunk.length === 0) return;
      results.push(...(await this.transaction(chunk)));
      chunk = [];
      bytes = 0;
      onProgress?.(results.length, statements.length);
    };
    for (const s of statements) {
      const size = Buffer.byteLength(s.sql) + (s.args ?? []).reduce<number>((n, a) => n + (typeof a === "string" ? Buffer.byteLength(a) + 24 : 24), 0);
      if (chunk.length > 0 && (bytes + size > MAX_CHUNK_BYTES || chunk.length >= MAX_CHUNK_STATEMENTS)) await flush();
      chunk.push(s);
      bytes += size;
    }
    await flush();
    return results;
  }

  /**
   * Read every row of a table in pages (keyset pagination on rowid), so that no single response
   * has to carry a whole large table.
   */
  async selectAll(table: string, columns: string[], pageSize = 500): Promise<Array<Record<string, SqlValue>>> {
    const out: Array<Record<string, SqlValue>> = [];
    let after = -1;
    for (;;) {
      const res = await this.execute(
        `SELECT rowid AS _rowid, ${columns.join(", ")} FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`,
        [after, pageSize]
      );
      for (const row of res.rows) {
        const rec: Record<string, SqlValue> = {};
        columns.forEach((c, i) => (rec[c] = row[i + 1]));
        out.push(rec);
      }
      if (res.rows.length < pageSize) return out;
      after = Number(res.rows[res.rows.length - 1][0]);
    }
  }
}

/**
 * The client for a database URL: `file:<path>` (relative paths from the corpus repo root) opens a
 * local SQLite file; libsql://, https:// or wss:// talks to Turso.
 */
export function openDbUrl(url: string, token?: string): DbClient {
  if (/^file:/i.test(url)) return new SqliteDbClient(resolveFileUrl(url));
  return new HttpDbClient(url, token);
}

export function openDb(): DbClient {
  const { tursoDatabaseUrl, tursoAuthToken } = loadEnv();
  if (!tursoDatabaseUrl) {
    throw new DbError(
      "TURSO_DATABASE_URL is not set. Set it (and TURSO_AUTH_TOKEN) in the environment or in .env.local to use the lit db commands, " +
        "or set it to file:data/lit.sqlite to keep the database in a local file."
    );
  }
  return openDbUrl(tursoDatabaseUrl, tursoAuthToken);
}

export function readSchemaSql(): string {
  return fs.readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8");
}
