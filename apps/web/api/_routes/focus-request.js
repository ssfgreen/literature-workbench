// Vercel Serverless Function: /api/focus-request
//
// "Request AI highlights" on a paper's page: has an agent pick the key passages of one paper
// (docs/specs/focus-reading.md). Queues a job (type `focus_reading`) and starts the corpus repo's
// focus-reading.yml, which reads the paper, commits the passages and brings the database in step; the
// viewer then reads them through /api/focus-reading. Nothing here calls a model.
//
//   GET ?paper_id=<id>  -> { ok, configured, can_start, has_text, job }
//                          has_text: the paper has converted text to read; job: its latest request, or null
//   POST { paper_id }   -> 202 { ok, job }           queued
//                          200 { ok, job, existing } this paper's reading is already under way
//     400 bad id · 401 passcode needed · 404 no such paper · 409 no text, or highlights exist already
//     429 too many under way · 502 GitHub refused · 503 not set up on this deployment
//
// Gated by the optional SYNC_PASSCODE, because a reading costs model use.

import { ID_PATTERN, dbConfigured, parseBody, passcodeOk, query, writeBatch } from "../_db.js";
import { JOB_COLUMNS, toJob as asJob } from "../_jobs.js";

export const FOCUS_JOB_TYPE = "focus_reading";
const WORKFLOW_FILE = "focus-reading.yml";
export const MAX_ACTIVE = 5;
const ACTIVE = "type = ? AND status IN ('queued', 'running')";
/** The workflow's own limit is 45 minutes, so a reading running for longer has died without saying so. */
const RUNNING_STALE_MS = 60 * 60 * 1000;
const STALE_REQUEST = "No worker reported on this reading, so it was given up.";

function toJob(row) {
  const job = asJob(row);
  if (job.status === "running" && Date.now() - Date.parse(job.started_at || job.created_at) > RUNNING_STALE_MS) job.stale = true;
  return job;
}

const env = (name) => (process.env[name] || "").trim();
const githubApi = () => (process.env.GITHUB_API_BASE || "https://api.github.com").replace(/\/+$/, "");
const canStart = () => Boolean(env("GITHUB_DISPATCH_TOKEN") && env("GITHUB_REPO_OWNER") && env("GITHUB_CORPUS_REPO"));

