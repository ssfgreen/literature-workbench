// Vercel Serverless Function: /api/focus-reading
//
// Focus reading (docs/specs/focus-reading.md): a paper's reader text and the key passages an agent
// picked in it, written only by `lit focus` (tables paper_fulltext, agent_highlight_sets,
// agent_highlights). Read-only. Agent highlights are reading aids labelled agent_draft: they are never
// mixed with the owner's highlights here or anywhere else.
//
//   GET                  -> { ok, configured, migrated, papers: [{ paper_id, chars, pages, kept, coverage, model, created_at }] }
//                           (kept and the rest are null when the paper has no set for its current text)
//   GET ?paper_id=<id>   -> { ok, paper_id, text: { format_version, sha256, chars, pages, body },
//                             highlights: { provenance, model, prompt_version, created_at, coverage, stale, items } | null }
//
// Never creates tables: a missing table is answered as an empty result with migrated: false.
// Both answers carry an ETag and answer 304 to a matching If-None-Match.

import { FOCUS_COLOURS } from "@lit-workbench/core/dist/focusReading.js";
import { ID_PATTERN, dbConfigured, query } from "../_db.js";
import { computeEtag, matchesIfNoneMatch } from "../_http.js";

const COLOURS = new Set(FOCUS_COLOURS);
const isMissingTable = (err) => /no such table/i.test(err instanceof Error ? err.message : String(err));

const numOrNull = (v) => (v === null || v === undefined ? null : Number(v));
const strOrNull = (v) => (v === null || v === undefined ? null : String(v));

function notModified(req, res, etag) {
  res.setHeader("ETag", etag);
  if (!matchesIfNoneMatch(req.headers?.["if-none-match"], etag)) return false;
  const s = res.status(304);
  if (typeof s?.end === "function") s.end();
  else if (typeof res.end === "function") res.end();
  else s.json(undefined);
  return true;
}

/** Items a viewer can draw: one of the four colours, and a range inside the text. */
export function cleanItems(rows, chars) {
  const out = [];
  for (const r of rows) {
    const start = Number(r.start);
    const end = Number(r.end);
    if (!COLOURS.has(String(r.colour))) continue;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > chars) continue;
    out.push({
      seq: Number(r.seq),
      start,
      end,
      colour: String(r.colour),
      quote: String(r.quote),
      why: strOrNull(r.why),
      page: numOrNull(r.page),
    });
  }
  return out;
}

/** The handler, with its database calls passed in so tests can run it against a local libSQL file. */
export function createFocusReadingHandler(deps = { dbConfigured, query }) {
  async function index(req, res) {
    let rows;
    try {
      rows = await deps.query(
        `SELECT t.paper_id, t.chars, t.pages, t.sha256, s.kept, s.coverage, s.model, s.created_at, s.text_sha256
           FROM paper_fulltext t LEFT JOIN agent_highlight_sets s ON s.paper_id = t.paper_id
          ORDER BY t.paper_id`
      );
    } catch (err) {
      if (isMissingTable(err)) return res.status(200).json({ ok: true, configured: true, migrated: false, papers: [] });
      throw err;
    }
    const papers = rows.map((r) => {
      // A set made for another version of the text shows nothing in the reader, so it is not listed.
      const hasSet = r.kept !== null && r.kept !== undefined && String(r.text_sha256) === String(r.sha256);
      return {
        paper_id: String(r.paper_id),
        chars: Number(r.chars),
        pages: numOrNull(r.pages),
        kept: hasSet ? Number(r.kept) : null,
        coverage: hasSet ? Number(r.coverage) : null,
        model: hasSet ? strOrNull(r.model) : null,
        created_at: hasSet ? strOrNull(r.created_at) : null,
      };
    });
    // Over what the answer holds, so a change of coverage or model alone is not answered 304.
    if (notModified(req, res, computeEtag(JSON.stringify(papers)))) return;
    return res.status(200).json({ ok: true, configured: true, migrated: true, papers });
  }

  async function paper(req, res, paperId) {
    let text;
    let set;
    let items;
    try {
      [text] = await deps.query("SELECT format_version, sha256, chars, pages, body FROM paper_fulltext WHERE paper_id = ?", [paperId]);
      if (!text) return res.status(404).json({ ok: false, error: `No full text for ${paperId}.` });
      [set] = await deps.query(
        "SELECT provenance, model, prompt_version, created_at, coverage, text_sha256, pushed_at FROM agent_highlight_sets WHERE paper_id = ?",
        [paperId]
      );
      items = set
        ? await deps.query('SELECT seq, start, "end", colour, quote, why, page FROM agent_highlights WHERE paper_id = ? ORDER BY start, seq', [paperId])
        : [];
    } catch (err) {
      if (isMissingTable(err)) return res.status(404).json({ ok: false, migrated: false, error: `No full text for ${paperId}.` });
      throw err;
    }
    const body = String(text.body);
    const sha = String(text.sha256);
    // The text hash and the set's created_at, plus what a push changes without them (a stale set brought
    // back in step keeps its created_at), so a re-pushed set is never answered 304.
    const etag = computeEtag(`${sha}:${set ? `${String(set.created_at)}:${String(set.text_sha256)}:${String(set.pushed_at)}` : ""}`);
    if (notModified(req, res, etag)) return;
    const stale = Boolean(set) && String(set.text_sha256) !== sha;
    return res.status(200).json({
      ok: true,
      paper_id: paperId,
      text: {
        format_version: Number(text.format_version),
        sha256: sha,
        chars: Number(text.chars),
        pages: numOrNull(text.pages),
        body,
      },
      highlights: set
        ? {
            provenance: "agent_draft",
            model: strOrNull(set.model),
            prompt_version: numOrNull(set.prompt_version),
            created_at: String(set.created_at),
            coverage: Number(set.coverage),
            stale,
            items: stale ? [] : cleanItems(items, body.length),
          }
        : null,
    });
  }

  return async function handler(req, res) {
    res.setHeader("Cache-Control", "private, no-cache");
    try {
      if (req.method !== "GET") {
        res.setHeader("Allow", "GET");
        return res.status(405).json({ ok: false, error: "Method not allowed" });
      }
      const raw = req.query?.paper_id;
      if (raw !== undefined && raw !== "") {
        if (typeof raw !== "string" || !ID_PATTERN.test(raw)) return res.status(400).json({ ok: false, error: "Invalid paper_id." });
        if (!deps.dbConfigured()) return res.status(404).json({ ok: false, configured: false, error: `No full text for ${raw}.` });
        return await paper(req, res, raw);
      }
      if (!deps.dbConfigured()) return res.status(200).json({ ok: true, configured: false, migrated: false, papers: [] });
      return await index(req, res);
    } catch (err) {
      return res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  };
}

export default createFocusReadingHandler();
