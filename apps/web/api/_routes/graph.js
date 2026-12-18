// Vercel Serverless Function: /api/graph (via api/router.js)
//
// Builds the full GraphPayload JSON directly from Turso, with the same @lit-workbench/core
// functions as packages/cli/src/export.ts and prisma.ts, so ?source=live matches static public/graph.json.
// One known gap: this passes no lit.config.yaml to core, so a corpus with custom pre_screen terms or
// disciplines is scored here with the built-in rules, while `lit export` uses its config.
//
//   GET -> GraphPayload JSON with ETag (SHA-256) + Cache-Control: private, max-age=30
//          Supports If-None-Match -> 304 Not Modified.

import { dbConfigured, query } from "../_db.js";
import { computeEtag, makeProxyUrl, matchesIfNoneMatch, parseJsonSafe } from "../_http.js";
import { hasUsableAbstract, isMissingAbstract } from "@lit-workbench/core/dist/abstractPolicy.js";
import { DEFAULT_ADMISSION, admit, summariseAdmission } from "@lit-workbench/core/dist/admission.js";
import { disciplineFromVenue, resolveDiscipline, splitEducation } from "@lit-workbench/core/dist/discipline.js";
import { paperReadDepthFor } from "@lit-workbench/core/dist/highlights.js";
import { evaluateLensInference, inferLenses } from "@lit-workbench/core/dist/lensInfer.js";
import { importDateOf, runDatesOf } from "@lit-workbench/core/dist/importDate.js";
import { normalizeAuthors } from "@lit-workbench/core/dist/normalize.js";
import { PIPELINE_STAGES, classifyPaperVerification, paperStage, summarizeLedgerRows } from "@lit-workbench/core/dist/pipeline.js";
import { preScreenCandidate } from "@lit-workbench/core/dist/preScreen.js";
import { RELEVANCE_WEIGHTS, scorePapers, scoreRelevance, tierFromScore } from "@lit-workbench/core/dist/relevance.js";
import { DEFAULT_LENSES } from "../_lenses.js";
import { paperSource, worksReadable } from "../_works.js";

const PAGE_SIZE = 1500;
const OPTIONAL_TABLES = ["candidate_links", "paper_keywords", "paper_reading_state", "screening_decisions"];

async function queryKeyset(queryFn, table, columnsSql, whereClause = "") {
  const rows = [];
  let lastRowid = 0;
  const wherePrefix = whereClause ? `(${whereClause}) AND ` : "";
  while (true) {
    const batch = await queryFn(
      `SELECT rowid AS _rowid, ${columnsSql} FROM ${table} WHERE ${wherePrefix}rowid > ? ORDER BY rowid ASC LIMIT ?`,
      [lastRowid, PAGE_SIZE]
    );
    if (!batch.length) break;
    for (const r of batch) rows.push(r);
    if (batch.length < PAGE_SIZE) break;
    lastRowid = Number(batch[batch.length - 1]._rowid);
  }
  return rows;
}

function parseDocuments(rawDocs) {
  const docs = {
    lineages: [],
    overrides: null,
    ledger: [],
    lenses: null,
    screening_admission: null,
    cards: new Map(),
  };
  if (!rawDocs) return docs;

  if (!Array.isArray(rawDocs) && typeof rawDocs === "object") {
    if (Array.isArray(rawDocs.lineages)) docs.lineages = rawDocs.lineages;
    if (rawDocs.overrides && typeof rawDocs.overrides === "object") docs.overrides = rawDocs.overrides;
    if (Array.isArray(rawDocs.ledger)) docs.ledger = rawDocs.ledger;
    if (Array.isArray(rawDocs.lenses)) docs.lenses = rawDocs.lenses;
    if (rawDocs.screening_admission && typeof rawDocs.screening_admission === "object") {
      docs.screening_admission = rawDocs.screening_admission;
    }
    if (rawDocs.cards instanceof Map) {
      docs.cards = rawDocs.cards;
    } else if (rawDocs.cards && typeof rawDocs.cards === "object") {
      for (const [k, v] of Object.entries(rawDocs.cards)) {
        if (v) docs.cards.set(k, v);
      }
    }
    return docs;
  }

  for (const row of rawDocs) {
    const key = row?.key;
    if (typeof key !== "string") continue;
    const val = parseJsonSafe(row.data);
    if (val === null) continue;
    if (key === "lineages" && Array.isArray(val)) docs.lineages = val;
    else if (key === "overrides" && typeof val === "object") docs.overrides = val;
    else if (key === "ledger" && Array.isArray(val)) docs.ledger = val;
    else if (key === "lenses" && Array.isArray(val)) docs.lenses = val;
    else if (key === "screening_admission" && typeof val === "object") docs.screening_admission = val;
    else if (key.startsWith("card:") && val && typeof val === "object") {
      const paperId = val.paper_id || key.slice("card:".length);
      docs.cards.set(paperId, val);
    }
  }
  return docs;
}

function parseRecordList(rows, mapRow) {
  if (!Array.isArray(rows)) return [];
  const out = [];
  for (const r of rows) {
    if (!r) continue;
    if (typeof r.data === "string") {
      const parsed = parseJsonSafe(r.data);
      if (parsed && typeof parsed === "object") out.push(mapRow ? mapRow(parsed, r) : parsed);
    } else if (r.data && typeof r.data === "object") {
      out.push(mapRow ? mapRow(r.data, r) : r.data);
    } else if (typeof r === "object") {
      out.push(mapRow ? mapRow(r, r) : r);
    }
  }
  return out;
}

function parseCandidateLinks(raw) {
  const out = {};
  if (!raw) return out;
  if (!Array.isArray(raw) && typeof raw === "object") {
    return raw.candidates && typeof raw.candidates === "object" ? raw.candidates : raw;
  }
  for (const r of raw) {
    if (!r) continue;
    const obj = typeof r.data === "string" ? parseJsonSafe(r.data) : r.data && typeof r.data === "object" ? r.data : r;
    const id = obj?.id || r.id;
    if (id && obj) out[id] = obj;
  }
  return out;
}

