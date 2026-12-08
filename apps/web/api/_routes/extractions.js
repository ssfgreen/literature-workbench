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

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ ok: false, error: "GET only." });
  }
  if (!dbConfigured()) return res.status(200).json({ ok: true, configured: false });
  res.setHeader("Cache-Control", "no-store");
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
