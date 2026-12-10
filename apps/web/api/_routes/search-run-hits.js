// Vercel Serverless Function: /api/search-run-hits (via api/router.js)
//
// On-demand per-run search hit retrieval from Turso (replacing eager 39 MB search_run_hits.json):
//   GET ?run_id=<id> -> { ok: true, run_id, hits: SearchRunHit[] }
//   GET              -> { ok: true, runs: { [run_id]: count } }
//   GET ?all=1       -> { [run_id]: SearchRunHit[] } (for parity verification)

import { ID_PATTERN, dbConfigured, query } from "../_db.js";
import { computeEtag, matchesIfNoneMatch, parseJsonSafe } from "../_http.js";
import { extendsAbstract, storedAbstract } from "@lit-workbench/core/dist/abstractPolicy.js";
import { normalizeAuthors } from "@lit-workbench/core/dist/normalize.js";

const PAGE_SIZE = 1000;

async function queryKeyset(queryFn, table, columnsSql) {
  const rows = [];
  let lastRowid = 0;
  while (true) {
    const batch = await queryFn(
      `SELECT rowid AS _rowid, ${columnsSql} FROM ${table} WHERE rowid > ? ORDER BY rowid ASC LIMIT ?`,
      [lastRowid, PAGE_SIZE]
    );
    if (!batch.length) break;
    for (const r of batch) rows.push(r);
    if (batch.length < PAGE_SIZE) break;
    lastRowid = Number(batch[batch.length - 1]._rowid);
  }
  return rows;
}

export function enrichHit(rawHit, paper) {
  const h = typeof rawHit?.data === "string" ? parseJsonSafe(rawHit.data, rawHit) : rawHit;
  const authors = normalizeAuthors(h.authors);
  if (!paper) return { ...h, authors };
  return {
    ...h,
    authors,
    abstract: h.abstract && !extendsAbstract(h.abstract, paper.abstract) ? h.abstract : storedAbstract(paper.abstract),
    notes: h.notes || paper.notes?.slice(0, 900),
    work_type: h.work_type || paper.work_type,
    doi: h.doi || paper.doi,
    openalex_id: h.openalex_id || paper.openalex_id,
    s2_id: h.s2_id || paper.s2_id,
    arxiv_id: h.arxiv_id || paper.arxiv_id,
    oa_pdf_url: h.oa_pdf_url || paper.oa_pdf_url,
    citation_count: h.citation_count ?? paper.citation_count,
  };
}

export function synthesizeRunHits(run, papers) {
  const linked = papers.filter((p) => (p.discovery_events ?? []).some((e) => e.run_id === run.id));
  return linked.map((p, idx) => {
    const ev = (p.discovery_events ?? []).find((e) => e.run_id === run.id);
    return {
      rank: idx + 1,
      status: "in_corpus",
      match_via: ev?.parent_paper_id ? `Citation from ${ev.parent_paper_id}` : ev?.method ?? "corpus",
      paper_id: p.id,
      source: ev?.source ?? run.source,
      title: p.title,
      authors: (p.authors ?? []).slice(0, 8),
      year: p.year,
      venue: p.venue,
      doi: p.doi,
      openalex_id: p.openalex_id,
      s2_id: p.s2_id,
      arxiv_id: p.arxiv_id,
      eric_id: p.eric_id,
      oa_pdf_url: p.oa_pdf_url,
      url: p.url,
      citation_count: p.citation_count,
      abstract: storedAbstract(p.abstract),
      notes: p.notes?.slice(0, 900),
      work_type: p.work_type,
      rationale: ev?.note ?? run.notes,
    };
  });
}

export function formatSearchRunHitsResponse(runId, hitsRows, papersById, run = null, allPapers = []) {
  if (hitsRows.length > 0) {
    const parsed = hitsRows
      .map((r) => {
        const obj = typeof r.data === "string" ? parseJsonSafe(r.data) : r;
        if (!obj) return null;
        if (r.rank !== undefined && obj.rank === undefined) obj.rank = r.rank;
        return obj;
      })
      .filter(Boolean)
      .sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0));
    return parsed.map((h) => enrichHit(h, h.paper_id ? papersById.get(h.paper_id) : undefined));
  }
  if (run) {
    return synthesizeRunHits(run, allPapers);
  }
  return [];
}

export function buildAllSearchRunHitsPayload({ runs = [], hitsRows = [], papers = [] }) {
  const parsedPapers = papers
    .map((r) => (typeof r.data === "string" ? parseJsonSafe(r.data) : r))
    .filter(Boolean);
  const byId = new Map(parsedPapers.map((p) => [p.id, p]));
  const parsedRuns = runs
    .map((r) => (typeof r.data === "string" ? parseJsonSafe(r.data) : r))
    .filter(Boolean);

  const hitsByRun = new Map();
  for (const r of hitsRows) {
    const obj = typeof r.data === "string" ? parseJsonSafe(r.data) : r;
    const runId = r.run_id || obj?.run_id;
    if (!runId || !obj) continue;
    if (r.rank !== undefined && obj.rank === undefined) obj.rank = r.rank;
    let list = hitsByRun.get(runId);
    if (!list) hitsByRun.set(runId, (list = []));
    list.push(obj);
  }

  const out = {};
  for (const run of parsedRuns) {
    const rawList = hitsByRun.get(run.id) ?? [];
    if (rawList.length > 0) {
      rawList.sort((a, b) => (a.rank ?? 0) - (b.rank ?? 0));
      out[run.id] = rawList.map((h) => enrichHit(h, h.paper_id ? byId.get(h.paper_id) : undefined));
    } else {
      out[run.id] = synthesizeRunHits(run, parsedPapers);
    }
  }
  return out;
}

