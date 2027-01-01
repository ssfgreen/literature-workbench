// Vercel Serverless Function: /api/screening
//
// Keeps the owner's title/abstract screening decisions in the database (table `screening_decisions`,
// one row per candidate id), so they are the same on every browser and device.
//
//   GET                          -> the decisions not yet applied to the catalogue, and the last apply run
//   POST { decisions: [...] }    -> saves them: "include" / "exclude" upsert the row, "clear" deletes it
//   POST { apply: true }         -> starts the "Apply Screening Decisions" workflow in your corpus repository,
//                                   which runs `lit candidates apply`, re-exports and updates the live DB
//
// A decision the worker has applied (`applied_at` set) is already reflected in graph.json, so GET
// leaves it out. Writes are gated by the optional SYNC_PASSCODE, like the Zotero re-sync.

import { ID_PATTERN, dbConfigured, parseBody, passcodeOk, query, writeBatch } from "../_db.js";
import { resolveWorkIds } from "../_works.js";

const repoOwner = () => (process.env.GITHUB_REPO_OWNER || "").trim();
const corpusRepo = () => (process.env.GITHUB_CORPUS_REPO || "").trim();
const WORKFLOW_FILE = "screening-apply.yml";
const githubApi = () => (process.env.GITHUB_API_BASE || "https://api.github.com").replace(/\/+$/, "");
const VALID = new Set(["include", "exclude", "clear"]);
const workIdColumnReady = new WeakSet();

async function ensureWorkIdColumn(queryFn) {
  if (workIdColumnReady.has(queryFn)) return;
  const cols = await queryFn("PRAGMA table_info(screening_decisions)");
  const have = new Set(cols.map((c) => String(c.name)));
  if (!have.has("work_id")) {
    try {
      await queryFn("ALTER TABLE screening_decisions ADD COLUMN work_id TEXT");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/duplicate column name/i.test(msg)) throw err;
    }
  }
  workIdColumnReady.add(queryFn);
}

function ghHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

/** Open (not yet applied) decisions, keyed by candidate id. */
async function openDecisions(queryFn) {
  await ensureWorkIdColumn(queryFn);
  const rows = await queryFn(
    "SELECT id, work_id, decision, note, decided_at FROM screening_decisions WHERE applied_at IS NULL ORDER BY decided_at, id"
  );
  const out = {};
  for (const row of rows) {
    out[row.id] = {
      decision: row.decision,
      ...(row.work_id ? { work_id: String(row.work_id) } : {}),
      ...(row.note ? { note: row.note } : {}),
      ...(row.decided_at ? { decided_at: row.decided_at } : {}),
    };
  }
  return out;
}

export function cleanIncoming(raw) {
  if (!Array.isArray(raw)) return [];
  const now = new Date().toISOString();
  const rows = [];
  for (const d of raw.slice(0, 500)) {
    if (!d || typeof d.id !== "string" || !ID_PATTERN.test(d.id) || !VALID.has(d.decision)) continue;
    const row = { id: d.id, decision: d.decision, decided_at: now };
    if (typeof d.work_id === "string" && ID_PATTERN.test(d.work_id)) row.work_id = d.work_id;
    if (typeof d.note === "string" && d.note.trim()) row.note = d.note.trim().slice(0, 500);
    rows.push(row);
  }
  return rows;
}

/** One statement per decision, in request order, so a later entry for the same id wins. */
export function statementsFor(rows, resolvedWorkIds = new Map()) {
  return rows.map((row) => {
    const workId = row.work_id ?? resolvedWorkIds.get(row.id) ?? null;
    if (row.decision === "clear") {
      // Clearing by a legacy id removes that decision only. Clearing by a work's own id also removes the
      // work's other open decisions; applied ones stay, so a stale browser copy cannot queue them again.
      return resolvedWorkIds.get(row.id) === row.id
        ? { sql: "DELETE FROM screening_decisions WHERE id = ? OR (work_id = ? AND applied_at IS NULL)", args: [row.id, row.id] }
        : { sql: "DELETE FROM screening_decisions WHERE id = ?", args: [row.id] };
    }
    return {
      // Saving a decision again reopens it, unless it repeats one the worker has already applied:
      // a browser re-sending its old copy must not queue the same work twice.
      sql: `INSERT INTO screening_decisions (id, work_id, decision, note, decided_at, applied_at) VALUES (?, ?, ?, ?, ?, NULL)
            ON CONFLICT(id) DO UPDATE SET
              work_id = COALESCE(excluded.work_id, screening_decisions.work_id),
              applied_at = CASE WHEN screening_decisions.decision = excluded.decision THEN screening_decisions.applied_at ELSE NULL END,
              decided_at = CASE WHEN screening_decisions.decision = excluded.decision AND screening_decisions.applied_at IS NOT NULL
                                THEN screening_decisions.decided_at ELSE excluded.decided_at END,
              note = excluded.note,
              decision = excluded.decision`,
      args: [row.id, workId, row.decision, row.note ?? null, row.decided_at],
    };
  });
}

