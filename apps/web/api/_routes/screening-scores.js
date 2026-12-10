// Vercel Serverless Function: /api/screening-scores (via api/router.js)
//
// Builds the ScreeningScoresFile payload directly from Turso `screening_log`, matching
// literature-search/src/agentScreen.ts (`buildScreeningScores`).
//
//   GET -> { generated_at, note, count, runs, rows }
//          Optional query params: ?min_proximity=&decision=&limit=&offset=
//          Sets Cache-Control: private, max-age=30, ETag (SHA-256), supports If-None-Match -> 304.

import { dbConfigured, query } from "../_db.js";
import { computeEtag, matchesIfNoneMatch, parseJsonSafe } from "../_http.js";
import { hasUsableAbstract } from "@lit-workbench/core/dist/abstractPolicy.js";
import { DEFAULT_ADMISSION, admit } from "@lit-workbench/core/dist/admission.js";

const PAGE_SIZE = 2000;
const NOTE =
  "Agent draft scores (provenance agent_draft, see runs). A reading aid, not a screening decision: `decision` and `decided_by` are the pipeline's and the owner's.";

const opt = (v) => (v === null || v === undefined ? undefined : v);

function normalizeScreeningRow(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.data === "string") {
    const parsed = parseJsonSafe(raw.data);
    return parsed && typeof parsed === "object" ? parsed : null;
  }
  if (raw.data && typeof raw.data === "object") return raw.data;

  const authors = Array.isArray(raw.authors) ? raw.authors : parseJsonSafe(raw.authors, []);
  const agentScreen =
    raw.agent_screen && typeof raw.agent_screen === "object"
      ? raw.agent_screen
      : parseJsonSafe(raw.agent_screen, null);

  return {
    id: raw.id,
    paper_id: opt(raw.paper_id),
    title: raw.title ?? "",
    authors: Array.isArray(authors) ? authors : [],
    year: raw.year ?? null,
    venue: opt(raw.venue),
    doi: opt(raw.doi),
    url: opt(raw.url),
    source: opt(raw.source),
    run_id: opt(raw.run_id),
    citation_count: opt(raw.citation_count),
    zotero_item_key: opt(raw.zotero_item_key),
    abstract: opt(raw.abstract),
    _has_usable_abstract:
      typeof raw.abstract === "string"
        ? hasUsableAbstract(raw.abstract)
        : Boolean(raw.has_usable_abstract ?? raw.has_abstract),
    _has_any_abstract:
      typeof raw.abstract === "string"
        ? Boolean(raw.abstract && raw.abstract.trim())
        : Boolean(raw.has_any_abstract ?? raw.has_abstract),
    decision: raw.decision,
    decided_by: opt(raw.decided_by),
    reason: opt(raw.reason),
    agent_screen: agentScreen,
  };
}

/**
 * Pure builder matching literature-search/src/agentScreen.ts (`buildScreeningScores`).
 * Accepts raw `ScreeningDecision` objects, `{ data }` DB rows, or slim projected DB rows.
 */
export function buildScreeningScoresPayload(rawRows = [], opts = {}) {
  const nowIso = opts.now || new Date().toISOString();
  const admission = { ...DEFAULT_ADMISSION, ...(opts.admission || {}) };
  const minProximity =
    opts.minProximity !== undefined && opts.minProximity !== null && Number.isFinite(Number(opts.minProximity))
      ? Number(opts.minProximity)
      : null;
  const decisionFilter = typeof opts.decision === "string" && opts.decision ? opts.decision : null;
  const offset =
    opts.offset !== undefined && opts.offset !== null && Number.isInteger(Number(opts.offset)) && Number(opts.offset) >= 0
      ? Number(opts.offset)
      : 0;
  const limit =
    opts.limit !== undefined && opts.limit !== null && Number.isInteger(Number(opts.limit)) && Number(opts.limit) > 0
      ? Number(opts.limit)
      : null;

  const runs = {};
  const mapped = [];

  for (const raw of rawRows) {
    const s = normalizeScreeningRow(raw);
    if (!s || !s.agent_screen || typeof s.agent_screen !== "object") continue;
    if (decisionFilter && s.decision !== decisionFilter) continue;
    if (minProximity !== null && Number(s.agent_screen.proximity ?? -1) < minProximity) continue;

    const { provenance, model, prompt, scored_at, ...score } = s.agent_screen;
    if (score.run_id) {
      const run = (runs[score.run_id] ??= {
        provenance: provenance ?? "agent_draft",
        model: model ?? "",
        prompt: prompt ?? "",
        scored_at: scored_at ?? "",
        count: 0,
      });
      run.count++;
    }

    const usableAbs =
      typeof s._has_usable_abstract === "boolean" ? s._has_usable_abstract : hasUsableAbstract(s.abstract);
    const anyAbs =
      typeof s._has_any_abstract === "boolean" ? s._has_any_abstract : Boolean(s.abstract && s.abstract.trim());

    mapped.push({
      id: s.id,
      paper_id: opt(s.paper_id),
      title: s.title,
      authors: (s.authors ?? []).slice(0, 3),
      year: s.year ?? null,
      venue: opt(s.venue),
      doi: opt(s.doi),
      url: s.doi ? undefined : opt(s.url),
      source: opt(s.source),
      run_id: opt(s.run_id),
      citation_count: opt(s.citation_count),
      has_abstract: anyAbs,
      decision: s.decision,
      decided_by: opt(s.decided_by),
      reason: opt(s.reason),
      admission: s.decision === "maybe" && usableAbs ? admit(s, admission) : undefined,
      agent_screen: score,
    });
  }

  mapped.sort(
    (x, y) =>
      (y.agent_screen.proximity ?? 0) - (x.agent_screen.proximity ?? 0) ||
      (y.agent_screen.include ?? 0) - (x.agent_screen.include ?? 0) ||
      (y.agent_screen.lineage_role ?? 0) - (x.agent_screen.lineage_role ?? 0) ||
      String(x.id).localeCompare(String(y.id))
  );

  const sliced = offset > 0 || limit !== null ? mapped.slice(offset, limit !== null ? offset + limit : undefined) : mapped;

  return {
    generated_at: nowIso,
    note: NOTE,
    count: mapped.length,
    runs,
    rows: sliced,
  };
}

