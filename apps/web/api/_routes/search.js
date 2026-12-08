// Vercel Serverless Function: /api/search
//
// "Submit a query, the system searches and screens it." This endpoint only queues the work: it
// validates the request, inserts a row in the `jobs` table (type `search`, status `queued`, the
// request as its payload) and dispatches the corpus repo's search.yml with the job id. The worker
// (`lit search-job`) asks the sources, records the search as a PRISMA-S run, merges duplicates, looks
// up missing abstracts in the other sources, pre-screens the records that have an abstract with the
// keyword pre-screen (not a language model) and marks the rest `needs_abstract`. Follow the job with
// GET /api/jobs?id=<job id> or GET /api/jobs?type=search.
//
//   GET   -> what this deployment accepts: the sources, the defaults and limits, the known lenses
//   POST  { query, sources?, lens_id?, limit?, from_year?, note? }
//         query      the search terms, 3 to 500 characters
//         sources    any of openalex, semantic-scholar, crossref, arxiv, eric
//                    (default: openalex, semantic-scholar, crossref, as the PRISMA-S protocol uses)
//         lens_id    file the run under this lens (one that a recorded search run already uses)
//         limit      at most this many records from EACH source, 1 to 100 (default 25, the protocol's)
//         from_year  only records published in this year or later
//         note       free text kept with the run, up to 500 characters
//     202 { ok, job, ahead }             queued; `ahead` searches are queued or running before it
//     400 { ok: false, error, errors }   the request is not valid (every problem is listed; unknown fields are refused)
//     401 { ok: false, passcodeRequired } the passcode is missing or wrong (header `x-sync-passcode`)
//     409 { ok: false, duplicate, job }  the same search is already queued or running (`job` is that one)
//     429 { ok: false, error }           too many searches are waiting (at most 20 queued or running)
//     502 { ok: false, job, error }      the worker could not be started; the job is recorded as failed
//     503 { ok: false, error }           the database or the GitHub token/repo is not configured
//
// Several searches may be queued: the workflows of the corpus repo share one concurrency group, so
// they run one after another. Two requests are "the same search" when query (ignoring case and
// repeated spaces), sources, lens, limit and from_year are equal; the note does not count.
// Writes are gated by the optional SYNC_PASSCODE, like every other write endpoint.

import { dbConfigured, parseBody, passcodeOk, query, writeBatch } from "../_db.js";
import { SEARCH_JOB_TYPE, activeJobs, getJob } from "../_jobs.js";

const repoOwner = () => (process.env.GITHUB_REPO_OWNER || "").trim();
const corpusRepo = () => (process.env.GITHUB_CORPUS_REPO || "").trim();
const WORKFLOW_FILE = "search.yml";
const workflowUrl = () => {
  const owner = repoOwner();
  const repo = corpusRepo();
  return owner && repo ? `https://github.com/${owner}/${repo}/actions/workflows/${WORKFLOW_FILE}` : "";
};
const githubApi = () => (process.env.GITHUB_API_BASE || "https://api.github.com").replace(/\/+$/, "");

// Keep in step with SEARCH_JOB_DEFAULTS in packages/cli/src/searchJob.ts: the worker validates
// the payload again with the same rules.
export const SOURCES = [
  { id: "openalex", label: "OpenAlex" },
  { id: "semantic-scholar", label: "Semantic Scholar" },
  { id: "crossref", label: "Crossref" },
  { id: "arxiv", label: "arXiv" },
  { id: "eric", label: "ERIC" },
];
export const DEFAULTS = { sources: ["openalex", "semantic-scholar", "crossref"], limit: 25 };
export const LIMITS = { max_limit: 100, min_year: 1900, min_query_chars: 3, max_query_chars: 500, max_note_chars: 500, max_active: 20 };
const FIELDS = new Set(["query", "sources", "lens_id", "limit", "from_year", "note", "passcode"]);
const LENS_PATTERN = /^[a-z0-9][a-z0-9-]{0,59}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const STALE_ERROR =
  "No worker reported on this job: the workflow run did not start, or it stopped without reporting. Check the Actions tab of your corpus repository, then submit the search again.";

const squash = (s) => s.replace(/\s+/g, " ").trim();

/**
 * Check a request body and fill in the defaults. Returns { request } or { errors: [...] }.
 * `knownLenses` is null when the lenses could not be listed (the pattern alone is checked then).
 */