/** Starts the workflow. Returns null, or what went wrong. */
async function startWorker(inputs) {
  try {
    const res = await fetch(`${githubApi()}/repos/${env("GITHUB_REPO_OWNER")}/${env("GITHUB_CORPUS_REPO")}/actions/workflows/${WORKFLOW_FILE}/dispatches`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env("GITHUB_DISPATCH_TOKEN")}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: JSON.stringify({ ref: "main", inputs }),
    });
    if (res.ok) return null;
    return `The reading could not be started (GitHub answered HTTP ${res.status}).`;
  } catch (err) {
    return `The reading could not be started: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** The handler, with its database and worker passed in so tests can run it against a local libSQL file. */
export function createFocusRequestHandler(deps = { dbConfigured, query, writeBatch, canStart, startWorker }) {
  async function latestJob(paperId) {
    const rows = await deps.query(
      `SELECT ${JOB_COLUMNS} FROM jobs WHERE type = ? AND json_extract(payload, '$.paper_id') = ? ORDER BY created_at DESC, id DESC LIMIT 1`,
      [FOCUS_JOB_TYPE, paperId]
    );
    return rows[0] ? toJob(rows[0]) : null;
  }
  const paperRow = async (paperId) => (await deps.query("SELECT markdown_path FROM papers WHERE id = ?", [paperId]))[0] ?? null;

  /** True when the viewer already shows highlights for the paper's current text. */
  async function hasHighlights(paperId) {
    try {
      const rows = await deps.query(
        `SELECT 1 FROM agent_highlight_sets s JOIN paper_fulltext t ON t.paper_id = s.paper_id AND t.sha256 = s.text_sha256 WHERE s.paper_id = ? AND s.kept > 0`,
        [paperId]
      );
      return rows.length > 0;
    } catch (err) {
      if (/no such table/i.test(err instanceof Error ? err.message : String(err))) return false;
      throw err;
    }
  }

  const fail = (id, error) =>
    deps.writeBatch([
      {
        sql: "UPDATE jobs SET status = 'failed', error = ?, finished_at = ? WHERE id = ? AND status IN ('queued', 'running')",
        args: [error, new Date().toISOString(), id],
      },
    ]);

  async function request(paperId, res) {
    const paper = await paperRow(paperId);
    if (!paper) return res.status(404).json({ ok: false, error: "This paper is not in the library." });
    if (!paper.markdown_path) return res.status(409).json({ ok: false, error: "This paper has no converted text yet, so there is nothing to read." });
    if (await hasHighlights(paperId)) return res.status(409).json({ ok: false, error: "This paper already has AI highlights." });

    // Requests nobody is working on must not block this one, or count against the limit for ever.
    const active = (await deps.query(`SELECT ${JOB_COLUMNS} FROM jobs WHERE ${ACTIVE}`, [FOCUS_JOB_TYPE])).map(toJob);
    for (const j of active) if (j.stale) await fail(j.id, STALE_REQUEST);

    const now = new Date().toISOString();
    const id = `${process.env.JOB_ID_PREFIX || "focus-"}${now.replace(/[-:T]/g, "").slice(0, 14)}-${Math.random().toString(36).slice(2, 8)}`;
    // The insert itself checks, so two taps at once cannot both start a reading.
    const [inserted] = await deps.writeBatch([
      {
        sql: `INSERT INTO jobs (id, type, status, payload, created_at)
              SELECT ?, ?, 'queued', ?, ?
              WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE ${ACTIVE} AND json_extract(payload, '$.paper_id') = ?)
                AND (SELECT COUNT(*) FROM jobs WHERE ${ACTIVE}) < ?`,
        args: [id, FOCUS_JOB_TYPE, JSON.stringify({ paper_id: paperId }), now, FOCUS_JOB_TYPE, paperId, FOCUS_JOB_TYPE, MAX_ACTIVE],
      },
    ]);
    if (!inserted.rowsAffected) {
      const job = await latestJob(paperId);
      if (job && (job.status === "queued" || job.status === "running")) return res.status(200).json({ ok: true, existing: true, job });
      return res.status(429).json({ ok: false, error: `${MAX_ACTIVE} papers are already being read. Try again when one has finished.` });
    }
    const error = await deps.startWorker({ job_id: id, paper_id: paperId });
    if (error) {
      await fail(id, error);
      return res.status(502).json({ ok: false, error, job: await latestJob(paperId) });
    }
    return res.status(202).json({ ok: true, job: await latestJob(paperId) });
  }

  return async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    try {
      if (req.method !== "GET" && req.method !== "POST") {
        res.setHeader("Allow", "GET, POST");
        return res.status(405).json({ ok: false, error: "Method not allowed" });
      }
      let paperId;
      try {
        paperId = req.method === "GET" ? req.query?.paper_id : parseBody(req).paper_id;
      } catch {
        return res.status(400).json({ ok: false, error: "Body must be JSON." });
      }
      if (typeof paperId !== "string" || !ID_PATTERN.test(paperId)) return res.status(400).json({ ok: false, error: "Invalid paper_id." });

      if (req.method === "GET") {
        if (!deps.dbConfigured()) return res.status(200).json({ ok: true, configured: false, can_start: false, has_text: false, job: null });
        const [paper, job] = await Promise.all([paperRow(paperId), latestJob(paperId)]);
        return res.status(200).json({ ok: true, configured: true, can_start: deps.canStart(), has_text: Boolean(paper?.markdown_path), job });
      }

      if (!passcodeOk(req, res, "request AI highlights")) return;
      if (!deps.dbConfigured()) return res.status(503).json({ ok: false, error: "This deployment has no database, so a reading cannot be requested." });
      if (!deps.canStart()) return res.status(503).json({ ok: false, error: "GITHUB_DISPATCH_TOKEN, GITHUB_REPO_OWNER and GITHUB_CORPUS_REPO must be set on this deployment to request a reading." });
      return await request(paperId, res);
    } catch (err) {
      return res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  };
}

export default createFocusRequestHandler();