async function queryScoredScreeningRows(queryFn) {
  const rows = [];
  let lastRowid = 0;
  while (true) {
    const batch = await queryFn(
      `SELECT rowid AS _rowid, id, paper_id, run_id, decision, reason, decided_by, title, doi,
              has_abstract AS has_usable_abstract,
              json_extract(data, '$.authors') AS authors,
              json_extract(data, '$.year') AS year,
              json_extract(data, '$.venue') AS venue,
              json_extract(data, '$.url') AS url,
              json_extract(data, '$.source') AS source,
              json_extract(data, '$.citation_count') AS citation_count,
              json_extract(data, '$.zotero_item_key') AS zotero_item_key,
              json_extract(data, '$.agent_screen') AS agent_screen,
              CASE WHEN json_extract(data, '$.abstract') IS NOT NULL AND trim(json_extract(data, '$.abstract')) != '' THEN 1 ELSE 0 END AS has_any_abstract
         FROM screening_log
        WHERE json_extract(data, '$.agent_screen') IS NOT NULL AND rowid > ?
        ORDER BY rowid ASC
        LIMIT ?`,
      [lastRowid, PAGE_SIZE]
    );
    if (!batch.length) break;
    for (const r of batch) rows.push(r);
    if (batch.length < PAGE_SIZE) break;
    lastRowid = Number(batch[batch.length - 1]._rowid);
  }
  return rows;
}

export function createScreeningScoresHandler({ dbConfigured: isConfigured, query: queryFn }) {
  return async function handler(req, res) {
    if (req.method !== "GET") {
      res.setHeader("Allow", "GET");
      return res.status(405).json({ ok: false, error: "Method not allowed" });
    }
    if (!isConfigured()) {
      return res.status(200).json({
        ok: true,
        configured: false,
        generated_at: new Date().toISOString(),
        note: NOTE,
        count: 0,
        runs: {},
        rows: [],
      });
    }
    res.setHeader("Cache-Control", "private, max-age=30");

    try {
      const minProxRaw = typeof req.query?.min_proximity === "string" ? req.query.min_proximity.trim() : "";
      const minProximity = minProxRaw !== "" && Number.isFinite(Number(minProxRaw)) ? Number(minProxRaw) : null;
      const decision = typeof req.query?.decision === "string" ? req.query.decision.trim() || null : null;
      const offsetRaw = typeof req.query?.offset === "string" ? Number(req.query.offset) : 0;
      const limitRaw = typeof req.query?.limit === "string" ? Number(req.query.limit) : null;
      const offset = Number.isInteger(offsetRaw) && offsetRaw >= 0 ? offsetRaw : 0;
      const limit = limitRaw !== null && Number.isInteger(limitRaw) && limitRaw > 0 ? limitRaw : null;

      const [rows, admRows] = await Promise.all([
        queryScoredScreeningRows(queryFn),
        queryFn("SELECT data FROM documents WHERE key = 'screening_admission'"),
      ]);
      const admission = admRows[0] ? parseJsonSafe(admRows[0].data, null) : null;

      const payload = buildScreeningScoresPayload(rows, {
        admission,
        minProximity,
        decision,
        offset,
        limit,
      });

      const etag = computeEtag(JSON.stringify({ ...payload, generated_at: undefined }));
      res.setHeader("ETag", etag);
      if (matchesIfNoneMatch(req.headers?.["if-none-match"], etag)) {
        const s = res.status(304);
        if (typeof s?.end === "function") return s.end();
        if (typeof res.end === "function") return res.end();
        return s.json(undefined);
      }
      return res.status(200).json(payload);
    } catch (err) {
      return res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  };
}

export default createScreeningScoresHandler({ dbConfigured, query });
