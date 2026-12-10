// The database in a local SQLite file, through Node's built-in node:sqlite: the same `DbClient`
// interface as Turso over HTTP (db.ts), so every `lit db` and `lit works` command runs offline.
// Select it with TURSO_DATABASE_URL=file:<path>, for example file:data/lit.sqlite.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { PATHS } from "./config.ts";
import { DbError, type DbClient, type ResultSet, type SqlValue, type Statement } from "./db.ts";

/** The path a `file:` URL names; a relative path is taken from the corpus repo root. */
export function resolveFileUrl(url: string): string {
  let p = url.replace(/^file:/i, "");
  if (p.startsWith("//")) p = p.replace(/^\/\/(localhost)?/i, "");
  p = decodeURIComponent(p.split("?")[0]);
  if (!p) throw new DbError(`TURSO_DATABASE_URL "${url}" names no file.`);
  const resolved = path.resolve(PATHS.repoRoot, p);
  // data/lit.db is the throwaway query index that rebuildSqliteIndex (store.ts) replaces.
  if (resolved === path.resolve(PATHS.sqliteDb)) {
    throw new DbError(`${p} is the CLI's rebuilt query index and is overwritten; use another file, such as file:data/lit.sqlite.`);
  }
  return resolved;
}

function toValue(v: unknown): SqlValue {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return Number(v);
  if (typeof v === "number" || typeof v === "string") return v;
  throw new DbError("Database returned a blob value, which this client does not support.");
}

function toArg(v: SqlValue | undefined): SqlValue {
  if (v === undefined) return null;
  if (typeof v === "number" && !Number.isFinite(v)) return null;
  return v;
}

export class SqliteDbClient implements DbClient {
  readonly url: string;
  private readonly db: DatabaseSync;

  constructor(file: string) {
    if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
    this.url = `file:${file}`;
    this.db = new DatabaseSync(file);
    // Turso enforces foreign keys; so does this.
    this.db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    if (file !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL;");
  }

  private run(sql: string, args: SqlValue[] = []): ResultSet {
    let stmt: StatementSync;
    try {
      stmt = this.db.prepare(sql);
    } catch (err) {
      throw new DbError(`${err instanceof Error ? err.message : String(err)}\n  in: ${sql.slice(0, 300)}`);
    }
    const params = args.map(toArg);
    try {
      const columns = stmt.columns().map((c) => c.name);
      if (columns.length > 0) {
        stmt.setReturnArrays(true);
        const rows = (stmt.all(...params) as unknown as unknown[][]).map((r) => r.map(toValue));
        return { columns, rows, affected: 0 };
      }
      const r = stmt.run(...params);
      return { columns: [], rows: [], affected: Number(r.changes) };
    } catch (err) {
      if (err instanceof DbError) throw err;
      throw new DbError(`${err instanceof Error ? err.message : String(err)}\n  in: ${sql.slice(0, 300)}`);
    }
  }

  async execute(sql: string, args: SqlValue[] = []): Promise<ResultSet> {
    return this.run(sql, args);
  }

  async executeScript(sql: string): Promise<void> {
    try {
      this.db.exec(sql);
    } catch (err) {
      throw new DbError(err instanceof Error ? err.message : String(err));
    }
  }

  async transaction(statements: Statement[]): Promise<ResultSet[]> {
    if (statements.length === 0) return [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = statements.map((s) => this.run(s.sql, s.args ?? []));
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      this.db.exec("ROLLBACK");
      const msg = err instanceof Error ? err.message : String(err);
      throw new DbError(`${msg}\n  (the transaction was rolled back)`);
    }
  }

  async writeChunked(statements: Statement[], onProgress?: (done: number, total: number) => void): Promise<ResultSet[]> {
    // A local file has no request size limit, so the chunks are only for progress and lock time.
    const results: ResultSet[] = [];
    for (let i = 0; i < statements.length; i += 2000) {
      results.push(...(await this.transaction(statements.slice(i, i + 2000))));
      onProgress?.(results.length, statements.length);
    }
    return results;
  }

  async selectAll(table: string, columns: string[], pageSize = 500): Promise<Array<Record<string, SqlValue>>> {
    const out: Array<Record<string, SqlValue>> = [];
    let after = -1;
    for (;;) {
      const res = this.run(`SELECT rowid AS _rowid, ${columns.join(", ")} FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`, [after, pageSize]);
      for (const row of res.rows) {
        const rec: Record<string, SqlValue> = {};
        columns.forEach((c, i) => (rec[c] = row[i + 1]));
        out.push(rec);
      }
      if (res.rows.length < pageSize) return out;
      after = Number(res.rows[res.rows.length - 1][0]);
    }
  }

  close(): void {
    this.db.close();
  }
}
