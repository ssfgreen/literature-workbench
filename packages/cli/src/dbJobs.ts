// `lit db job ...`: lets a worker (a GitHub Actions run) report on a row of the `jobs` table.
//
// The site inserts a job (`status = 'queued'`, a JSON `payload` saying what is to be done) and starts
// the workflow with the job id. The worker then owns the row's progress:
//   start     queued  -> running, with the URL of the run
//   progress  a line of text the viewer shows while the job runs (kept in `result` as {"progress": ...})
//   finish    running -> succeeded, with the result JSON
//   fail      queued or running -> failed, with the error (a job that already succeeded is left alone)
// Nothing else in the CLI writes this table: `lit db push` never touches it.
//
// Every command is a no-op (exit 0, one line on stderr) when no job id is given or the database is
// not configured, so a workflow can call them unconditionally.
import fs from "node:fs";
import { loadEnv } from "./config.ts";
import { openDb } from "./db.ts";
import type { DbClient, SqlValue } from "./db.ts";

export interface JobRow {
  id: string;
  type: string;
  status: "queued" | "running" | "succeeded" | "failed";
  payload: unknown;
  result: unknown;
  error: string | null;
  run_url: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

const COLUMNS = ["id", "type", "status", "payload", "result", "error", "run_url", "created_at", "started_at", "finished_at"];
const MAX_ERROR_CHARS = 2000;

function parseJson(v: SqlValue): unknown {
  if (typeof v !== "string" || !v) return null;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

/** The database client, or null when this run has no database (the job commands then do nothing). */
export function jobsDb(): DbClient | null {
  return loadEnv().tursoDatabaseUrl ? openDb() : null;
}

export async function getJob(db: DbClient, id: string): Promise<JobRow | null> {
  const res = await db.execute(`SELECT ${COLUMNS.join(", ")} FROM jobs WHERE id = ?`, [id]);
  const row = res.rows[0];
  if (!row) return null;
  const rec = Object.fromEntries(COLUMNS.map((c, i) => [c, row[i]])) as Record<string, SqlValue>;
  return { ...(rec as unknown as JobRow), payload: parseJson(rec.payload), result: parseJson(rec.result) };
}

export async function startJob(db: DbClient, id: string, opts: { runUrl?: string; create?: boolean; type?: string; payload?: unknown } = {}): Promise<JobRow> {
  const now = new Date().toISOString();
  if (opts.create) {
    // A run started by hand has no row yet: make one, so that it shows in the viewer like any other.
    await db.execute("INSERT INTO jobs (id, type, status, payload, created_at) VALUES (?, ?, 'queued', ?, ?) ON CONFLICT(id) DO NOTHING", [
      id,
      opts.type ?? "zotero_import",
      JSON.stringify(opts.payload && typeof opts.payload === "object" ? { ...opts.payload, source: "manual" } : { source: "manual" }),
      now,
    ]);
  }
  // A rerun of a failed workflow run starts the same job again; a finished job is never restarted.
  const res = await db.execute(
    "UPDATE jobs SET status = 'running', started_at = ?, finished_at = NULL, error = NULL, run_url = COALESCE(?, run_url) WHERE id = ? AND status IN ('queued', 'running', 'failed')",
    [now, opts.runUrl ?? null, id]
  );
  const job = await getJob(db, id);
  if (!job) throw new Error(`No job with id ${id} in the database.${opts.create ? "" : " (Pass --create to add one.)"}`);
  if (res.affected === 0) throw new Error(`Job ${id} is already ${job.status}; it was not started again.`);
  return job;
}

export async function setJobProgress(db: DbClient, id: string, text: string, counts: { done?: number; total?: number } = {}): Promise<void> {
  const progress = { text: text.slice(0, 500), ...counts, updated_at: new Date().toISOString() };
  await db.execute("UPDATE jobs SET result = ? WHERE id = ? AND status = 'running'", [JSON.stringify({ progress }), id]);
}

export async function finishJob(db: DbClient, id: string, result: unknown): Promise<void> {
  const res = await db.execute("UPDATE jobs SET status = 'succeeded', result = ?, error = NULL, finished_at = ? WHERE id = ? AND status IN ('queued', 'running')", [
    JSON.stringify(result ?? {}),
    new Date().toISOString(),
    id,
  ]);
  if (res.affected === 0) throw new Error(`Job ${id} was not running (or does not exist); nothing was changed.`);
}

export async function failJob(db: DbClient, id: string, error: string, result?: unknown): Promise<boolean> {
  const args: SqlValue[] = [error.slice(0, MAX_ERROR_CHARS), new Date().toISOString()];
  let set = "status = 'failed', error = ?, finished_at = ?";
  if (result !== undefined) {
    set += ", result = ?";
    args.push(JSON.stringify(result));
  }
  const res = await db.execute(`UPDATE jobs SET ${set} WHERE id = ? AND status IN ('queued', 'running')`, [...args, id]);
  return res.affected > 0;
}

function readResult(flags: Record<string, string | boolean>): unknown {
  if (typeof flags["result-file"] === "string") {
    if (!fs.existsSync(flags["result-file"])) return undefined;
    const text = fs.readFileSync(flags["result-file"], "utf8").trim();
    if (!text) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      return { note: text.slice(0, 2000) };
    }
  }
  if (typeof flags.result === "string") return JSON.parse(flags.result);
  return undefined;
}

export const JOB_USAGE =
  'Usage: lit db job <start <id> [--run-url URL] [--create [--type zotero_import] [--payload JSON]] | progress <id> "text" [--done N] [--total M] | finish <id> [--result-file F | --result JSON] | fail <id> [--error "text"] [--result-file F] | show <id>>';

export async function runJobCommand(positional: string[], flags: Record<string, string | boolean>): Promise<void> {
  const [action, id, ...rest] = positional;
  if (!action || !["start", "progress", "finish", "fail", "show"].includes(action)) throw new Error(JOB_USAGE);
  if (!id) {
    console.error(`lit db job ${action}: no job id given; nothing to do.`);
    return;
  }
  const db = jobsDb();
  if (!db) {
    console.error(`lit db job ${action} ${id}: TURSO_DATABASE_URL is not set; skipped.`);
    return;
  }
  switch (action) {
    case "start": {
      const job = await startJob(db, id, {
        runUrl: typeof flags["run-url"] === "string" ? flags["run-url"] : undefined,
        create: Boolean(flags.create),
        type: typeof flags.type === "string" ? flags.type : undefined,
        // What a run started by hand was asked to do, so that the viewer can show it like any other job.
        payload: typeof flags.payload === "string" && flags.payload.trim() ? JSON.parse(flags.payload) : undefined,
      });
      console.log(JSON.stringify(job, null, 2));
      return;
    }
    case "progress": {
      const text = rest.join(" ").trim();
      if (!text) throw new Error(JOB_USAGE);
      await setJobProgress(db, id, text, {
        ...(flags.done !== undefined ? { done: Number(flags.done) } : {}),
        ...(flags.total !== undefined ? { total: Number(flags.total) } : {}),
      });
      console.log(`Job ${id}: ${text}`);
      return;
    }
    case "finish": {
      await finishJob(db, id, readResult(flags) ?? {});
      console.log(`Job ${id} succeeded.`);
      return;
    }
    case "fail": {
      const error = typeof flags.error === "string" && flags.error.trim() ? flags.error : "The worker run failed; see the run log.";
      const changed = await failJob(db, id, error, readResult(flags));
      console.log(changed ? `Job ${id} marked as failed.` : `Job ${id} had already finished (or does not exist); left as it is.`);
      return;
    }
    case "show": {
      const job = await getJob(db, id);
      if (!job) throw new Error(`No job with id ${id} in the database.`);
      console.log(JSON.stringify(job, null, 2));
      return;
    }
  }
}
