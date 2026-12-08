// Vercel Serverless Function: /api/jobs
//
// Read only view of the `jobs` table, for the viewer to poll while a long running job is active.
//
//   GET                      -> the most recent jobs, newest first
//   GET ?type=zotero_import  -> only that type (`zotero_import`, `search`)
//   GET ?limit=5             -> at most that many (default 10, at most 50)
//   GET ?id=<job id>         -> that one job (404 when there is none)
//
// Each job: { id, type, status, payload, result, error, run_url, created_at, started_at, finished_at,
// stale? }. `payload` and `result` are parsed JSON. While a job runs its `result` is
// { progress: { text, done?, total?, updated_at } }; when it has finished it is the worker's report.
// `stale: true` marks a queued or running job no worker seems to be working on (a queued job that is
// only waiting its turn behind another run is not stale).

import { ID_PATTERN, dbConfigured, query } from "../_db.js";
import { JOB_COLUMNS, getJob, refineStale, toJob } from "../_jobs.js";

const TYPE_PATTERN = /^[a-z_]{1,40}$/;

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") return res.status(405).json({ ok: false, error: "Method not allowed" });
  try {
    if (!dbConfigured()) return res.status(200).json({ ok: true, configured: false, jobs: [] });
    const q = req.query || {};

    if (q.id !== undefined) {
      if (typeof q.id !== "string" || !ID_PATTERN.test(q.id)) return res.status(400).json({ ok: false, error: "Not a valid job id." });
      const job = await getJob(q.id);
      if (!job) return res.status(404).json({ ok: false, error: "No such job." });
      return res.status(200).json({ ok: true, configured: true, job });
    }

    const limit = Math.min(50, Math.max(1, Number.parseInt(String(q.limit ?? "10"), 10) || 10));
    if (q.type !== undefined && (typeof q.type !== "string" || !TYPE_PATTERN.test(q.type))) {
      return res.status(400).json({ ok: false, error: "Not a valid job type." });
    }
    const rows = q.type
      ? await query(`SELECT ${JOB_COLUMNS} FROM jobs WHERE type = ? ORDER BY created_at DESC, id DESC LIMIT ?`, [q.type, limit])
      : await query(`SELECT ${JOB_COLUMNS} FROM jobs ORDER BY created_at DESC, id DESC LIMIT ?`, [limit]);
    return res.status(200).json({ ok: true, configured: true, jobs: await refineStale(rows.map(toJob)) });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}