async function latestApplyRun(token) {
  const owner = repoOwner();
  const repo = corpusRepo();
  if (!token || !owner || !repo) return null;
  try {
    const res = await fetch(
      `${githubApi()}/repos/${owner}/${repo}/actions/workflows/${WORKFLOW_FILE}/runs?per_page=1`,
      { headers: ghHeaders(token) }
    );
    if (!res.ok) return null;
    const run = (await res.json()).workflow_runs?.[0];
    return run ? { status: run.status, conclusion: run.conclusion, html_url: run.html_url, created_at: run.created_at } : null;
  } catch {
    return null;
  }
}

/** Starts the apply workflow: { status, body } as this endpoint answers. Also used when a cited paper is added to the library. */
export async function startApply() {
  const token = process.env.GITHUB_DISPATCH_TOKEN;
  if (!token) {
    return { status: 503, body: { ok: false, error: "GITHUB_DISPATCH_TOKEN is not set on this deployment, so the apply workflow cannot be started." } };
  }
  const owner = repoOwner();
  const repo = corpusRepo();
  if (!owner || !repo) {
    return { status: 503, body: { ok: false, error: "GITHUB_REPO_OWNER and GITHUB_CORPUS_REPO must be set on this deployment to start the apply workflow." } };
  }
  const dispatch = await fetch(
    `${githubApi()}/repos/${owner}/${repo}/actions/workflows/${WORKFLOW_FILE}/dispatches`,
    { method: "POST", headers: ghHeaders(token), body: JSON.stringify({ ref: "main" }) }
  );
  if (!dispatch.ok) {
    const t = await dispatch.text().catch(() => "");
    return { status: 502, body: { ok: false, error: `Could not start the apply workflow (HTTP ${dispatch.status}): ${t.slice(0, 160)}` } };
  }
  return { status: 200, body: { ok: true, applyStarted: true, workflowUrl: `https://github.com/${owner}/${repo}/actions/workflows/${WORKFLOW_FILE}` } };
}

/** The statements that save `rows` (from cleanIncoming), each tied to its live work where there is one. */
export async function decisionStatements(queryFn, rows) {
  await ensureWorkIdColumn(queryFn);
  const idsToResolve = rows.flatMap((r) => [r.id, r.work_id]).filter(Boolean);
  const resolvedWorkIds = await resolveWorkIds(queryFn, idsToResolve, { preferScreening: true });
  // A work_id from the client is kept only when it names a live work; otherwise the decision's id decides.
  for (const r of rows) if (r.work_id && resolvedWorkIds.get(r.work_id) !== r.work_id) delete r.work_id;
  return statementsFor(rows, resolvedWorkIds);
}

export function createScreeningHandler(deps = {}) {
  const isConfigured = deps.dbConfigured ?? dbConfigured;
  const queryFn = deps.query ?? query;
  const writeBatchFn = deps.writeBatch ?? writeBatch;
  const checkPasscode = deps.passcodeOk ?? passcodeOk;
  const getLatestApplyRun = deps.latestApplyRun ?? latestApplyRun;

  return async function handler(req, res) {
    res.setHeader("Cache-Control", "no-store");
    const token = process.env.GITHUB_DISPATCH_TOKEN;
    const passcodeRequired = Boolean(process.env.SYNC_PASSCODE);

    try {
      if (req.method === "GET") {
        if (!isConfigured()) return res.status(200).json({ ok: true, configured: false, passcodeRequired, decisions: {}, applyRun: null });
        const [decisions, applyRun] = await Promise.all([openDecisions(queryFn), getLatestApplyRun(token)]);
        return res.status(200).json({ ok: true, configured: true, passcodeRequired, decisions, applyRun });
      }

      if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method not allowed" });

      let body;
      try {
        body = parseBody(req);
      } catch {
        return res.status(400).json({ ok: false, error: "The request body is not valid JSON." });
      }
      if (!checkPasscode(req, res, "save screening decisions")) return;

      if (body.apply) {
        const { status, body: answer } = await startApply();
        return res.status(status).json(answer);
      }

      if (!isConfigured()) {
        return res.status(503).json({ ok: false, configured: false, error: "TURSO_DATABASE_URL is not set on this deployment." });
      }
      const rows = cleanIncoming(body.decisions);
      if (rows.length === 0) return res.status(400).json({ ok: false, error: "No valid decisions in the request." });
      await writeBatchFn(await decisionStatements(queryFn, rows));
      return res.status(200).json({ ok: true, saved: rows.length, decisions: await openDecisions(queryFn) });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  };
}

export default createScreeningHandler();
