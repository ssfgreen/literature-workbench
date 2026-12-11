// Vercel Serverless Function: /api/extractions
//
// Agent extractions, relevance notes and examiner questions (table sealed_artifacts). Write first, then
// compare: an artifact stays sealed until the owner has deep-read the paper in Zotero, when `lit db push`
// sets `unsealed_at`. By default this route returns an artifact's body ONLY when `unsealed_at` is set; for a
// sealed one it says that one exists and nothing else (no body, no counts, no model, no dates).
//
// Sealed means "collapsed by default", not locked: the owner can ask to see a sealed artifact before reading
// with `reveal=1` (the paper page's "Show extraction" button). Only then is a sealed body selected. Revealing
// does not unseal: `unsealed_at` still comes only from Zotero.
//
//   GET ?paper_id=<id>[&kind=extraction|relevance|examiner_questions][&reveal=1]
//     -> { artifacts: [ { kind, sealed: true }
//                     | { kind, sealed: false, unsealed_at, provenance: "agent_draft", schema_version, model,
//                         quotes_passed, quotes_failed, created_at, body }
//                     | { kind, sealed: true, revealed: true, provenance, schema_version, model, quotes_passed,
//                         quotes_failed, created_at, body } ] }   (the last only with reveal=1)
//
//   GET ?facets=1[&reveal=1]   (the Evidence Table)
//     -> { rows: [ { paper_id, sealed, provenance: "agent_draft", quotes_passed, quotes_failed, facets } ],
//          sealed_count }
//     Every paper's extraction, reduced in SQL to its `facets` object, so claims, quotes, effects and
//     the rest of the narrative never leave the database in this mode, even with reveal=1. Without
//     reveal=1 only unsealed extractions are listed and the sealed ones are only counted.

import { ID_PATTERN, dbConfigured, query } from "../_db.js";

const KINDS = new Set(["extraction", "relevance", "examiner_questions"]);

/**
 * Shape one row for the viewer. A sealed row carries nothing from the artifact unless `reveal` is set, the
 * owner's explicit request to see it before a deep read.
 */
export function presentArtifact(row, { reveal = false } = {}) {
  const sealed = row.unsealed_at === null || row.unsealed_at === undefined || row.unsealed_at === "";
  if (sealed && !reveal) {
    return { kind: row.kind, sealed: true };
  }
  let body = row.body;
  try {
    body = JSON.parse(String(row.body));
  } catch {
    // keep the text
  }
  if (sealed) {
    return {
      kind: row.kind,
      sealed: true,
      revealed: true,
      provenance: "agent_draft",
      schema_version: row.schema_version ?? null,
      model: row.model ?? null,
      quotes_passed: row.quotes_passed ?? 0,
      quotes_failed: row.quotes_failed ?? 0,
      created_at: row.created_at,
      body,
    };
  }
  return {
    kind: row.kind,
    sealed: false,
    provenance: "agent_draft",
    unsealed_at: row.unsealed_at,
    schema_version: row.schema_version ?? null,
    model: row.model ?? null,
    quotes_passed: row.quotes_passed ?? 0,
    quotes_failed: row.quotes_failed ?? 0,
    created_at: row.created_at,
    body,
  };
}

function parseFacets(raw) {
  if (raw === null || raw === undefined) return null;
  try {
    const v = JSON.parse(String(raw));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** The Evidence Table's rows: each extraction's `facets` only, and sealed ones only when revealed. */
export async function evidenceRows(queryFn, { reveal = false } = {}) {
  const rows = await queryFn(
    `SELECT paper_id, unsealed_at, quotes_passed, quotes_failed,
            CASE WHEN ${reveal ? "" : "COALESCE(unsealed_at, '') <> '' AND "}json_valid(body)
                 THEN json_extract(body, '$.facets') END AS facets
     FROM sealed_artifacts WHERE kind = 'extraction' ORDER BY paper_id`
  );
  const out = [];
  let sealedCount = 0;
  for (const row of rows) {
    const sealed = row.unsealed_at === null || row.unsealed_at === undefined || row.unsealed_at === "";
    if (sealed) sealedCount++;
    if (sealed && !reveal) continue;
    out.push({
      paper_id: row.paper_id,
      sealed,
      provenance: "agent_draft",
      quotes_passed: Number(row.quotes_passed ?? 0),
      quotes_failed: Number(row.quotes_failed ?? 0),
      facets: parseFacets(row.facets),
    });
  }
  return { rows: out, sealed_count: sealedCount };
}

export function createExtractionsHandler({ dbConfigured: isConfigured, query: queryFn } = { dbConfigured, query }) {
  return async function handler(req, res) {
    return handle(req, res, isConfigured, queryFn);
  };
}

export default createExtractionsHandler();

async function handle(req, res, dbConfigured, query) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ ok: false, error: "GET only." });
  }
  if (!dbConfigured()) return res.status(200).json({ ok: true, configured: false });
  res.setHeader("Cache-Control", "no-store");
  if (req.query.facets === "1") {
    try {
      const exists = await query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sealed_artifacts'");
      if (!exists.length) return res.status(200).json({ ok: true, configured: true, migrated: false, rows: [], sealed_count: 0 });
      const result = await evidenceRows(query, { reveal: req.query.reveal === "1" });
      return res.status(200).json({ ok: true, configured: true, migrated: true, ...result });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
  const paperId = typeof req.query.paper_id === "string" ? req.query.paper_id : "";
  const kind = typeof req.query.kind === "string" ? req.query.kind : "";
  const reveal = req.query.reveal === "1";
  if (!ID_PATTERN.test(paperId)) return res.status(400).json({ ok: false, error: "Pass a paper_id." });
  if (kind && !KINDS.has(kind)) return res.status(400).json({ ok: false, error: "Unknown kind." });
  try {
    const exists = await query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sealed_artifacts'");
    if (!exists.length) return res.status(200).json({ ok: true, configured: true, migrated: false, artifacts: [] });
    // Without reveal=1 the body is selected only for rows that are unsealed, so a sealed body never leaves
    // the database unless the owner asked to see it.
    const rows = await query(
      `SELECT kind, unsealed_at, schema_version, model, quotes_passed, quotes_failed, created_at,
              ${reveal ? "body" : "CASE WHEN unsealed_at IS NOT NULL THEN body END AS body"}
       FROM sealed_artifacts WHERE paper_id = ?${kind ? " AND kind = ?" : ""} ORDER BY kind`,
      kind ? [paperId, kind] : [paperId]
    );
    return res.status(200).json({ ok: true, configured: true, migrated: true, paper_id: paperId, artifacts: rows.map((r) => presentArtifact(r, { reveal })) });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}
