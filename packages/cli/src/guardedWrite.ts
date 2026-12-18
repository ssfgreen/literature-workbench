// Writes that never overwrite a change made after the row was read.
//
// A command that reads rows, changes them in memory and writes them back can race the site or
// another worker. Each write here is conditional on what was read: an update applies only while the
// row still holds the `data` that was read, and a row that was absent is inserted only if it is still
// absent. A write that touched nothing is checked again (a retried request can report nothing because
// its first attempt already applied), and the ones that really lost the race are returned, so the
// caller can stop and leave them for a re-run on fresh data, as `lit db push` does.
import type { DbClient, SqlValue, Statement } from "./db.ts";

export interface GuardedWrite {
  table: string;
  /** Primary-key columns and their values. */
  key: Array<[string, SqlValue]>;
  /** The other mirrored columns to write, besides `data`. */
  cols: Array<[string, SqlValue]>;
  /** The JSON to write to `data`. */
  data: string;
  /** The raw `data` the row held when it was read, or null when the row was absent. */
  prior: string | null;
}

export function guardedStatement(w: GuardedWrite): Statement {
  const keyWhere = w.key.map(([c]) => `${c} = ?`).join(" AND ");
  const keyValues = w.key.map(([, v]) => v);
  const cols = [...w.cols.map(([c]) => c), "data"];
  const values = [...w.cols.map(([, v]) => v), w.data];
  if (w.prior === null) {
    const all = [...w.key.map(([c]) => c), ...cols];
    return {
      sql: `INSERT INTO ${w.table} (${all.join(", ")}) VALUES (${all.map(() => "?").join(", ")}) ON CONFLICT DO NOTHING`,
      args: [...keyValues, ...values],
    };
  }
  return {
    sql: `UPDATE ${w.table} SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE ${keyWhere} AND data = ?`,
    args: [...values, ...keyValues, w.prior],
  };
}

/** Whether the row holds the intended `data` even though the write touched nothing. */
async function landed(db: DbClient, w: GuardedWrite): Promise<boolean> {
  const res = await db.execute(
    `SELECT data FROM ${w.table} WHERE ${w.key.map(([c]) => `${c} = ?`).join(" AND ")}`,
    w.key.map(([, v]) => v)
  );
  return res.rows.length > 0 && String(res.rows[0][0]) === w.data;
}

/**
 * Run the guarded writes (and any `extra` statements after them, which are not checked) and return
 * the writes that did not land because the row changed after it was read.
 */
export async function writeGuarded(db: DbClient, writes: GuardedWrite[], extra: Statement[] = []): Promise<GuardedWrite[]> {
  if (writes.length === 0 && extra.length === 0) return [];
  const results = await db.writeChunked([...writes.map(guardedStatement), ...extra]);
  const raced: GuardedWrite[] = [];
  for (let i = 0; i < writes.length; i++) {
    if ((results[i]?.affected ?? 0) > 0) continue;
    if (await landed(db, writes[i])) continue;
    raced.push(writes[i]);
  }
  return raced;
}

/** "papers alpha2024", "search_run_hits run-1/3": a raced write, for messages. */
export function describeGuardedWrite(w: GuardedWrite): string {
  return `${w.table} ${w.key.map(([, v]) => String(v)).join("/")}`;
}
