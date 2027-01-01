// The `jobs` table as the site uses it: an endpoint (Zotero resync, search) inserts a job and starts its worker, the
// worker (a GitHub Actions run, through `lit db job`) reports progress and the outcome, and the
// viewer polls /api/jobs. (Files starting with "_" are not exposed as Vercel routes.)

import { query } from "./_db.js";

export const JOB_COLUMNS = "id, type, status, payload, result, error, run_url, created_at, started_at, finished_at";
export const ZOTERO_JOB_TYPE = "zotero_import";
export const SEARCH_JOB_TYPE = "search";

/**
 * A queued job no worker has picked up, or a running one that outlived the workflow's time limit, is stale.
 * (For a queued job this is the first test only: see `refineStale`.)
 */
const QUEUED_STALE_MS = 30 * 60 * 1000;
const RUNNING_STALE_MS = 6.25 * 60 * 60 * 1000;

function parseJson(text) {
  if (typeof text !== "string" || !text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export function isStale(job, now = Date.now()) {
  if (job.status === "queued") return now - Date.parse(job.created_at) > QUEUED_STALE_MS;
  if (job.status === "running") return now - Date.parse(job.started_at || job.created_at) > RUNNING_STALE_MS;
  return false;
}

/** A row as the API returns it: payload and result parsed, and `stale` set when no worker seems to be on it. */
export function toJob(row) {
  const job = { ...row, payload: parseJson(row.payload), result: parseJson(row.result) };
  if (isStale(job)) job.stale = true;
  return job;
}

/**
 * The workers share one queue (the `corpus-writer` concurrency group of the corpus repo's workflows:
 * one run at a time, the others wait their turn), so a queued job that is old is not yet a stale
 * one. It is only stale when the queue is idle too: nothing is running, and nothing has finished
 * within the time a queued job is given. Takes jobs from `toJob` and clears `stale` where the
 * queue is busy. AI highlights (`focus_reading`) run outside that queue, so they say nothing about it.
 * One extra query, and only when an old queued job is among them.
 */
export async function refineStale(jobs, now = Date.now()) {
  const suspects = jobs.filter((j) => j && j.status === "queued" && j.stale);
  if (!suspects.length) return jobs;
  const [row] = await query(
    `SELECT (SELECT COUNT(*) FROM jobs WHERE type <> 'focus_reading' AND status = 'running' AND COALESCE(started_at, created_at) > ?) AS running,
            (SELECT MAX(finished_at) FROM jobs WHERE type <> 'focus_reading') AS last_finished`,
    [new Date(now - RUNNING_STALE_MS).toISOString()]
  );
  const busy = Number(row?.running) > 0 || (row?.last_finished && now - Date.parse(row.last_finished) < QUEUED_STALE_MS);
  if (busy) for (const j of suspects) delete j.stale;
  return jobs;
}

export async function getJob(id) {
  const rows = await query(`SELECT ${JOB_COLUMNS} FROM jobs WHERE id = ?`, [id]);
  if (!rows[0]) return null;
  const [job] = await refineStale([toJob(rows[0])]);
  return job;
}

/** The job of this type that is queued or running, if any (the newest, should there be several). */
export async function activeJob(type) {
  const rows = await query(`SELECT ${JOB_COLUMNS} FROM jobs WHERE type = ? AND status IN ('queued', 'running') ORDER BY created_at DESC LIMIT 1`, [type]);
  if (!rows[0]) return null;
  const [job] = await refineStale([toJob(rows[0])]);
  return job;
}

/** Every job of this type that is queued or running, oldest first. */
export async function activeJobs(type) {
  const rows = await query(`SELECT ${JOB_COLUMNS} FROM jobs WHERE type = ? AND status IN ('queued', 'running') ORDER BY created_at, id`, [type]);
  return refineStale(rows.map(toJob));
}

export const STALE_ERROR =
  "No worker reported on this job: the workflow run did not start, or it stopped without reporting. Check the Actions tab of your corpus repository, then click Resync Zotero again.";
