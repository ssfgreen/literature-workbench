// Vercel Serverless Function: /api/reading-list-sync
//
// The "Sync reading lists" button. Reading list manifests live in the corpus repo, under research/
// (any JSON file whose name contains "reading_list"). The corpus repo's reading-list-sync.yml, started
// with no inputs, applies every manifest that is new or changed since it was last applied, and records
// what it applied in research/.reading-list-sync.json (each file's git blob sha). See
// packages/cli/src/readingListSync.ts for the manifest's optional `sync` block.
//
//   GET   -> { ok, githubConfigured, passcodeRequired, workflowUrl,
//              pending: [{ path, reason: "new" | "changed" }] | null,   null when GitHub could not be read
//              pendingError?, run: { status, conclusion, created_at, html_url } | null }
//   POST  -> dispatches reading-list-sync.yml on main with no inputs
//     202 { ok, workflowUrl, dispatched_at }
//     401 { ok: false, passcodeRequired }
//     502 { ok: false, error }     GitHub refused the dispatch
//     503 { ok: false, error }     the GitHub token or repo is not configured
//
// Nothing is written to the database here: the workflow does that, and the viewer reloads the list
// when the run finishes. Writes are gated by the optional SYNC_PASSCODE.

import { passcodeOk } from "../_db.js";

const WORKFLOW_FILE = "reading-list-sync.yml";
const STATE_FILE = "research/.reading-list-sync.json";
const MANIFEST_NAME = /reading_list[^/]*\.json$/i;

const repoOwner = () => (process.env.GITHUB_REPO_OWNER || "").trim();
const corpusRepo = () => (process.env.GITHUB_CORPUS_REPO || "").trim();
const githubApi = () => (process.env.GITHUB_API_BASE || "https://api.github.com").replace(/\/+$/, "");
const workflowUrl = () => {
  const owner = repoOwner();
  const repo = corpusRepo();
  return owner && repo ? `https://github.com/${owner}/${repo}/actions/workflows/${WORKFLOW_FILE}` : "";
};

function ghHeaders(token, accept = "application/vnd.github+json") {
  return { Authorization: `Bearer ${token}`, Accept: accept, "X-GitHub-Api-Version": "2022-11-28" };
}

/** Same rule as the CLI's isReadingListManifest, for a path relative to research/. */
export function isManifestPath(relToResearch) {
  const base = relToResearch.slice(relToResearch.lastIndexOf("/") + 1);
  return !relToResearch.split("/").some((part) => part.startsWith(".")) && MANIFEST_NAME.test(base);
}

/**
 * Which manifests differ from the recorded state.
 * `tree` is the recursive git tree of research/ ([{ path, type, sha }]), `state` the parsed state file.
 */
export function pendingFromTree(tree, state) {
  const files = (state && typeof state === "object" && state.files && typeof state.files === "object" && state.files) || {};
  const out = [];
  for (const entry of tree) {
    if (entry.type !== "blob" || !isManifestPath(entry.path)) continue;
    const full = `research/${entry.path}`;
    const prior = files[full];
    if (prior?.sha === entry.sha) continue;
    out.push({ path: full, reason: prior ? "changed" : "new" });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

async function ghJson(url, token) {
  const res = await fetch(url, { headers: ghHeaders(token) });
  if (!res.ok) {
    const err = new Error(`GitHub answered HTTP ${res.status} for ${url.replace(githubApi(), "")}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

async function readPending(token, owner, repo) {
  const base = `${githubApi()}/repos/${owner}/${repo}`;
  const root = await ghJson(`${base}/git/trees/main`, token);
  const research = (root.tree || []).find((e) => e.path === "research" && e.type === "tree");
  if (!research) return [];
  const [tree, state] = await Promise.all([
    ghJson(`${base}/git/trees/${research.sha}?recursive=1`, token),
    (async () => {
      const res = await fetch(`${base}/contents/${STATE_FILE}?ref=main`, { headers: ghHeaders(token, "application/vnd.github.raw+json") });
      if (res.status === 404) return { files: {} };
      if (!res.ok) throw new Error(`GitHub answered HTTP ${res.status} for the sync state file`);
      return JSON.parse(await res.text());
    })(),
  ]);
  return pendingFromTree(tree.tree || [], state);
}

async function latestRun(token, owner, repo) {
  const data = await ghJson(`${githubApi()}/repos/${owner}/${repo}/actions/workflows/${WORKFLOW_FILE}/runs?per_page=1`, token);
  const r = data.workflow_runs?.[0];
  return r ? { status: r.status, conclusion: r.conclusion, created_at: r.created_at, html_url: r.html_url } : null;
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const token = process.env.GITHUB_DISPATCH_TOKEN;
  const owner = repoOwner();
  const repo = corpusRepo();
  const configured = Boolean(token && owner && repo);

  if (req.method === "GET") {
    const answer = {
      ok: true,
      githubConfigured: configured,
      passcodeRequired: Boolean(process.env.SYNC_PASSCODE),
      workflowUrl: workflowUrl(),
      pending: null,
      run: null,
    };
    if (!configured) return res.status(200).json(answer);
    const [pending, run] = await Promise.allSettled([readPending(token, owner, repo), latestRun(token, owner, repo)]);
    if (pending.status === "fulfilled") answer.pending = pending.value;
    else answer.pendingError = pending.reason instanceof Error ? pending.reason.message : String(pending.reason);
    if (run.status === "fulfilled") answer.run = run.value;
    else answer.runError = run.reason instanceof Error ? run.reason.message : String(run.reason);
    return res.status(200).json(answer);
  }
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method not allowed" });

  if (!passcodeOk(req, res, "sync the reading lists")) return;
  if (!token) return res.status(503).json({ ok: false, error: "GITHUB_DISPATCH_TOKEN is not set on this deployment, so the sync cannot be started." });
  if (!owner || !repo) return res.status(503).json({ ok: false, error: "GITHUB_REPO_OWNER and GITHUB_CORPUS_REPO must be set on this deployment, so the sync cannot be started." });

  const dispatchedAt = new Date().toISOString();
  try {
    const dispatch = await fetch(`${githubApi()}/repos/${owner}/${repo}/actions/workflows/${WORKFLOW_FILE}/dispatches`, {
      method: "POST",
      headers: { ...ghHeaders(token), "Content-Type": "application/json" },
      // No inputs: the workflow then applies every new or changed manifest.
      body: JSON.stringify({ ref: "main" }),
    });
    if (!dispatch.ok) {
      const t = await dispatch.text().catch(() => "");
      return res.status(502).json({ ok: false, error: `The sync could not be started (GitHub answered HTTP ${dispatch.status}): ${t.slice(0, 200)}`, workflowUrl: workflowUrl() });
    }
  } catch (err) {
    return res.status(502).json({ ok: false, error: `The sync could not be started: ${err instanceof Error ? err.message : String(err)}`, workflowUrl: workflowUrl() });
  }
  return res.status(202).json({ ok: true, workflowUrl: workflowUrl(), dispatched_at: dispatchedAt });
}