export function validateSearchRequest(body, knownLenses = null, thisYear = new Date().getUTCFullYear()) {
  const errors = [];
  if (!body || typeof body !== "object" || Array.isArray(body)) return { errors: ["The request body must be a JSON object."] };
  for (const key of Object.keys(body)) if (!FIELDS.has(key)) errors.push(`Unknown field "${key}".`);

  let q = "";
  if (typeof body.query !== "string") errors.push('"query" is required and must be a string.');
  else if (CONTROL_CHARS.test(body.query)) errors.push('"query" must not contain control characters.');
  else {
    q = squash(body.query);
    if (q.length < LIMITS.min_query_chars || q.length > LIMITS.max_query_chars) {
      errors.push(`"query" must be ${LIMITS.min_query_chars} to ${LIMITS.max_query_chars} characters long (it is ${q.length}).`);
    }
  }

  const known = SOURCES.map((s) => s.id);
  let sources = DEFAULTS.sources;
  if (body.sources !== undefined) {
    if (!Array.isArray(body.sources) || body.sources.length === 0) errors.push(`"sources" must be a non-empty list of: ${known.join(", ")}.`);
    else {
      const bad = body.sources.filter((s) => typeof s !== "string" || !known.includes(s));
      if (bad.length) errors.push(`Unknown source(s): ${bad.map((s) => JSON.stringify(s)).join(", ")}. Known: ${known.join(", ")}.`);
      else if (new Set(body.sources).size !== body.sources.length) errors.push('"sources" must not list a source twice.');
      else sources = known.filter((s) => body.sources.includes(s)); // canonical order
    }
  }

  let limit = DEFAULTS.limit;
  if (body.limit !== undefined) {
    if (!Number.isInteger(body.limit) || body.limit < 1 || body.limit > LIMITS.max_limit) {
      errors.push(`"limit" must be a whole number from 1 to ${LIMITS.max_limit} (records per source).`);
    } else limit = body.limit;
  }

  let fromYear;
  if (body.from_year !== undefined && body.from_year !== null) {
    if (!Number.isInteger(body.from_year) || body.from_year < LIMITS.min_year || body.from_year > thisYear) {
      errors.push(`"from_year" must be a year from ${LIMITS.min_year} to ${thisYear}.`);
    } else fromYear = body.from_year;
  }

  let lensId;
  if (body.lens_id !== undefined && body.lens_id !== null && body.lens_id !== "") {
    if (typeof body.lens_id !== "string" || !LENS_PATTERN.test(body.lens_id)) errors.push('"lens_id" is not a valid lens id.');
    else if (knownLenses && !knownLenses.includes(body.lens_id)) errors.push(`Unknown lens "${body.lens_id}". Known: ${knownLenses.join(", ") || "none"}.`);
    else lensId = body.lens_id;
  }

  let note;
  if (body.note !== undefined && body.note !== null) {
    if (typeof body.note !== "string") errors.push('"note" must be a string.');
    else if (CONTROL_CHARS.test(body.note)) errors.push('"note" must not contain control characters.');
    else if (squash(body.note).length > LIMITS.max_note_chars) errors.push(`"note" must be at most ${LIMITS.max_note_chars} characters long.`);
    else note = squash(body.note) || undefined;
  }

  if (errors.length) return { errors };
  return {
    request: {
      query: q,
      sources,
      ...(lensId ? { lens_id: lensId } : {}),
      limit,
      ...(fromYear ? { from_year: fromYear } : {}),
      ...(note ? { note } : {}),
    },
  };
}

/** Two requests with the same key are the same search. The note is not part of it. */
export function searchKey(r) {
  return JSON.stringify([r.query.toLowerCase(), r.sources, r.lens_id ?? "", r.limit, r.from_year ?? 0]);
}

/** The lenses a search can be filed under: those the recorded search runs use. */
async function knownLenses() {
  const rows = await query("SELECT DISTINCT lens_id FROM search_runs WHERE lens_id IS NOT NULL AND lens_id != '' ORDER BY lens_id");
  return rows.map((r) => String(r.lens_id));
}

function newJobId() {
  const prefix = process.env.JOB_ID_PREFIX || "search-";
  return `${prefix}${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}-${Math.random().toString(36).slice(2, 8)}`;
}

const ACTIVE = "type = ? AND status IN ('queued', 'running')";