function parsePaperKeywords(raw) {
  const out = {};
  if (!raw) return out;
  if (!Array.isArray(raw) && typeof raw === "object") return raw;
  for (const r of raw) {
    if (!r || typeof r.paper_id !== "string") continue;
    const kw = typeof r.data === "string" ? parseJsonSafe(r.data, []) : Array.isArray(r.data) ? r.data : Array.isArray(r.keywords) ? r.keywords : [];
    if (Array.isArray(kw)) out[r.paper_id] = kw;
  }
  return out;
}

function parseReadingStates(raw) {
  const map = new Map();
  if (!raw) return map;
  if (raw instanceof Map) return raw;
  if (!Array.isArray(raw) && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw)) if (v) map.set(k, v);
    return map;
  }
  for (const r of raw) {
    if (!r) continue;
    const obj = typeof r.data === "string" ? parseJsonSafe(r.data) : r.data && typeof r.data === "object" ? r.data : r;
    const paperId = obj?.paper_id || r.paper_id;
    if (paperId && obj) map.set(paperId, obj);
  }
  return map;
}

/**
 * Pure builder matching literature-search/src/export.ts (`exportUiGraph`) + `prisma.ts` (`computePrismaSummary`).
 * Accepts either raw Turso rows (`{ data: string, ... }`) or plain domain objects for direct unit testing.
 */
