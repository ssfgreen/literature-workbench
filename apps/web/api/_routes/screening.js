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

const repoOwner = () => (process.env.GITHUB_REPO_OWNER || "").trim();
const corpusRepo = () => (process.env.GITHUB_CORPUS_REPO || "").trim();
const WORKFLOW_FILE = "screening-apply.yml";
const githubApi = () => (process.env.GITHUB_API_BASE || "https://api.github.com").replace(/\/+$/, "");
const VALID = new Set(["include", "exclude", "clear"]);

function ghHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

/** Open (not yet applied) decisions, keyed by candidate id. */
async function openDecisions() {
  const rows = await query(
    "SELECT id, decision, note, decided_at FROM screening_decisions WHERE applied_at IS NULL ORDER BY decided_at, id"
  );
  const out = {};
  for (const row of rows) {
    out[row.id] = { decision: row.decision, ...(row.note ? { note: row.note } : {}), ...(row.decided_at ? { decided_at: row.decided_at } : {}) };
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
    if (typeof d.note === "string" && d.note.trim()) row.note = d.note.trim().slice(0, 500);
    rows.push(row);
  }
  return rows;
}

/** One statement per decision, in request order, so a later entry for the same id wins. */
function statementsFor(rows) {
  return rows.map((row) =>
    row.decision === "clear"
      ? { sql: "DELETE FROM screening_decisions WHERE id = ?", args: [row.id] }
      : {
          // Saving a decision again reopens it, unless it repeats one the worker has already applied:
          // a browser re-sending its old copy must not queue the same work twice.
          sql: `INSERT INTO screening_decisions (id, decision, note, decided_at, applied_at) VALUES (?, ?, ?, ?, NULL)
                ON CONFLICT(id) DO UPDATE SET
                  applied_at = CASE WHEN screening_decisions.decision = excluded.decision THEN screening_decisions.applied_at ELSE NULL END,
                  decided_at = CASE WHEN screening_decisions.decision = excluded.decision AND screening_decisions.applied_at IS NOT NULL
                                    THEN screening_decisions.decided_at ELSE excluded.decided_at END,
                  note = excluded.note,
                  decision = excluded.decision`,
          args: [row.id, row.decision, row.note ?? null, row.decided_at],
        }
  );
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

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const token = process.env.GITHUB_DISPATCH_TOKEN;
  const passcodeRequired = Boolean(process.env.SYNC_PASSCODE);

  try {
    if (req.method === "GET") {
      if (!dbConfigured()) return res.status(200).json({ ok: true, configured: false, passcodeRequired, decisions: {}, applyRun: null });
      const [decisions, applyRun] = await Promise.all([openDecisions(), latestApplyRun(token)]);
      return res.status(200).json({ ok: true, configured: true, passcodeRequired, decisions, applyRun });
    }

    if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method not allowed" });

    let body;
    try {
      body = parseBody(req);
    } catch {
      return res.status(400).json({ ok: false, error: "The request body is not valid JSON." });
    }
    if (!passcodeOk(req, res, "save screening decisions")) return;

    if (body.apply) {
      if (!token) {
        return res.status(503).json({ ok: false, error: "GITHUB_DISPATCH_TOKEN is not set on this deployment, so the apply workflow cannot be started." });
      }
      const owner = repoOwner();
      const repo = corpusRepo();
      if (!owner || !repo) {
        return res.status(503).json({ ok: false, error: "GITHUB_REPO_OWNER and GITHUB_CORPUS_REPO must be set on this deployment to start the apply workflow." });
      }
      const dispatch = await fetch(
        `${githubApi()}/repos/${owner}/${repo}/actions/workflows/${WORKFLOW_FILE}/dispatches`,
        { method: "POST", headers: ghHeaders(token), body: JSON.stringify({ ref: "main" }) }
      );
      if (!dispatch.ok) {
        const t = await dispatch.text().catch(() => "");
        return res.status(502).json({ ok: false, error: `Could not start the apply workflow (HTTP ${dispatch.status}): ${t.slice(0, 160)}` });
      }
      return res.status(200).json({
        ok: true,
        applyStarted: true,
        workflowUrl: `https://github.com/${owner}/${repo}/actions/workflows/${WORKFLOW_FILE}`,
      });
    }

    if (!dbConfigured()) {
      return res.status(503).json({ ok: false, configured: false, error: "TURSO_DATABASE_URL is not set on this deployment." });
    }
    const rows = cleanIncoming(body.decisions);
    if (rows.length === 0) return res.status(400).json({ ok: false, error: "No valid decisions in the request." });
    await writeBatch(statementsFor(rows));
    return res.status(200).json({ ok: true, saved: rows.length, decisions: await openDecisions() });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}
