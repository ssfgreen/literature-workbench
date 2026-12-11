// The database in a local SQLite file, through Node's built-in node:sqlite: the same `DbClient`
// interface as Turso over HTTP (db.ts), so every `lit db` and `lit works` command runs offline.
// Select it with TURSO_DATABASE_URL=file:<path>, for example file:.lit/lit.sqlite (kept out of git).
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { PATHS } from "./config.ts";
import { DbError, type DbClient, type ResultSet, type SqlValue, type Statement } from "./db.ts";

/**
 * The path a `file:` URL names; a relative path is taken from the corpus repo root. Paths under the
 * corpus's data/ folder are refused: CLI commands commit that folder (`git add data/`), which would
 * commit an open database and its -wal/-shm files.
 */
export function resolveFileUrl(url: string): string {
  let p = url.replace(/^file:/i, "");
  if (p.startsWith("//")) {
    const host = p.slice(2).split("/")[0];
    if (host && host.toLowerCase() !== "localhost") throw new DbError(`TURSO_DATABASE_URL "${url}" names a network host; use a local path.`);
    p = p.slice(2 + host.length);
  }
  if (p.includes("?")) throw new DbError(`TURSO_DATABASE_URL "${url}": query options are not supported for a local file.`);
  try {
    p = decodeURIComponent(p);
  } catch {
    throw new DbError(`TURSO_DATABASE_URL "${url}" is not a valid file URL (encode % as %25).`);
  }
  if (!p) throw new DbError(`TURSO_DATABASE_URL "${url}" names no file.`);
  if (p === ":memory:") throw new DbError("An in-memory database would be lost when the command ends; name a file, such as file:.lit/lit.sqlite.");
  const resolved = path.resolve(PATHS.repoRoot, p);
  const rel = path.relative(path.resolve(PATHS.dataDir), resolved);
  if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
    throw new DbError(`${p} is inside data/, which CLI commands commit to git; keep the database out of it, for example file:.lit/lit.sqlite.`);
  }
  return resolved;
}

function toValue(v: unknown): SqlValue {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return Number(v);
  if (typeof v === "number" || typeof v === "string") return v;
  throw new DbError("Database returned a blob value, which this client does not support.");
}

/** Whole numbers bind as integers, as Turso stores them; node:sqlite would otherwise bind every number as a REAL. */
function toArg(v: SqlValue | undefined): SqlValue | bigint {
  if (v === undefined) return null;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return null;
    if (Number.isSafeInteger(v)) return BigInt(v);
  }
  return v;
}

/** True when `tail` (what follows the first statement) holds only whitespace, semicolons and comments. */
function isEmptyTail(tail: string): boolean {
  return tail.replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/[\s;]+/g, "") === "";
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
    const first = stmt.sourceSQL;
    const at = sql.indexOf(first);
    if (at === -1 || !isEmptyTail(sql.slice(at + first.length))) {
      throw new DbError(`execute takes one statement; use executeScript or transaction for several.\n  in: ${sql.slice(0, 300)}`);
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
      // A script that opened a transaction and then failed would leave it open (Turso closes the stream).
      this.rollbackIfOpen();
      throw new DbError(err instanceof Error ? err.message : String(err));
    }
  }

  private rollbackIfOpen(): void {
    if (!this.db.isTransaction) return;
    try {
      this.db.exec("ROLLBACK");
    } catch {
      // SQLite already ended it; the caller reports the error that caused this.
    }
  }

  async transaction(statements: Statement[]): Promise<ResultSet[]> {
    if (statements.length === 0) return [];
    try {
      this.db.exec("BEGIN IMMEDIATE");
    } catch (err) {
      throw new DbError(`Could not start a transaction: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      const out = statements.map((s) => this.run(s.sql, s.args ?? []));
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      this.rollbackIfOpen();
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