export function buildGraphPayload(rows = {}, opts = {}) {
  const nowIso = opts.now || new Date().toISOString();
  const currentYear = opts.currentYear ?? new Date(nowIso).getFullYear();

  const docs = parseDocuments(rows.documents);
  const cards = rows.cards instanceof Map ? rows.cards : docs.cards;
  const lineages = Array.isArray(rows.lineages) ? rows.lineages : docs.lineages;
  const lenses = Array.isArray(opts.lenses)
    ? opts.lenses
    : Array.isArray(rows.lenses)
      ? rows.lenses
      : Array.isArray(docs.lenses)
        ? docs.lenses
        : DEFAULT_LENSES;
  const admissionConfig = {
    ...DEFAULT_ADMISSION,
    ...(docs.screening_admission || {}),
    ...(opts.admissionConfig || {}),
  };

  const readingStates = parseReadingStates(rows.paperReadingState ?? rows.paper_reading_state);
  // Rows read from `works` carry the paper's immutable work_id alongside its JSON.
  const papers = parseRecordList(rows.papers, (parsed, r) =>
    r && r.work_id ? { ...parsed, work_id: String(r.work_id) } : parsed
  ).map((rawPaper) => {
    const p = { ...rawPaper };
    p.authors = Array.isArray(p.authors) ? p.authors : [];
    p.tags = Array.isArray(p.tags) ? p.tags : [];
    p.lenses = Array.isArray(p.lenses) ? p.lenses : [];
    const rs = readingStates.get(p.id);
    if (rs && rs.read_depth) {
      p.read_depth = paperReadDepthFor(p, rs.read_depth, rs.machine_read_depth ?? null, cards.has(p.id));
      if (typeof rs.annotation_count === "number") {
        if (rs.annotation_count > 0) p.has_human_highlights = true;
        else if (p.has_human_highlights === true) delete p.has_human_highlights;
      }
    }
    p.discipline = resolveDiscipline(p, p.discipline || "Other");
    return p;
  });

  const edges = parseRecordList(rows.edges, (obj, raw) => ({
    ...obj,
    source_id: obj.source_id || raw.source_id,
    target_id: obj.target_id || raw.target_id,
    edge_type: obj.edge_type || raw.edge_type,
    origin: obj.origin || raw.origin,
  }));

  const searchRuns = parseRecordList(rows.searchRuns ?? rows.search_runs);
  const paperIds = new Set(papers.map((p) => p.id));
  const validEdges = edges.filter((e) => paperIds.has(e.source_id) && paperIds.has(e.target_id));

  // Search run hits: support lightweight { run_id, status, paper_id } rows, { [run_id]: hits[] } map,
  // or pre-aggregated searchRunHitCounts + searchRunHitPapers for fast tier=core loading.
  const rawHits = rows.searchRunHits ?? rows.search_run_hits;
  const rawHitCounts = rows.searchRunHitCounts ?? rows.search_run_hit_counts;
  const rawHitPapers = rows.searchRunHitPapers ?? rows.search_run_hit_papers;
  const hitsByRun = {};
  const hitCountsByRun = {};
  if (rawHits && !Array.isArray(rawHits) && typeof rawHits === "object") {
    for (const [runId, list] of Object.entries(rawHits)) {
      if (!Array.isArray(list)) continue;
      hitsByRun[runId] = list;
      hitCountsByRun[runId] = {
        in_corpus: list.filter((x) => x.status === "in_corpus").length,
        candidate: list.filter((x) => x.status === "candidate").length,
        rejected: list.filter((x) => x.status === "rejected").length,
        needs_abstract: list.filter((x) => x.status === "needs_abstract").length,
      };
    }
  } else if (Array.isArray(rawHits)) {
    for (const h of rawHits) {
      const obj = typeof h.data === "string" ? parseJsonSafe(h.data, h) : h;
      const runId = h.run_id || obj.run_id;
      const status = h.status || obj.status;
      const paperId = h.paper_id ?? obj.paper_id;
      if (!runId) continue;
      if (!hitsByRun[runId]) hitsByRun[runId] = [];
      if (paperId) hitsByRun[runId].push({ paper_id: paperId, status });
      const hc = (hitCountsByRun[runId] ??= { in_corpus: 0, candidate: 0, rejected: 0, needs_abstract: 0 });
      if (status === "in_corpus") hc.in_corpus++;
      else if (status === "candidate") hc.candidate++;
      else if (status === "rejected") hc.rejected++;
      else if (status === "needs_abstract") hc.needs_abstract++;
    }
  }
  if (Array.isArray(rawHitCounts)) {
    for (const r of rawHitCounts) {
      const runId = r.run_id;
      const status = r.status;
      const n = Number(r.n ?? r.count ?? 0);
      if (!runId || !Number.isFinite(n)) continue;
      const hc = (hitCountsByRun[runId] ??= { in_corpus: 0, candidate: 0, rejected: 0, needs_abstract: 0 });
      if (status === "in_corpus") hc.in_corpus += n;
      else if (status === "candidate") hc.candidate += n;
      else if (status === "rejected") hc.rejected += n;
      else if (status === "needs_abstract") hc.needs_abstract += n;
    }
  }
  if (Array.isArray(rawHitPapers)) {
    for (const r of rawHitPapers) {
      const runId = r.run_id;
      const paperId = r.paper_id;
      if (!runId || !paperId) continue;
      (hitsByRun[runId] ??= []).push({ paper_id: paperId, status: r.status || "in_corpus" });
    }
  }

  const knownRuns = new Set(searchRuns.map((r) => r.id));
  const paperRelevance = scorePapers(papers, validEdges, hitsByRun, knownRuns, { currentYear });

  const tier = opts.tier === "core" ? "core" : "all";
  const isCoreOnly = tier === "core";

  // Screening records (full objects for open/missing_abstract + optional aggregated counts)
  const screening = isCoreOnly ? [] : parseRecordList(rows.screeningLog ?? rows.screening_log);
  const screeningStats = parseScreeningAggregatesAndRows(rows, screening);
  const {
    excludedCount,
    includedTa,
    aggTotal,
    exclByReason,
    pendingHuman,
    missingAbstractCount,
    pendingList,
    openWithAbstractAgg,
    missingExtraAgg,
  } = screeningStats;

  const candidateLinks = isCoreOnly ? {} : parseCandidateLinks(rows.candidateLinks ?? rows.candidate_links);
  const paperKeywords = parsePaperKeywords(rows.paperKeywords ?? rows.paper_keywords);

  let openCandidatesCount = 0;
  let missingAbstractTotalCount = 0;
  let drawnCandidatesCount = 0;
  let admissionRule;
  let candidateNodes = [];
  let candidateEdges = [];
  let missingAbstracts = [];

  if (isCoreOnly) {
    openCandidatesCount = openWithAbstractAgg;
    drawnCandidatesCount = openWithAbstractAgg;
    missingAbstractTotalCount = missingAbstractCount + missingExtraAgg;
    admissionRule = summariseAdmission([], admissionConfig, {
      excluded: excludedCount,
      needs_abstract: missingAbstractTotalCount,
    });
  } else {
    const built = buildCandidateArtifacts({
      screening,
      excludedCount,
      candidateLinks,
      lenses,
      admissionConfig,
      paperIds,
      knownRuns,
      runDates: runDatesOf(searchRuns),
      currentYear,
    });
    openCandidatesCount = built.openCandidates.length;
    drawnCandidatesCount = built.drawnCandidates.length;
    missingAbstractTotalCount = built.missingAbstract.length;
    admissionRule = built.admissionRule;
    candidateNodes = built.candidateNodes;
    candidateEdges = built.candidateEdges;
    missingAbstracts = built.missingAbstracts;
  }

  const stageMap = new Map(papers.map((p) => [p.id, paperStage(p, cards.has(p.id))]));
  const reached = (n) => papers.filter((p) => stageMap.get(p.id) >= n).length;
  const pipeline = PIPELINE_STAGES.map((st) => {
    if (st.stage === 1) {
      return {
        ...st,
        count: papers.length + openCandidatesCount + missingAbstractTotalCount + excludedCount,
        in_graph: 0,
        dropped: excludedCount,
        dropped_label: "excluded at title/abstract, with an abstract in hand",
        also_dropped: [
          {
            key: "missing_abstract",
            count: missingAbstractTotalCount,
            label: "have no abstract, so no relevance decision was made: on your fetch list",
          },
        ],
      };
    }
    if (st.stage === 2) {
      return {
        ...st,
        count: papers.length + openCandidatesCount,
        in_graph: reached(3) + drawnCandidatesCount,
        dropped: openCandidatesCount,
        dropped_label: "awaiting your screening decision",
      };
    }
    const next = st.stage < 7 ? reached(st.stage + 1) : 0;
    const count = reached(st.stage);
    const droppedLabels = {
      3: "full text not yet obtained",
      4: "held but not converted",
      5: "not yet read",
      6: "no paper card yet",
      7: "",
    };
    return { ...st, count, in_graph: count, dropped: st.stage < 7 ? count - next : 0, dropped_label: droppedLabels[st.stage] };
  });

  const paperNodes = papers.map((p) => {
    const scored = paperRelevance.get(p.id);
    return {
      ...p,
      authors: normalizeAuthors(p.authors),
      // Joint first authors (lit authors leads), spelled like authors so the viewer can match them.
      ...(Array.isArray(p.lead_authors) ? { lead_authors: normalizeAuthors(p.lead_authors) } : {}),
      local_in_degree: scored ? scored.cited_by_included : p.local_in_degree ?? 0,
      reading_tier: p.reading_tier === "excluded" ? "excluded" : scored ? tierFromScore(scored.relevance.score) : p.reading_tier,
      relevance: scored?.relevance ?? null,
      proxy_url: p.doi ? makeProxyUrl(`https://doi.org/${p.doi}`) || undefined : undefined,
      card: cards.get(p.id) ?? null,
      stage: stageMap.get(p.id),
      keywords: paperKeywords[p.id] ?? [],
    };
  });

  const lensIdSet = new Set(lenses.map((l) => l.id));
  const runLens = new Map(searchRuns.flatMap((r) => (r.lens_id && lensIdSet.has(r.lens_id) ? [[r.id, r.lens_id]] : [])));
  const byRun = new Map();
  for (const p of papers) {
    if (p.lenses.length > 0) continue;
    const found = new Map();
    for (const e of p.discovery_events ?? []) {
      const lensId = e.run_id ? runLens.get(e.run_id) : undefined;
      if (lensId) found.set(lensId, [...(found.get(lensId) ?? []), e.run_id]);
    }
    if (found.size > 0) {
      byRun.set(
        p.id,
        [...found].map(([lens_id, runs]) => ({
          lens_id,
          source: "search_run",
          rationale: `Retrieved by a search under this lens (${[...new Set(runs)].join(", ")}).`,
        }))
      );
    }
  }

  const lensInputs = [...paperNodes, ...candidateNodes].map((n) => ({
    id: n.id,
    title: n.title,
    abstract: n.abstract,
    keywords: n.keywords,
    discipline: n.discipline,
    lens_ids: n.lenses.length > 0 ? n.lenses.map((l) => l.lens_id) : (byRun.get(n.id) ?? []).map((l) => l.lens_id),
  }));
  const inferred = inferLenses(lenses, lensInputs);
  const withLens = (n) => {
    if (n.lenses.length > 0) return n;
    const got = byRun.get(n.id) ?? (inferred.has(n.id) ? [inferred.get(n.id)] : undefined);
    return got ? { ...n, lenses: got } : n;
  };
  const lensInference = {
    by_search_run: byRun.size,
    inferred: inferred.size,
    by_keywords: [...inferred.values()].filter((v) => v.method === "keywords").length,
    by_discipline: [...inferred.values()].filter((v) => v.method === "discipline").length,
    still_untagged: lensInputs.filter((n) => n.lens_ids.length === 0).length - inferred.size,
    holdout: evaluateLensInference(lenses, lensInputs),
  };

  // PRISMA summary
  const dbRuns = searchRuns.filter((r) => r.channel === "database_search" || r.channel === "counter_hypothesis");
  const citeRuns = searchRuns.filter((r) => r.channel === "citation_snowball");
  const handRuns = searchRuns.filter((r) => r.channel === "hand_import");

  let dbVerified = 0;
  let citeVerified = 0;
  let unverifiedCurated = 0;
  for (const p of papers) {
    const cls = classifyPaperVerification(p);
    if (cls === "database_verified") dbVerified++;
    else if (cls === "citation_verified") citeVerified++;
    else unverifiedCurated++;
  }
  const verifiedPct = papers.length > 0 ? Math.round(((dbVerified + citeVerified) / papers.length) * 100) : 0;

  const nonBooks = papers.filter((p) => p.work_type !== "book" && p.reading_tier !== "excluded");
  const retrieved = nonBooks.filter((p) => Boolean(p.markdown_path));
  const notRetrieved = nonBooks.filter((p) => !p.markdown_path);
  const inZoteroCloud = notRetrieved.filter((p) => p.zotero_status === "in_zotero_pdf").length;
  const oaAvailable = notRetrieved.filter(
    (p) => p.zotero_status !== "in_zotero_pdf" && Boolean(p.oa_pdf_url || p.arxiv_id)
  ).length;
  const paywalledOther = notRetrieved.length - inZoteroCloud - oaAvailable;

  const samRead = papers.filter((p) => p.read_depth === "human_read_deep" || p.read_depth === "human_skimmed").length;
  const fullTextUnread = papers.filter((p) => p.read_depth === "fulltext_unread").length;

  const coverage_matrix = lenses.map((lens) => {
    const lp = papers.filter((p) => p.lenses.some((l) => l.lens_id === lens.id));
    const lRuns = searchRuns.filter((r) => r.lens_id === lens.id);
    const dbCount = lRuns.filter((r) => r.channel === "database_search").length;
    const citeCount = lRuns.filter((r) => r.channel === "citation_snowball").length;
    const counterCount = lRuns.filter((r) => r.channel === "counter_hypothesis").length;
    const dbs = [...new Set(lRuns.filter((r) => r.channel !== "hand_import").map((r) => r.source))];
    const last = lRuns.map((r) => r.date).sort().pop();

    let vDb = 0;
    let vCite = 0;
    let vUnv = 0;
    for (const p of lp) {
      const cls = classifyPaperVerification(p);
      if (cls === "database_verified") vDb++;
      else if (cls === "citation_verified") vCite++;
      else vUnv++;
    }
    const recallPct = lp.length > 0 ? Math.round(((vDb + vCite) / lp.length) * 100) : 0;

    const gaps = [];
    if (dbCount === 0) gaps.push("No formal database search logged yet");
    if (citeCount === 0 && vCite === 0) gaps.push("No logged forward/backward citation snowball run");
    if (counterCount === 0) gaps.push("No counter-hypothesis / steelman search run");
    if (lens.id === "aied-teaching-relational" && !dbs.some((d) => /eric/i.test(d))) {
      gaps.push("ERIC Education database not yet queried");
    }
    if (vUnv > 0 && recallPct < 60) {
      gaps.push(`${vUnv} works still unverified (${recallPct}% PRISMA recall) — refine queries or add OpenAlex`);
    }
    return {
      lens_id: lens.id,
      lens_name: lens.name,
      discipline: lens.discipline,
      total_papers: lp.length,
      full_text_papers: lp.filter((p) => Boolean(p.markdown_path)).length,
      verified_db: vDb,
      verified_citation: vCite,
      unverified_curated: vUnv,
      recall_pct: recallPct,
      database_runs: dbCount,
      citation_runs: citeCount,
      counter_hypothesis_runs: counterCount,
      databases_used: dbs,
      last_searched: last,
      gaps,
    };
  });

  const enrichedRuns = [...searchRuns]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((r) => {
      const hc = hitCountsByRun[r.id];
      if (hc) return { ...r, hit_counts: hc };
      const linkedCount = papers.filter((p) => (p.discovery_events ?? []).some((e) => e.run_id === r.id)).length;
      return {
        ...r,
        hit_counts: {
          in_corpus: linkedCount,
          candidate: 0,
          rejected: 0,
          needs_abstract: 0,
        },
      };
    });

  const prisma = {
    generated_at: nowIso,
    provenance_audit: {
      total_papers: papers.length,
      database_verified: dbVerified,
      citation_verified: citeVerified,
      unverified_curated_only: unverifiedCurated,
      verified_pct: verifiedPct,
    },
    flow: {
      databases: {
        runs: dbRuns.length,
        records_identified: dbRuns.reduce((s, r) => s + (r.records_returned ?? 0), 0),
        duplicates_removed: dbRuns.reduce((s, r) => s + (r.duplicates_removed ?? 0), 0),
        new_records_added: dbRuns.reduce((s, r) => s + (r.new_records_added ?? 0), 0),
      },
      other_methods: {
        runs: citeRuns.length + handRuns.length,
        citation_snowball_records: citeRuns.reduce((s, r) => s + (r.records_returned ?? 0), 0),
        hand_and_curated_records: handRuns.reduce((s, r) => s + (r.records_returned ?? 0), 0),
        duplicates_removed: [...citeRuns, ...handRuns].reduce((s, r) => s + (r.duplicates_removed ?? 0), 0),
      },
      screening: {
        records_screened_logged: screening.length + aggTotal,
        records_excluded: excludedCount,
        records_included_ta: includedTa,
        records_pending_human: pendingHuman,
        records_missing_abstract: missingAbstractCount,
        exclusions_by_reason: exclByReason,
      },
      retrieval: {
        reports_sought: nonBooks.length,
        reports_retrieved_fulltext: retrieved.length,
        reports_not_retrieved_total: notRetrieved.length,
        not_retrieved_in_zotero_cloud: inZoteroCloud,
        not_retrieved_oa_available: oaAvailable,
        not_retrieved_paywalled_or_unlinked: paywalledOther,
      },
      synthesis: {
        full_text_ingested: papers.filter((p) => Boolean(p.markdown_path)).length,
        sam_read_verified: samRead,
        agent_extracted_cards: cards.size,
        full_text_unread: fullTextUnread,
      },
    },
    coverage_matrix,
    pending_candidates: pendingList.slice(0, 60),
    runs: enrichedRuns,
  };

  const budget = summarizeLedgerRows(docs.ledger);

  const result = {
    generated_at: nowIso,
    stats: {
      total_papers: papers.length,
      total_edges: validEdges.length,
      total_cards: cards.size,
      total_lineages: lineages.length,
      budget,
    },
    prisma,
    pipeline,
    relevance_weights: RELEVANCE_WEIGHTS,
    missing_abstracts: missingAbstracts,
    fetch_priority_weights: RELEVANCE_WEIGHTS,
    lenses,
    lineages,
    lens_inference: lensInference,
    admission_rule: {
      id: admissionRule.id,
      label: admissionRule.label,
      description: admissionRule.description,
      counts: admissionRule.counts,
      admitted_by: admissionRule.admitted_by,
    },
    nodes: [...paperNodes.map(withLens), ...candidateNodes.map(withLens)],
    edges: [...validEdges, ...candidateEdges],
  };

  if (isCoreOnly) {
    result.partial = "core";
    result.pending_candidates_count = pendingHuman;
  }

  return result;
}