async function fetchPapersByIds(queryFn, ids) {
  const map = new Map();
  const unique = [...new Set(ids.filter(Boolean))];
  const CHUNK = 200;
  for (let i = 0; i < unique.length; i += CHUNK) {
    const slice = unique.slice(i, i + CHUNK);
    const rows = await queryFn(
      `SELECT id, data FROM papers WHERE id IN (${slice.map(() => "?").join(", ")})`,
      slice
    );
    for (const r of rows) {
      const p = parseJsonSafe(r.data);
      if (p) map.set(r.id || p.id, p);
    }
  }
  return map;
}

function sendWithEtag(req, res, payload) {
  const etag = computeEtag(JSON.stringify(payload));
  res.setHeader("ETag", etag);
  if (matchesIfNoneMatch(req.headers?.["if-none-match"], etag)) {
    const s = res.status(304);
    if (typeof s?.end === "function") return s.end();
    if (typeof res.end === "function") return res.end();
    return s.json(undefined);
  }
  return res.status(200).json(payload);
}

export function createSearchRunHitsHandler({ dbConfigured: isConfigured, query: queryFn }) {
  return async function handler(req, res) {
    if (req.method !== "GET") {
      res.setHeader("Allow", "GET");
      return res.status(405).json({ ok: false, error: "Method not allowed" });
    }

    const runId = typeof req.query?.run_id === "string" ? req.query.run_id.trim() : "";
    const wantAll = req.query?.all === "1" || req.query?.all === "true";

    if (runId && !ID_PATTERN.test(runId)) {
      return res.status(400).json({ ok: false, error: "Bad run_id." });
    }

    if (!isConfigured()) {
      if (runId) return res.status(200).json({ ok: true, configured: false, run_id: runId, hits: [] });
      if (wantAll) return res.status(200).json({});
      return res.status(200).json({ ok: true, configured: false, runs: {} });
    }

    res.setHeader("Cache-Control", "private, max-age=30");

    try {
      if (runId) {
        const hitRows = await queryFn(
          "SELECT rank, data FROM search_run_hits WHERE run_id = ? ORDER BY rank ASC",
          [runId]
        );
        if (hitRows.length > 0) {
          const parsedHits = hitRows
            .map((r) => {
              const obj = parseJsonSafe(r.data);
              if (obj && r.rank !== undefined && obj.rank === undefined) obj.rank = r.rank;
              return obj;
            })
            .filter(Boolean);
          const paperIds = parsedHits.map((h) => h.paper_id).filter(Boolean);
          const papersById = await fetchPapersByIds(queryFn, paperIds);
          const hits = parsedHits.map((h) => enrichHit(h, h.paper_id ? papersById.get(h.paper_id) : undefined));
          return sendWithEtag(req, res, { ok: true, run_id: runId, hits });
        }

        const runRows = await queryFn("SELECT id, data FROM search_runs WHERE id = ?", [runId]);
        const run = runRows[0] ? parseJsonSafe(runRows[0].data) : null;
        if (!run) {
          return sendWithEtag(req, res, { ok: true, run_id: runId, hits: [] });
        }
        const paperRows = await queryFn("SELECT id, data FROM papers");
        const allPapers = paperRows.map((r) => parseJsonSafe(r.data)).filter(Boolean);
        const hits = synthesizeRunHits(run, allPapers);
        return sendWithEtag(req, res, { ok: true, run_id: runId, hits });
      }

      if (wantAll) {
        const [runs, hitsRows, papers] = await Promise.all([
          queryFn("SELECT id, data FROM search_runs"),
          queryKeyset(queryFn, "search_run_hits", "run_id, rank, data"),
          queryKeyset(queryFn, "papers", "id, data"),
        ]);
        const payload = buildAllSearchRunHitsPayload({ runs, hitsRows, papers });
        return sendWithEtag(req, res, payload);
      }

      const [countRows, runRows, paperRows] = await Promise.all([
        queryFn("SELECT run_id, COUNT(*) AS count FROM search_run_hits GROUP BY run_id ORDER BY run_id"),
        queryFn("SELECT id FROM search_runs ORDER BY id"),
        queryFn("SELECT json_extract(data, '$.discovery_events') AS evs FROM papers"),
      ]);

      const runs = {};
      for (const r of countRows) runs[String(r.run_id)] = Number(r.count ?? 0);

      const evCounts = {};
      for (const p of paperRows) {
        const evs = parseJsonSafe(p.evs, []);
        if (!Array.isArray(evs)) continue;
        const seen = new Set();
        for (const e of evs) {
          if (e?.run_id && !seen.has(e.run_id)) {
            seen.add(e.run_id);
            evCounts[e.run_id] = (evCounts[e.run_id] || 0) + 1;
          }
        }
      }
      for (const r of runRows) {
        const id = String(r.id);
        if (!(id in runs)) runs[id] = evCounts[id] ?? 0;
      }

      return sendWithEtag(req, res, { ok: true, runs });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  };
}

export default createSearchRunHitsHandler({ dbConfigured, query });