/** Queue one search and start its worker. Returns { status, body } for the HTTP answer. */
async function queueSearch(token, request) {
  const key = searchKey(request);

  // A job nobody is working on must not block its own resubmission, or count against the queue for ever.
  let active = await activeJobs(SEARCH_JOB_TYPE);
  const stale = active.filter((j) => j.stale);
  if (stale.length) {
    const now = new Date().toISOString();
    await writeBatch(
      stale.map((j) => ({
        sql: "UPDATE jobs SET status = 'failed', error = ?, finished_at = ? WHERE id = ? AND status IN ('queued', 'running')",
        args: [STALE_ERROR, now, j.id],
      }))
    );
    active = active.filter((j) => !j.stale);
  }

  const id = newJobId();
  const now = new Date().toISOString();
  const payload = { ...request, key, requested_at: now };
  // The insert itself checks for a duplicate and for a full queue, so two submissions at once cannot both pass.
  const [inserted] = await writeBatch([
    {
      sql: `INSERT INTO jobs (id, type, status, payload, created_at)
            SELECT ?, ?, 'queued', ?, ?
            WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE ${ACTIVE} AND json_extract(payload, '$.key') = ?)
              AND (SELECT COUNT(*) FROM jobs WHERE ${ACTIVE}) < ?`,
      args: [id, SEARCH_JOB_TYPE, JSON.stringify(payload), now, SEARCH_JOB_TYPE, key, SEARCH_JOB_TYPE, LIMITS.max_active],
    },
  ]);
  if (!inserted.rowsAffected) {
    const current = await activeJobs(SEARCH_JOB_TYPE);
    const twin = current.find((j) => j.payload && j.payload.key === key);
    if (twin) {
      return {
        status: 409,
        body: { ok: false, duplicate: true, job: twin, error: `The same search is already ${twin.status} (job ${twin.id}). It was not queued a second time.` },
      };
    }
    return {
      status: 429,
      body: { ok: false, error: `${current.length} searches are already queued or running (the most allowed is ${LIMITS.max_active}). Wait for some to finish.` },
    };
  }

  let error = null;
  const owner = repoOwner();
  const repo = corpusRepo();
  try {
    const dispatch = await fetch(`${githubApi()}/repos/${owner}/${repo}/actions/workflows/${WORKFLOW_FILE}/dispatches`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: JSON.stringify({ ref: "main", inputs: { job_id: id } }),
    });
    if (!dispatch.ok) {
      const t = await dispatch.text().catch(() => "");
      error = `The search workflow could not be started (GitHub answered HTTP ${dispatch.status}): ${t.slice(0, 200)}`;
    }
  } catch (err) {
    error = `The search workflow could not be started: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (error) {
    // Not left queued: nothing would ever pick it up, and it would block the same search from being submitted again.
    await writeBatch([{ sql: "UPDATE jobs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?", args: [error, new Date().toISOString(), id] }]);
    return { status: 502, body: { ok: false, job: await getJob(id), error } };
  }
  return { status: 202, body: { ok: true, job: await getJob(id), ahead: active.length } };
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const token = process.env.GITHUB_DISPATCH_TOKEN;
  const owner = repoOwner();
  const repo = corpusRepo();
  const wfUrl = workflowUrl();

  if (req.method === "GET") {
    let lenses = [];
    try {
      if (dbConfigured()) lenses = await knownLenses();
    } catch {
      // the form still works without the lens list
    }
    return res.status(200).json({
      ok: true,
      databaseConfigured: dbConfigured(),
      githubConfigured: Boolean(token && owner && repo),
      passcodeRequired: Boolean(process.env.SYNC_PASSCODE),
      workflowUrl: wfUrl,
      sources: SOURCES,
      defaults: DEFAULTS,
      limits: LIMITS,
      lenses,
      screening: "keyword_prescreen",
    });
  }
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method not allowed" });

  let body;
  try {
    body = parseBody(req);
  } catch {
    return res.status(400).json({ ok: false, error: "The request body is not valid JSON.", errors: ["The request body is not valid JSON."] });
  }
  if (!passcodeOk(req, res, "start a search")) return;

  try {
    let lenses = null;
    if (dbConfigured() && body && typeof body === "object" && body.lens_id) lenses = await knownLenses();
    const { request, errors } = validateSearchRequest(body, lenses);
    if (errors) return res.status(400).json({ ok: false, error: errors.join(" "), errors });
    if (!dbConfigured()) return res.status(503).json({ ok: false, error: "TURSO_DATABASE_URL is not set on this deployment, so a search cannot be queued." });
    if (!token) return res.status(503).json({ ok: false, error: "GITHUB_DISPATCH_TOKEN is not set on this deployment, so the search worker cannot be started." });
    if (!owner || !repo) return res.status(503).json({ ok: false, error: "GITHUB_REPO_OWNER and GITHUB_CORPUS_REPO must be set on this deployment, so the search worker cannot be started." });
    const { status, body: answer } = await queueSearch(token, request);
    return res.status(status).json({ ...answer, workflowUrl: wfUrl });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}