function parseScreeningAggregatesAndRows(rows, screening) {
  const screeningCounts = Array.isArray(rows.screeningCounts ?? rows.screening_counts)
    ? rows.screeningCounts ?? rows.screening_counts
    : [];

  let excludedCount = 0;
  let includedTa = 0;
  let aggTotal = 0;
  let pendingHuman = 0;
  let missingAbstractCount = 0;
  let openWithAbstractAgg = 0;
  let missingExtraAgg = 0;
  const exclByReason = {};

  for (const agg of screeningCounts) {
    const n = Number(agg.n ?? agg.count ?? 0);
    if (!Number.isFinite(n) || n <= 0) continue;
    aggTotal += n;
    if (agg.decision === "exclude") {
      excludedCount += n;
      const reason = agg.reason || "other";
      exclByReason[reason] = (exclByReason[reason] || 0) + n;
    } else if (agg.decision === "include") {
      includedTa += n;
    } else if (agg.decision === "needs_abstract") {
      missingAbstractCount += n;
    } else if (agg.decision === "maybe") {
      pendingHuman += n;
      if (Number(agg.has_abstract) === 1) openWithAbstractAgg += n;
      else missingExtraAgg += n;
    }
  }

  const pendingList = [];
  for (const s of screening) {
    if (s.decision === "exclude") {
      excludedCount++;
      const reason = s.reason || "other";
      exclByReason[reason] = (exclByReason[reason] || 0) + 1;
    } else if (s.decision === "include") {
      includedTa++;
    } else if (s.decision === "needs_abstract") {
      missingAbstractCount++;
    } else if (s.decision === "maybe") {
      pendingHuman++;
      pendingList.push({
        id: s.id,
        title: s.title,
        authors: s.authors ?? [],
        year: s.year ?? null,
        venue: s.venue,
        doi: s.doi,
        arxiv_id: s.arxiv_id,
        url: s.url,
        abstract: s.abstract,
        source: s.source ?? "API",
        query: s.query ?? "",
        lens_id: s.lens_id,
        run_id: s.run_id,
        hit_count: s.hit_count ?? 1,
        citation_count: s.citation_count,
        date: s.date,
      });
    }
  }

  pendingList.sort(
    (a, b) =>
      b.hit_count - a.hit_count ||
      (b.citation_count ?? 0) - (a.citation_count ?? 0) ||
      (b.year ?? 0) - (a.year ?? 0)
  );

  return {
    excludedCount,
    includedTa,
    aggTotal,
    exclByReason,
    pendingHuman,
    missingAbstractCount,
    pendingList,
    openWithAbstractAgg,
    missingExtraAgg,
  };
}

