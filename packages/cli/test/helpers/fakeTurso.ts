// A stand-in for Turso in tests: an HTTP server that speaks the part of Hrana's JSON pipeline
// (`POST /v2/pipeline`) that src/db.ts uses, backed by an in-memory node:sqlite database.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";

type HValue = { type: "null" } | { type: "integer"; value: string } | { type: "float"; value: number } | { type: "text"; value: string };
type Cond = { type: "ok"; step: number } | { type: "not"; cond: Cond };

const toJs = (v: HValue): string | number | null =>
  v.type === "null" ? null : v.type === "integer" ? Number(v.value) : v.type === "float" ? v.value : v.value;

function toH(v: unknown): HValue {
  if (v === null || v === undefined) return { type: "null" };
  if (typeof v === "bigint") return { type: "integer", value: String(v) };
  if (typeof v === "number") return Number.isInteger(v) ? { type: "integer", value: String(v) } : { type: "float", value: v };
  return { type: "text", value: String(v) };
}

export interface FakeTurso {
  url: string;
  db: DatabaseSync;
  close(): Promise<void>;
}

export async function startFakeTurso(): Promise<FakeTurso> {
  const db = new DatabaseSync(":memory:");
  const exec = (stmt: { sql: string; args?: HValue[] }) => {
    const s = db.prepare(stmt.sql);
    const args = (stmt.args ?? []).map(toJs);
    const cols = s.columns().map((c) => c.name);
    if (cols.length) {
      const rows = s.all(...args) as Array<Record<string, unknown>>;
      return { cols: cols.map((name) => ({ name })), rows: rows.map((r) => cols.map((c) => toH(r[c]))), affected_row_count: 0 };
    }
    const r = s.run(...args);
    return { cols: [], rows: [], affected_row_count: Number(r.changes) };
  };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const { requests } = JSON.parse(body) as { requests: Array<Record<string, any>> };
      const results: unknown[] = [];
      /** Statements a client sends once and then names by number. */
      const stored = new Map<number, string>();
      for (const r of requests) {
        try {
          if (r.type === "close") results.push({ type: "ok", response: { type: "close" } });
          else if (r.type === "execute") results.push({ type: "ok", response: { type: "execute", result: exec(r.stmt) } });
          else if (r.type === "sequence") {
            db.exec(r.sql);
            results.push({ type: "ok", response: { type: "sequence" } });
          } else if (r.type === "batch") {
            const stepResults: unknown[] = [];
            const stepErrors: unknown[] = [];
            const ok = (c: Cond): boolean => (c.type === "ok" ? stepResults[c.step] != null : !ok(c.cond));
            for (const step of r.batch.steps as Array<{ stmt: { sql: string; sql_id?: number; args?: HValue[] }; condition?: Cond }>) {
              if (step.condition && !ok(step.condition)) {
                stepResults.push(null);
                stepErrors.push(null);
                continue;
              }
              try {
                stepResults.push(exec({ ...step.stmt, sql: step.stmt.sql ?? stored.get(step.stmt.sql_id!)! }));
                stepErrors.push(null);
              } catch (e) {
                stepResults.push(null);
                stepErrors.push({ message: (e as Error).message });
              }
            }
            results.push({ type: "ok", response: { type: "batch", result: { step_results: stepResults, step_errors: stepErrors } } });
          } else if (r.type === "get_autocommit") results.push({ type: "ok", response: { type: r.type, is_autocommit: true } });
          else if (r.type === "store_sql") {
            stored.set(r.sql_id, r.sql);
            results.push({ type: "ok", response: { type: r.type } });
          } else results.push({ type: "ok", response: { type: r.type } });
        } catch (e) {
          results.push({ type: "error", error: { message: (e as Error).message } });
        }
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ results }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, db, close: () => new Promise((r) => server.close(() => r())) };
}