function buildCandidateArtifacts({
  screening,
  excludedCount,
  candidateLinks,
  lenses,
  admissionConfig,
  paperIds,
  knownRuns,
  runDates = new Map(),
  currentYear,
}) {
  const lensDiscipline = new Map(lenses.map((l) => [l.id, l.discipline]));
  const isOpenCandidate = (s) => s.decision === "maybe";
  const openCandidates = screening.filter((s) => isOpenCandidate(s) && hasUsableAbstract(s.abstract));
  const missingAbstract = screening.filter(
    (s) => isMissingAbstract(s) || (isOpenCandidate(s) && !hasUsableAbstract(s.abstract))
  );
  const drawnCandidates = openCandidates;
  const drawnIds = new Set(drawnCandidates.map((s) => s.id));

  const admissionRule = summariseAdmission(drawnCandidates, admissionConfig, {
    excluded: excludedCount,
    needs_abstract: missingAbstract.length,
  });

  const candidateNodes = drawnCandidates.map((s) => {
    const l = candidateLinks[s.id];
    const rel = l?.relevance ?? null;
    return {
      id: s.id,
      work_type: "paper",
      title: s.title,
      authors: normalizeAuthors(s.authors),
      year: s.year ?? null,
      venue: s.venue,
      doi: s.doi,
      arxiv_id: s.arxiv_id,
      eric_id: s.eric_id,
      discipline: splitEducation(
        disciplineFromVenue(s) ?? ((s.lens_id && lensDiscipline.get(s.lens_id)) || "Other"),
        s
      ),
      version_status: "candidate",
      read_depth: "abstract_only",
      reading_tier: rel ? tierFromScore(rel.score) : "unscreened",
      lenses: s.lens_id ? [{ lens_id: s.lens_id }] : [],
      tags: [],
      abstract: s.abstract,
      abstract_source:
        s.abstract_source === "pdf" || s.abstract_source === "pdf_excerpt" || s.abstract_source === "zotero"
          ? s.abstract_source
          : undefined,
      url: s.url ?? (s.doi ? `https://doi.org/${s.doi}` : undefined),
      proxy_url: s.doi ? makeProxyUrl(`https://doi.org/${s.doi}`) || undefined : undefined,
      zotero_item_key: s.zotero_item_key || undefined,
      zotero_added_at: s.zotero_added_at || undefined,
      imported_at: importDateOf(s, runDates),
      citation_count: l?.citation_count ?? s.citation_count,
      local_in_degree: l?.cited_by_included?.length ?? 0,
      card: null,
      stage: 2,
      keywords: l?.keywords ?? [],
      relevance: rel,
      candidate: {
        relevance: rel,
        keywords: l?.keywords ?? [],
        topic: l?.topic,
        cites_included: l?.cites_included ?? [],
        cited_by_included: l?.cited_by_included ?? [],
        found_by: l?.found_by ?? [],
        matched_terms: l?.matched_terms ?? { context: [], mechanism: [] },
        pre_screen: s.rationale,
        agent_screen: s.agent_screen,
        admission: admit(s, admissionConfig),
      },
    };
  });

  const candidateEdges = [];
  for (const s of drawnCandidates) {
    const l = candidateLinks[s.id];
    if (!l) continue;
    for (const t of l.cites_included ?? []) {
      if (paperIds.has(t)) candidateEdges.push({ source_id: s.id, target_id: t, edge_type: "cites", origin: "openalex" });
    }
    for (const src of l.cited_by_included ?? []) {
      if (paperIds.has(src)) candidateEdges.push({ source_id: src, target_id: s.id, edge_type: "cites", origin: "openalex" });
    }
    for (const t of l.cites_candidates ?? []) {
      if (drawnIds.has(t)) candidateEdges.push({ source_id: s.id, target_id: t, edge_type: "cites", origin: "openalex" });
    }
  }

  const missingAbstracts = missingAbstract
    .map((s) => {
      const l = candidateLinks[s.id];
      const fallbackFound = s.run_id ? [{ run_id: s.run_id, search_id: s.run_id.split("-")[0] }] : [];
      const searches = (l?.found_by ?? fallbackFound).filter((f) => knownRuns.has(f.run_id));
      const citedBy = (l?.cited_by_included ?? []).filter((id) => paperIds.has(id)).length;
      const cites = (l?.cites_included ?? []).filter((id) => paperIds.has(id)).length;
      const citationCount = l?.citation_count ?? s.citation_count;
      const matchedTerms = l?.matched_terms ?? preScreenCandidate(s.title, undefined).matched_terms;
      const terms = matchedTerms.context.length + matchedTerms.mechanism.length;
      const relevance = scoreRelevance(
        {
          cited_by_included: citedBy,
          cites_included: cites,
          queries: searches.length,
          terms,
          citation_count: citationCount,
          year: s.year,
        },
        currentYear
      );
      const normAuthors = normalizeAuthors(s.authors);
      return {
        id: s.id,
        title: s.title,
        authors: normAuthors.length ? normAuthors.slice(0, 4) : undefined,
        year: s.year ?? null,
        venue: s.venue,
        doi: s.doi,
        arxiv_id: s.arxiv_id,
        url: s.doi ? undefined : s.url,
        lens_id: s.lens_id,
        searches: searches.length ? [...new Set(searches.map((f) => f.search_id))] : undefined,
        cited_by_included: citedBy || undefined,
        cites_included: cites || undefined,
        citation_count: citationCount || undefined,
        zotero_item_key: s.zotero_item_key,
        zotero_state: !s.zotero_item_key
          ? undefined
          : !s.zotero_pdf_key
            ? "no_pdf"
            : s.zotero_pdf_synced === false
              ? "pdf_not_uploaded"
              : "pdf",
        priority: relevance.score,
        relevance,
      };
    })
    .sort((a, b) => b.priority - a.priority || (b.citation_count ?? 0) - (a.citation_count ?? 0) || a.title.localeCompare(b.title));

  return {
    openCandidates,
    missingAbstract,
    drawnCandidates,
    admissionRule,
    candidateNodes,
    candidateEdges,
    missingAbstracts,
  };
}

/**
 * Pure builder for `?tier=candidates`: constructs candidate nodes, candidate edges,
 * missing_abstracts, admission_rule, and PRISMA/pipeline patches without scanning full `papers`
 * or `edges` tables.
 */
export function buildCandidateTierPayload(rows = {}, opts = {}) {
  const nowIso = opts.now || new Date().toISOString();
  const currentYear = opts.currentYear ?? new Date(nowIso).getFullYear();

  const docs = parseDocuments(rows.documents);
  const lenses = Array.isArray(opts.lenses)
    ? opts.lenses
    : Array.isArray(rows.lenses)
      ? rows.lenses
      : Array.isArray(docs.lenses)
        ? docs.lenses
        : DEFAULT_LENSES;
  const admissionConfig = {
    ...DEFAULT_ADMISSION,
    ...(docs.screening_admission || {}),
    ...(opts.admissionConfig || {}),
  };

  const paperRows = rows.paperIds ?? rows.paper_ids ?? parseRecordList(rows.papers);
  const paperIds = new Set(
    (Array.isArray(paperRows) ? paperRows : [])
      .map((p) => (typeof p === "string" ? p : p?.id))
      .filter(Boolean)
  );
  const searchRuns = parseRecordList(rows.searchRuns ?? rows.search_runs);
  const knownRuns = new Set(searchRuns.map((r) => r.id));

  const screening = parseRecordList(rows.screeningLog ?? rows.screening_log);
  const {
    excludedCount,
    includedTa,
    aggTotal,
    exclByReason,
    pendingHuman,
    missingAbstractCount,
    pendingList,
  } = parseScreeningAggregatesAndRows(rows, screening);

  const candidateLinks = parseCandidateLinks(rows.candidateLinks ?? rows.candidate_links);
  const built = buildCandidateArtifacts({
    screening,
    excludedCount,
    candidateLinks,
    lenses,
    admissionConfig,
    paperIds,
    knownRuns,
    runDates: runDatesOf(searchRuns),
    currentYear,
  });

  const lensInputs = built.candidateNodes.map((n) => ({
    id: n.id,
    title: n.title,
    abstract: n.abstract,
    keywords: n.keywords,
    discipline: n.discipline,
    lens_ids: n.lenses.map((l) => l.lens_id),
  }));
  const inferred = inferLenses(lenses, lensInputs);
  const candidateNodesWithLens = built.candidateNodes.map((n) => {
    if (n.lenses.length > 0) return n;
    const got = inferred.get(n.id);
    return got ? { ...n, lenses: [got] } : n;
  });

  return {
    ok: true,
    tier: "candidates",
    generated_at: nowIso,
    nodes: candidateNodesWithLens,
    edges: built.candidateEdges,
    missing_abstracts: built.missingAbstracts,
    stats_patch: {
      pending_candidates_count: pendingHuman,
      drawn_candidates_count: built.drawnCandidates.length,
      candidate_edges_count: built.candidateEdges.length,
      missing_abstracts_count: built.missingAbstracts.length,
    },
    prisma_summary: {
      screening: {
        records_screened_logged: screening.length + aggTotal,
        records_excluded: excludedCount,
        records_included_ta: includedTa,
        records_pending_human: pendingHuman,
        records_missing_abstract: missingAbstractCount,
        exclusions_by_reason: exclByReason,
      },
      pending_candidates: pendingList.slice(0, 60),
    },
    admission_rule: {
      id: built.admissionRule.id,
      label: built.admissionRule.label,
      description: built.admissionRule.description,
      counts: built.admissionRule.counts,
      admitted_by: built.admissionRule.admitted_by,
    },
    pipeline_patch: {
      open_candidates_count: built.openCandidates.length,
      drawn_candidates_count: built.drawnCandidates.length,
      missing_abstract_count: built.missingAbstract.length,
      excluded_count: excludedCount,
    },
  };
}

/**
 * Pure helper matching src/utils/graphMerge.ts (`mergeCandidateTier`).
 */
export function mergeCandidateTier(corePayload, candidatePayload) {
  const nodeMap = new Map();
  for (const n of corePayload.nodes ?? []) nodeMap.set(n.id, n);
  for (const n of candidatePayload.nodes ?? []) {
    if (!nodeMap.has(n.id)) nodeMap.set(n.id, n);
  }

  const edgeKeys = new Set();
  const mergedEdges = [];
  const pushEdge = (e) => {
    const key = `${e.source_id}|${e.target_id}|${e.edge_type}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    mergedEdges.push(e);
  };
  for (const e of corePayload.edges ?? []) pushEdge(e);
  for (const e of candidatePayload.edges ?? []) pushEdge(e);

  const missingAbstracts = Array.isArray(candidatePayload.missing_abstracts)
    ? candidatePayload.missing_abstracts
    : corePayload.missing_abstracts ?? [];

  let nextPrisma = corePayload.prisma;
  if (corePayload.prisma && candidatePayload.prisma_summary) {
    nextPrisma = {
      ...corePayload.prisma,
      flow: {
        ...corePayload.prisma.flow,
        screening: candidatePayload.prisma_summary.screening
          ? { ...candidatePayload.prisma_summary.screening }
          : corePayload.prisma.flow.screening,
      },
      pending_candidates:
        candidatePayload.prisma_summary.pending_candidates ?? corePayload.prisma.pending_candidates,
    };
  }

  let nextPipeline = corePayload.pipeline;
  if (corePayload.pipeline) {
    const patch = candidatePayload.pipeline_patch;
    const openCount = patch?.open_candidates_count ?? (candidatePayload.nodes?.length ?? 0);
    const drawnCount = patch?.drawn_candidates_count ?? (candidatePayload.nodes?.length ?? 0);
    const missingCount = patch?.missing_abstract_count ?? missingAbstracts.length;
    const excludedCount =
      patch?.excluded_count ??
      candidatePayload.prisma_summary?.screening?.records_excluded ??
      corePayload.prisma?.flow?.screening?.records_excluded ??
      0;
    const papersCount = corePayload.stats.total_papers;
    const stage3Count = corePayload.pipeline.find((st) => st.stage === 3)?.count ?? papersCount;

    nextPipeline = corePayload.pipeline.map((st) => {
      if (st.stage === 1) {
        return {
          ...st,
          count: papersCount + openCount + missingCount + excludedCount,
          dropped: excludedCount,
          also_dropped: [
            {
              key: "missing_abstract",
              count: missingCount,
              label: "have no abstract, so no relevance decision was made: on your fetch list",
            },
          ],
        };
      }
      if (st.stage === 2) {
        return {
          ...st,
          count: papersCount + openCount,
          in_graph: stage3Count + drawnCount,
          dropped: openCount,
        };
      }
      return st;
    });
  }

  const merged = {
    ...corePayload,
    nodes: [...nodeMap.values()],
    edges: mergedEdges,
    missing_abstracts: missingAbstracts,
    prisma: nextPrisma,
    pipeline: nextPipeline,
    admission_rule:
      candidatePayload.admission_rule !== undefined ? candidatePayload.admission_rule : corePayload.admission_rule,
  };
  delete merged.partial;
  delete merged.pending_candidates_count;
  return merged;
}

function readTierParam(req) {
  const qTier = req?.query?.tier;
  if (typeof qTier === "string" && qTier) return qTier;
  if (typeof req?.url === "string" && req.url.includes("?")) {
    try {
      const u = new URL(req.url, "http://localhost");
      return u.searchParams.get("tier") || "all";
    } catch {
      return "all";
    }
  }
  return "all";
}

export function createGraphHandler({ dbConfigured: isConfigured, query: queryFn }) {
  return async function handler(req, res) {
    if (req.method !== "GET") {
      res.setHeader("Allow", "GET");
      return res.status(405).json({ ok: false, error: "Method not allowed" });
    }
    if (!isConfigured()) {
      return res.status(503).json({
        ok: false,
        configured: false,
        error: "TURSO_DATABASE_URL is not set on this deployment.",
      });
    }
    res.setHeader("Cache-Control", "private, max-age=30");

    try {
      const tier = readTierParam(req);
      let payload;
      // Catalogue papers come from the live works once the database is migrated and in step.
      const fromWorks = tier === "candidates" ? false : await worksReadable(queryFn);
      const source = paperSource(fromWorks);
      res.setHeader("X-Papers-Source", source.table);

      if (tier === "core") {
        const coreOptional = ["paper_keywords", "paper_reading_state", "screening_decisions"];
        const tableRows = await queryFn(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${coreOptional.map(() => "?").join(", ")})`,
          coreOptional
        );
        const present = new Set(tableRows.map((r) => String(r.name)));

        const [
          papers,
          edges,
          searchRuns,
          searchRunHitCounts,
          searchRunHitPapers,
          screeningCounts,
          documents,
          paperKeywords,
          paperReadingState,
          screeningDecisions,
        ] = await Promise.all([
          queryKeyset(queryFn, source.table, source.columns, source.where),
          queryFn("SELECT source_id, target_id, edge_type, origin, data FROM edges"),
          queryFn("SELECT id, data FROM search_runs"),
          queryFn("SELECT run_id, status, COUNT(*) AS n FROM search_run_hits GROUP BY run_id, status"),
          queryFn("SELECT DISTINCT run_id, paper_id FROM search_run_hits WHERE paper_id IS NOT NULL"),
          queryFn(
            "SELECT decision, reason, has_abstract, COUNT(*) AS n FROM screening_log GROUP BY decision, reason, has_abstract"
          ),
          queryFn(
            "SELECT key, data FROM documents WHERE key IN ('lineages', 'overrides', 'ledger', 'lenses', 'screening_admission') OR key LIKE 'card:%'"
          ),
          present.has("paper_keywords") ? queryFn("SELECT paper_id, data FROM paper_keywords") : Promise.resolve([]),
          present.has("paper_reading_state")
            ? queryFn("SELECT paper_id, read_depth, derived_from, annotation_count, data FROM paper_reading_state")
            : Promise.resolve([]),
          present.has("screening_decisions")
            ? queryFn("SELECT id, decision, note, decided_at, applied_at FROM screening_decisions WHERE applied_at IS NULL")
            : Promise.resolve([]),
        ]);

        payload = buildGraphPayload(
          {
            papers,
            edges,
            searchRuns,
            searchRunHitCounts,
            searchRunHitPapers,
            screeningCounts,
            documents,
            paperKeywords,
            paperReadingState,
            screeningDecisions,
          },
          { tier: "core" }
        );
      } else if (tier === "candidates") {
        const tableRows = await queryFn(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'candidate_links'"
        );
        const hasCandidateLinks = tableRows.length > 0;

        const [
          paperIds,
          searchRuns,
          screeningCounts,
          screeningOpen,
          documents,
          candidateLinks,
        ] = await Promise.all([
          queryFn("SELECT id, doi FROM papers"),
          queryFn("SELECT id, data FROM search_runs"),
          queryFn(
            "SELECT decision, reason, COUNT(*) AS n FROM screening_log WHERE decision IN ('exclude', 'include') GROUP BY decision, reason"
          ),
          queryKeyset(queryFn, "screening_log", "id, data", "decision NOT IN ('exclude', 'include') OR decision IS NULL"),
          queryFn("SELECT key, data FROM documents WHERE key IN ('lenses', 'screening_admission')"),
          hasCandidateLinks ? queryKeyset(queryFn, "candidate_links", "id, data") : Promise.resolve([]),
        ]);

        payload = buildCandidateTierPayload({
          paperIds,
          searchRuns,
          screeningCounts,
          screeningLog: screeningOpen,
          documents,
          candidateLinks,
        });
      } else {
        const tableRows = await queryFn(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${OPTIONAL_TABLES.map(() => "?").join(", ")})`,
          OPTIONAL_TABLES
        );
        const present = new Set(tableRows.map((r) => String(r.name)));

        const [
          papers,
          edges,
          searchRuns,
          searchRunHits,
          screeningCounts,
          screeningOpen,
          documents,
          candidateLinks,
          paperKeywords,
          paperReadingState,
          screeningDecisions,
        ] = await Promise.all([
          queryKeyset(queryFn, source.table, source.columns, source.where),
          queryFn("SELECT source_id, target_id, edge_type, origin, data FROM edges"),
          queryFn("SELECT id, data FROM search_runs"),
          queryFn("SELECT run_id, status, paper_id FROM search_run_hits"),
          queryFn(
            "SELECT decision, reason, COUNT(*) AS n FROM screening_log WHERE decision IN ('exclude', 'include') GROUP BY decision, reason"
          ),
          queryKeyset(queryFn, "screening_log", "id, data", "decision NOT IN ('exclude', 'include') OR decision IS NULL"),
          queryFn(
            "SELECT key, data FROM documents WHERE key IN ('lineages', 'overrides', 'ledger', 'lenses', 'screening_admission') OR key LIKE 'card:%'"
          ),
          present.has("candidate_links") ? queryKeyset(queryFn, "candidate_links", "id, data") : Promise.resolve([]),
          present.has("paper_keywords") ? queryFn("SELECT paper_id, data FROM paper_keywords") : Promise.resolve([]),
          present.has("paper_reading_state")
            ? queryFn("SELECT paper_id, read_depth, derived_from, annotation_count, data FROM paper_reading_state")
            : Promise.resolve([]),
          present.has("screening_decisions")
            ? queryFn("SELECT id, decision, note, decided_at, applied_at FROM screening_decisions WHERE applied_at IS NULL")
            : Promise.resolve([]),
        ]);

        payload = buildGraphPayload({
          papers,
          edges,
          searchRuns,
          searchRunHits,
          screeningCounts,
          screeningLog: screeningOpen,
          documents,
          candidateLinks,
          paperKeywords,
          paperReadingState,
          screeningDecisions,
        });
      }

      const etag = computeEtag(
        JSON.stringify({
          ...payload,
          generated_at: undefined,
          prisma: payload.prisma ? { ...payload.prisma, generated_at: undefined } : undefined,
        })
      );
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

export default createGraphHandler({ dbConfigured, query });
