import { normalizeDoi } from "./config.ts";
import {
  openAlexBatchByDoi,
  openAlexBatchById,
  openAlexSearch,
  openCitationsBackward,
  openCitationsForward,
  resolveCanonicalWork,
  unpaywallLookup,
} from "./apis/clients.ts";
import { loadEdges, loadPapers, rebuildSqliteIndex, saveEdges, savePapers } from "./store.ts";
import { loadPaperRelevanceMap, tierFromScore } from "./relevance.ts";
import type { Edge, Paper } from "@lit-workbench/core/schema";
import { IdClaims } from "@lit-workbench/core/idClaims";
import { MAX_STORED_ABSTRACT_CHARS } from "@lit-workbench/core/abstractPolicy";

export interface EnrichOptions {
  limit?: number;
  withCitations?: boolean;
  onlyUnenriched?: boolean;
  filterTier?: string;
  concurrency?: number;
}

export async function runEnrich(opts: EnrichOptions = {}): Promise<{
  processed: number;
  doisResolved: number;
  oaLinksFound: number;
  newEdgesAdded: number;
}> {
  const papers = loadPapers();
  // A hit carrying an identifier another record holds is the other work: skip it (see idClaims.ts).
  const claims = new IdClaims(papers);
  const byId = new Map(papers.map((p) => [p.id, p]));
  const byDoi = new Map<string, Paper>();
  for (const p of papers) {
    if (p.doi) byDoi.set(p.doi.toLowerCase(), p);
  }
  const edges: Edge[] = loadEdges();
  const initialEdgeCount = edges.length;

  const relMap = loadPaperRelevanceMap(papers);
  const relScore = (p: Paper) => relMap.get(p.id)?.relevance.score ?? 0;

  let candidates = papers.filter((p) => p.work_type !== "book" && p.work_type !== "policy");
  if (opts.onlyUnenriched) {
    candidates = candidates.filter((p) => !p.enriched_at);
  }
  if (opts.filterTier) {
    candidates = candidates.filter((p) => tierFromScore(relScore(p)) === opts.filterTier);
  }
  candidates.sort((a, b) => {
    const score = (p: Paper) => (p.markdown_path ? 100 : 0) + relScore(p);
    return score(b) - score(a) || (b.local_in_degree ?? 0) - (a.local_in_degree ?? 0);
  });

  if (opts.limit && opts.limit > 0) {
    candidates = candidates.slice(0, opts.limit);
  }

  let processed = 0;
  let doisResolved = 0;
  let oaLinksFound = 0;
  const now = new Date().toISOString();
  const concurrency = Math.max(1, Math.min(8, opts.concurrency ?? 5));

  let cursor = 0;
  const worker = async () => {
    while (cursor < candidates.length) {
      const idx = cursor++;
      const p = candidates[idx];
      const resolved = await resolveCanonicalWork({
        title: p.title,
        authors: p.authors,
        year: p.year,
        doi: p.doi,
        arxiv_id: p.arxiv_id,
      });

      if (resolved && claims.allow(p, resolved, "enrich")) {
        const hadDoi = Boolean(p.doi && !p.doi.startsWith("10.48550/"));
        if (resolved.doi && (!p.doi || p.doi.startsWith("10.48550/"))) {
          p.doi = resolved.doi;
          byDoi.set(resolved.doi.toLowerCase(), p);
          if (!hadDoi && !resolved.doi.startsWith("10.48550/")) doisResolved++;
        }
        if (resolved.venue && (!p.venue || p.venue === "arXiv")) p.venue = resolved.venue;
        if (resolved.year && !p.year) p.year = resolved.year;
        if (resolved.authors.length && (!p.authors.length || p.authors.some((a) => /et al/i.test(a)))) {
          p.authors = resolved.authors;
        }
        if (resolved.abstract && (!p.abstract || resolved.abstract.length > p.abstract.length)) {
          p.abstract = resolved.abstract;
        }
        if (resolved.citation_count !== undefined) {
          p.citation_count = Math.max(p.citation_count ?? 0, resolved.citation_count);
        }
        p.openalex_id = p.openalex_id ?? resolved.openalex_id;
        p.s2_id = p.s2_id ?? resolved.s2_id;
        p.arxiv_id = p.arxiv_id ?? resolved.arxiv_id;
        p.url = p.url ?? resolved.url;
        p.oa_pdf_url = p.oa_pdf_url ?? resolved.oa_pdf_url;
        claims.record(p);

        if (p.markdown_path) {
          if (p.doi && !p.doi.startsWith("10.48550/") && p.arxiv_id) {
            p.version_status = "preprint_fulltext_published_meta";
          } else if (p.doi && !p.doi.startsWith("10.48550/")) {
            p.version_status = "published_fulltext";
          }
        } else if (p.doi && !p.doi.startsWith("10.48550/")) {
          p.version_status = "paywalled";
        }

        if (resolved.reference_dois) {
          for (const refDoi of resolved.reference_dois) {
            const target = byDoi.get(refDoi.toLowerCase());
            if (target && target.id !== p.id) {
              edges.push({
                source_id: p.id,
                target_id: target.id,
                edge_type: "cites",
                origin: "crossref",
              });
            }
          }
        }
      }

      if (p.doi && !p.doi.startsWith("10.48550/") && !p.oa_pdf_url) {
        const upw = await unpaywallLookup(p.doi);
        if (upw?.oa_pdf_url) {
          p.oa_pdf_url = upw.oa_pdf_url;
          oaLinksFound++;
        }
      }

      if (opts.withCitations && p.doi && !p.doi.startsWith("10.48550/")) {
        const [fwd, bwd] = await Promise.all([
          openCitationsForward(p.doi, 200),
          openCitationsBackward(p.doi, 200),
        ]);
        for (const citingDoi of fwd) {
          const citing = byDoi.get(normalizeDoi(citingDoi) ?? "");
          if (citing && citing.id !== p.id) {
            edges.push({
              source_id: citing.id,
              target_id: p.id,
              edge_type: "cites",
              origin: "opencitations",
            });
          }
        }
        for (const citedDoi of bwd) {
          const cited = byDoi.get(normalizeDoi(citedDoi) ?? "");
          if (cited && cited.id !== p.id) {
            edges.push({
              source_id: p.id,
              target_id: cited.id,
              edge_type: "cites",
              origin: "opencitations",
            });
          }
        }
      }

      p.enriched_at = now;
      p.updated_at = now;
      processed++;
      if (processed % 25 === 0 || processed === candidates.length) {
        process.stderr.write(`[enrich ${processed}/${candidates.length}] dois:+${doisResolved} oa:+${oaLinksFound} edges:${edges.length}\n`);
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, candidates.length) }, () => worker()));

  saveEdges(edges);
  const dedupedEdges = loadEdges();

  const inDeg = new Map<string, number>();
  for (const e of dedupedEdges) {
    if (e.edge_type === "cites") {
      inDeg.set(e.target_id, (inDeg.get(e.target_id) || 0) + 1);
    }
  }
  for (const p of byId.values()) {
    p.local_in_degree = inDeg.get(p.id) || 0;
  }

  savePapers([...byId.values()]);
  rebuildSqliteIndex();

  return {
    processed,
    doisResolved,
    oaLinksFound,
    newEdgesAdded: Math.max(0, dedupedEdges.length - initialEdgeCount),
  };
}

import fs from "node:fs";
import path from "node:path";
import { PATHS, loadEnv, normalizeArxivId, normalizeTitle } from "./config.ts";
import { arxivSearch, ericSearch, semanticScholarBatchByIds, semanticScholarSearch } from "./apis/clients.ts";
import { sleep } from "./apis/http.ts";

function titleSim(a: string, b: string): number {
  const ta = new Set(normalizeTitle(a).split(" ").filter((w) => w.length > 2));
  const tb = new Set(normalizeTitle(b).split(" ").filter((w) => w.length > 2));
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const w of ta) if (tb.has(w)) inter++;
  return inter / Math.max(ta.size, tb.size);
}

export async function runFetchAbstracts(): Promise<{
  before_with_abstract: number;
  after_with_abstract: number;
  total: number;
  added_from_markdown: number;
  added_from_s2_batch: number;
  added_from_arxiv: number;
  added_from_eric: number;
}> {
  const papers = loadPapers();
  // A hit carrying an identifier another record holds is the other work: skip it (see idClaims.ts).
  const claims = new IdClaims(papers);
  const hasAbs = (p: Paper) => Boolean(p.abstract && p.abstract.trim().length > 40);
  const before = papers.filter(hasAbs).length;

  let addedMd = 0;
  let addedS2 = 0;
  let addedArxiv = 0;
  let addedEric = 0;
  const now = new Date().toISOString();

  // Stage 1: Local _markdown/ fallback for ingested papers whose abstract regex missed
  for (const p of papers) {
    if (hasAbs(p) || !p.markdown_path) continue;
    const full = path.join(PATHS.repoRoot, p.markdown_path);
    if (!fs.existsSync(full)) continue;
    const head = fs.readFileSync(full, "utf8").slice(0, 14_000);
    const body = head.replace(/^---[\s\S]*?---\s*/, "").replace(/<!--[^>]*-->/g, "");
    const m =
      body.match(/(?:abstract|summary)\s*\n+([\s\S]{100,2000}?)(?=\n#+\s|\nkeywords|\n1[\.\s]+introduction)/i) ||
      body.match(/\n\n([A-Z][^\n]{120,1600})/);
    if (m) {
      const cleaned = m[1]
        .replace(/<\/?mark>/g, "")
        .replace(/<sup>.*?<\/sup>/g, "")
        .replace(/[*_#]+/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (cleaned.length > 80) {
        p.abstract = cleaned.slice(0, MAX_STORED_ABSTRACT_CHARS);
        p.updated_at = now;
        addedMd++;
      }
    }
  }

  // Stage 2: Semantic Scholar Batch API (strictly throttled at 1 req/s via semanticScholarBatchByIds)
  const s2Targets = papers.filter((p) => !hasAbs(p) && (p.doi || p.arxiv_id));
  if (s2Targets.length > 0) {
    const ids = s2Targets.map((p) =>
      p.doi && !p.doi.startsWith("10.48550/") ? `DOI:${p.doi}` : `ARXIV:${p.arxiv_id || p.doi!.replace(/^10\.48550\/arxiv\./i, "")}`
    );
    const batchHits = await semanticScholarBatchByIds(ids, false);
    for (let j = 0; j < s2Targets.length; j++) {
      const p = s2Targets[j];
      const hit = batchHits[j];
      if (!hit || !claims.allow(p, hit, "fetch-abstracts")) continue;
      if (hit.s2_id && !p.s2_id) p.s2_id = hit.s2_id;
      if (hit.arxiv_id && !p.arxiv_id) p.arxiv_id = hit.arxiv_id;
      claims.record(p);
      if (hit.oa_pdf_url && !p.oa_pdf_url) p.oa_pdf_url = hit.oa_pdf_url;
      if (hit.citation_count !== undefined) {
        p.citation_count = Math.max(p.citation_count ?? 0, hit.citation_count);
      }
      if (hit.abstract && hit.abstract.length > 40) {
        p.abstract = hit.abstract;
        p.updated_at = now;
        addedS2++;
      }
    }
  }

  // Stage 3: arXiv Batch ID lookup (for any paper with arxiv_id still missing abstract)
  const arxivIdTargets = papers.filter((p) => !hasAbs(p) && p.arxiv_id);
  for (let i = 0; i < arxivIdTargets.length; i += 25) {
    const chunk = arxivIdTargets.slice(i, i + 25);
    const idList = chunk.map((p) => p.arxiv_id!).join(",");
    const found = await arxivSearch(`id_list=${idList}`, chunk.length);
    // Use direct id_list URL if search_query missed
    const directRes = await fetch(`https://export.arxiv.org/api/query?id_list=${encodeURIComponent(idList)}`);
    if (directRes.ok) {
      const xml = await directRes.text();
      const entries = xml.split("<entry>").slice(1);
      const byAx = new Map<string, string>();
      for (const raw of entries) {
        const idM = raw.match(/<id>([^<]+)<\/id>/i);
        const sumM = raw.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i);
        const ax = normalizeArxivId(idM?.[1]);
        if (ax && sumM?.[1]) byAx.set(ax, sumM[1].replace(/\s+/g, " ").trim());
      }
      for (const p of chunk) {
        const abs = byAx.get(p.arxiv_id!);
        if (abs && abs.length > 40) {
          p.abstract = abs;
          p.updated_at = now;
          addedArxiv++;
        }
      }
    } else if (found.length) {
      for (const w of found) {
        const match = chunk.find((p) => p.arxiv_id === w.arxiv_id);
        if (match && w.abstract && w.abstract.length > 40) {
          match.abstract = w.abstract;
          match.updated_at = now;
          addedArxiv++;
        }
      }
    }
    await sleep(600);
  }

  // Stage 3b: arXiv title lookup for remaining NLP/HCI/Multi papers without abstracts (capped polite concurrency)
  const csMissing = papers.filter(
    (p) => !hasAbs(p) && p.work_type === "paper" && ["NLP", "HCI", "Multi"].includes(p.discipline) && (p.year ?? 2025) >= 2018
  );
  process.stderr.write(`[fetch-abstracts] Checking arXiv titles for ${csMissing.length} CS/NLP/HCI papers...\n`);
  for (const p of csMissing) {
    const cleanQ = p.title.replace(/[^a-zA-Z0-9 ]/g, " ").replace(/\s+/g, " ").trim().slice(0, 100);
    if (cleanQ.length < 12) continue;
    const hits = await arxivSearch(`ti:"${cleanQ.split(" ").slice(0, 7).join(" ")}"`, 3);
    for (const h of hits) {
      if (titleSim(p.title, h.title) >= 0.72 && h.abstract && h.abstract.length > 40) {
        if (!claims.allow(p, { arxiv_id: h.arxiv_id }, "fetch-abstracts")) break;
        p.abstract = h.abstract;
        if (h.arxiv_id && !p.arxiv_id) p.arxiv_id = h.arxiv_id;
        claims.record(p);
        if (h.oa_pdf_url && !p.oa_pdf_url) p.oa_pdf_url = h.oa_pdf_url;
        p.updated_at = now;
        addedArxiv++;
        break;
      }
    }
    await sleep(350);
  }

  // Stage 4: ERIC title lookup for remaining AIEd and Education papers without abstracts
  const edMissing = papers.filter((p) => !hasAbs(p) && p.work_type === "paper" && (p.discipline === "AIEd" || p.discipline === "Education"));
  process.stderr.write(`[fetch-abstracts] Checking ERIC for ${edMissing.length} AIEd and Education papers...\n`);
  for (const p of edMissing) {
    const cleanQ = p.title.replace(/[^a-zA-Z0-9 ]/g, " ").replace(/\s+/g, " ").trim().slice(0, 90);
    if (cleanQ.length < 12) continue;
    const hits = await ericSearch(cleanQ, 3);
    for (const h of hits) {
      if (titleSim(p.title, h.title) >= 0.72 && h.abstract && h.abstract.length > 40) {
        p.abstract = h.abstract;
        if (h.eric_id && !p.eric_id) p.eric_id = h.eric_id;
        if (h.oa_pdf_url && !p.oa_pdf_url) p.oa_pdf_url = h.oa_pdf_url;
        p.updated_at = now;
        addedEric++;
        break;
      }
    }
    await sleep(150);
  }

  savePapers(papers);
  rebuildSqliteIndex();
  const after = papers.filter(hasAbs).length;

  return {
    before_with_abstract: before,
    after_with_abstract: after,
    total: papers.length,
    added_from_markdown: addedMd,
    added_from_s2_batch: addedS2,
    added_from_arxiv: addedArxiv,
    added_from_eric: addedEric,
  };
}

/**
 * `edgesOnly` (used by `lit graph sync`): read OpenAlex only for identifiers and reference lists. It never
 * changes a DOI, venue, abstract or OA link, and its title lookup is stricter (journal articles and
 * chapters only, year within one, near-identical title), because a classic book's title also matches its
 * reviews and later articles of the same name.
 */
/**
 * With `state`, works on those papers and edges in memory and saves nothing: the caller writes what
 * changed (`lit graph sync --db` writes it to the database).
 */
export async function runOpenAlexEnrich(opts: { edgesOnly?: boolean; state?: { papers: Paper[]; edges: Edge[] } } = {}): Promise<{
  before_with_abstract: number;
  after_with_abstract: number;
  openalex_matched: number;
  abstracts_added: number;
  dois_added: number;
  oa_pdfs_added: number;
  citation_edges_before: number;
  citation_edges_after: number;
}> {

  const papers = opts.state?.papers ?? loadPapers();
  // A hit carrying an identifier another record holds is the other work: skip it (see idClaims.ts).
  const claims = new IdClaims(papers);
  const edges = opts.state?.edges ?? loadEdges();
  const hasAbs = (p: Paper) => Boolean(p.abstract && p.abstract.trim().length > 40);
  const beforeAbs = papers.filter(hasAbs).length;
  const edgesBefore = edges.length;
  const now = new Date().toISOString();

  let abstractsAdded = 0;
  let doisAdded = 0;
  let oaPdfsAdded = 0;

  const refsByPaperId = new Map<string, string[]>();
  const byDoi = new Map<string, Paper[]>();
  for (const p of papers) {
    if (p.doi) {
      const k = p.doi.toLowerCase();
      const arr = byDoi.get(k) ?? [];
      arr.push(p);
      byDoi.set(k, arr);
    }
  }

  const applyHit = (p: Paper, hit: Awaited<ReturnType<typeof openAlexBatchByDoi>>[number]) => {
    if (!claims.allow(p, hit, "openalex")) return;
    if (hit.openalex_id && !p.openalex_id) p.openalex_id = hit.openalex_id;
    if (opts.edgesOnly) {
      if (hit.citation_count !== undefined) p.citation_count = Math.max(p.citation_count ?? 0, hit.citation_count);
      if (hit.referenced_openalex_ids?.length) refsByPaperId.set(p.id, hit.referenced_openalex_ids);
      claims.record(p);
      return;
    }
    if (hit.doi && (!p.doi || (p.doi.startsWith("10.48550/") && !hit.doi.startsWith("10.48550/")))) {
      p.doi = hit.doi;
      doisAdded++;
    }
    if (hit.arxiv_id && !p.arxiv_id) p.arxiv_id = hit.arxiv_id;
    if (hit.venue && !p.venue) p.venue = hit.venue;
    if (hit.citation_count !== undefined) {
      p.citation_count = Math.max(p.citation_count ?? 0, hit.citation_count);
    }
    if (hit.oa_pdf_url && !p.oa_pdf_url) {
      p.oa_pdf_url = hit.oa_pdf_url;
      oaPdfsAdded++;
    }
    if (hit.abstract && hit.abstract.length > 40 && !hasAbs(p)) {
      p.abstract = hit.abstract;
      abstractsAdded++;
    }
    if (hit.referenced_openalex_ids?.length) {
      refsByPaperId.set(p.id, hit.referenced_openalex_ids);
    }
    claims.record(p);
    p.updated_at = now;
  };

  // Stage 1: Fast batch lookup for all corpus DOIs (45 per request)
  const allDois = [...byDoi.keys()];
  process.stderr.write(`[openalex] Batch fetching ${allDois.length} corpus DOIs...\n`);
  const batchHits = await openAlexBatchByDoi(allDois);
  for (const hit of batchHits) {
    if (!hit.doi) continue;
    const targets = byDoi.get(hit.doi.toLowerCase()) ?? [];
    for (const p of targets) applyHit(p, hit);
  }
  process.stderr.write(`[openalex] Stage 1 matched ${batchHits.length} DOIs (abstracts +${abstractsAdded}, oa +${oaPdfsAdded})\n`);

  // Stage 1b: works that already carry an OpenAlex ID but no DOI (theses, reports) were never looked
  // up, so their referenced_works were never read.
  const idOnly = papers.filter((p) => p.openalex_id && !p.doi && !refsByPaperId.has(p.id));
  if (idOnly.length) {
    const byOa = new Map(idOnly.map((p) => [p.openalex_id!, p]));
    for (const hit of await openAlexBatchById([...byOa.keys()])) {
      const p = hit.openalex_id ? byOa.get(hit.openalex_id) : undefined;
      if (p) applyHit(p, hit);
    }
    process.stderr.write(`[openalex] Stage 1b looked up ${idOnly.length} works by OpenAlex ID\n`);
  }

  // Stage 2: Title search (5x parallel) for papers still missing openalex_id
  const remaining = papers.filter(
    (p) => !p.openalex_id && p.title.length >= 10 && (!opts.edgesOnly || ((p.work_type === "paper" || p.work_type === "chapter") && Boolean(p.year)))
  );
  process.stderr.write(`[openalex] Stage 2 title lookup for ${remaining.length} remaining works...\n`);
  const stopWords = new Set(["the", "a", "an", "of", "in", "on", "to", "for", "and", "with", "from", "by", "as", "at"]);
  const sim = (a: string, b: string) => {
    const tok = (s: string) =>
      new Set(
        s
          .toLowerCase()
          .replace(/[^a-z0-9 ]/g, " ")
          .split(/\s+/)
          .filter((w) => w.length > 2 && !stopWords.has(w))
      );
    const sa = tok(a);
    const sb = tok(b);
    if (sa.size < 2 || sb.size < 2) return 0;
    let inter = 0;
    for (const w of sa) if (sb.has(w)) inter++;
    return inter / Math.max(sa.size, sb.size);
  };

  let cursor = 0;
  let stage2Done = 0;
  const worker = async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= remaining.length) return;
      const p = remaining[idx];
      const q = p.title.replace(/[^a-zA-Z0-9 ]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
      try {
        const hits = await openAlexSearch(q, 3);
        for (const h of hits) {
          if (p.year && h.year && Math.abs(p.year - h.year) > (opts.edgesOnly ? 1 : 3)) continue;
          if (opts.edgesOnly && !h.year) continue;
          if (sim(p.title, h.title) >= (opts.edgesOnly ? 0.9 : 0.78)) {
            applyHit(p, h);
            break;
          }
        }
      } catch {
        // ignore transient errors
      }
      stage2Done++;
      if (stage2Done % 40 === 0) {
        process.stderr.write(`[openalex stage2 ${stage2Done}/${remaining.length}] abs:+${abstractsAdded} oa:+${oaPdfsAdded}\n`);
      }
      await sleep(120);
    }
  };
  await Promise.all(Array.from({ length: 5 }, () => worker()));

  // Stage 3: Build internal citation edges from OpenAlex referenced_works
  const byOaId = new Map<string, Paper>();
  for (const p of papers) {
    if (p.openalex_id) byOaId.set(p.openalex_id, p);
  }
  const edgeKeys = new Set(edges.map((e) => `${e.source_id}->${e.target_id}:${e.edge_type}`));
  for (const [srcId, refOaIds] of refsByPaperId.entries()) {
    for (const refOaId of refOaIds) {
      const target = byOaId.get(refOaId);
      if (!target || target.id === srcId) continue;
      const key = `${srcId}->${target.id}:cites`;
      if (!edgeKeys.has(key)) {
        edgeKeys.add(key);
        edges.push({
          source_id: srcId,
          target_id: target.id,
          edge_type: "cites",
          origin: "openalex",
        });
      }
    }
  }

  // Recompute local_in_degree from the enriched edge set
  const inDeg = new Map<string, number>();
  for (const e of edges) {
    if (e.edge_type === "cites") {
      inDeg.set(e.target_id, (inDeg.get(e.target_id) ?? 0) + 1);
    }
  }
  for (const p of papers) {
    const computed = inDeg.get(p.id) ?? 0;
    if (computed > (p.local_in_degree ?? 0)) p.local_in_degree = computed;
  }

  if (!opts.state) {
    savePapers(papers);
    saveEdges(edges);
    rebuildSqliteIndex();
  }

  const afterAbs = papers.filter(hasAbs).length;
  return {
    before_with_abstract: beforeAbs,
    after_with_abstract: afterAbs,
    openalex_matched: papers.filter((p) => Boolean(p.openalex_id)).length,
    abstracts_added: abstractsAdded,
    dois_added: doisAdded,
    oa_pdfs_added: oaPdfsAdded,
    citation_edges_before: edgesBefore,
    citation_edges_after: edges.length,
  };
}

export async function runSemanticScholarEnrich(): Promise<{
  before_with_abstract: number;
  after_with_abstract: number;
  s2_matched: number;
  abstracts_added: number;
  dois_added: number;
  oa_pdfs_added: number;
  citation_edges_before: number;
  citation_edges_after: number;
}> {
  const { semanticScholarApiKey } = loadEnv();
  if (!semanticScholarApiKey) {
    throw new Error("SEMANTIC_SCHOLAR_API_KEY is required in .env.local or the environment (a proxy-injected key: set it to proxy-injected).");
  }

  const papers = loadPapers();
  // A hit carrying an identifier another record holds is the other work: skip it (see idClaims.ts).
  const claims = new IdClaims(papers);
  const edges = loadEdges();
  const hasAbs = (p: Paper) => Boolean(p.abstract && p.abstract.trim().length > 40);
  const beforeAbs = papers.filter(hasAbs).length;
  const edgesBefore = edges.length;
  const now = new Date().toISOString();

  let abstractsAdded = 0;
  let doisAdded = 0;
  let oaPdfsAdded = 0;

  const refsByPaperId = new Map<string, { s2Ids: string[]; dois: string[] }>();

  const applyHit = (p: Paper, hit: NonNullable<Awaited<ReturnType<typeof semanticScholarBatchByIds>>[number]>) => {
    if (!claims.allow(p, hit, "s2-enrich")) return;
    if (hit.s2_id && !p.s2_id) p.s2_id = hit.s2_id;
    if (hit.doi && (!p.doi || (p.doi.startsWith("10.48550/") && !hit.doi.startsWith("10.48550/")))) {
      p.doi = hit.doi;
      doisAdded++;
    }
    if (hit.arxiv_id && !p.arxiv_id) p.arxiv_id = hit.arxiv_id;
    if (hit.venue && !p.venue) p.venue = hit.venue;
    if (hit.citation_count !== undefined) {
      p.citation_count = Math.max(p.citation_count ?? 0, hit.citation_count);
    }
    if (hit.oa_pdf_url && !p.oa_pdf_url) {
      p.oa_pdf_url = hit.oa_pdf_url;
      oaPdfsAdded++;
    }
    if (hit.abstract && hit.abstract.length > 40 && !hasAbs(p)) {
      p.abstract = hit.abstract;
      abstractsAdded++;
    }
    if (hit.referenced_s2_ids?.length || hit.reference_dois?.length) {
      refsByPaperId.set(p.id, {
        s2Ids: hit.referenced_s2_ids ?? [],
        dois: hit.reference_dois ?? [],
      });
    }
    claims.record(p);
    p.updated_at = now;
  };

  // Stage 1: Batch lookup (50 per POST, throttled at 1 req / 1.25s) for all papers with DOI, arXiv ID, or s2_id
  const batchTargets: Paper[] = [];
  const batchIds: string[] = [];
  for (const p of papers) {
    if (p.s2_id) {
      batchTargets.push(p);
      batchIds.push(p.s2_id);
    } else if (p.doi && !p.doi.startsWith("10.48550/")) {
      batchTargets.push(p);
      batchIds.push(`DOI:${p.doi}`);
    } else if (p.arxiv_id || p.doi?.startsWith("10.48550/arxiv.")) {
      const ax = p.arxiv_id || p.doi!.replace(/^10\.48550\/arxiv\./i, "");
      batchTargets.push(p);
      batchIds.push(`ARXIV:${ax}`);
    }
  }

  process.stderr.write(`[s2-enrich] Stage 1 batch fetching ${batchIds.length} corpus IDs (strict 1 req/s)...\n`);
  const batchHits = await semanticScholarBatchByIds(batchIds, true);
  let stage1Matched = 0;
  for (let i = 0; i < batchTargets.length; i++) {
    const hit = batchHits[i];
    if (hit) {
      stage1Matched++;
      applyHit(batchTargets[i], hit);
    }
  }
  process.stderr.write(`[s2-enrich] Stage 1 matched ${stage1Matched}/${batchIds.length} (abs +${abstractsAdded}, dois +${doisAdded}, oa +${oaPdfsAdded})\n`);

  // Stage 2: Throttled sequential title search for remaining papers missing s2_id and lacking a published DOI or abstract
  const remaining = papers.filter(
    (p) => !p.s2_id && p.work_type === "paper" && p.title.length >= 10 && (!p.doi || p.doi.startsWith("10.48550/") || !hasAbs(p))
  );
  process.stderr.write(`[s2-enrich] Stage 2 title lookup for ${remaining.length} remaining papers...\n`);
  for (let i = 0; i < remaining.length; i++) {
    const p = remaining[i];
    const q = p.title.replace(/[^a-zA-Z0-9 ]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
    const hits = await semanticScholarSearch(q, 3);
    for (const h of hits) {
      if (p.year && h.year && Math.abs(p.year - h.year) > 3) continue;
      if (titleSim(p.title, h.title) >= 0.78) {
        applyHit(p, h);
        break;
      }
    }
    if ((i + 1) % 15 === 0 || i + 1 === remaining.length) {
      process.stderr.write(`[s2-enrich stage2 ${i + 1}/${remaining.length}] abs:+${abstractsAdded} dois:+${doisAdded} oa:+${oaPdfsAdded}\n`);
    }
  }

  // If Stage 2 found new s2_ids, fetch their references in 1 batch call!
  const newlyFoundWithS2 = remaining.filter((p) => p.s2_id && !refsByPaperId.has(p.id));
  if (newlyFoundWithS2.length > 0) {
    const refHits = await semanticScholarBatchByIds(newlyFoundWithS2.map((p) => p.s2_id!), true);
    for (let i = 0; i < newlyFoundWithS2.length; i++) {
      if (refHits[i]) applyHit(newlyFoundWithS2[i], refHits[i]!);
    }
  }

  // Stage 3: Build internal citation edges from Semantic Scholar references
  const byS2Id = new Map<string, Paper>();
  const byDoiLower = new Map<string, Paper>();
  for (const p of papers) {
    if (p.s2_id) byS2Id.set(p.s2_id, p);
    if (p.doi) byDoiLower.set(p.doi.toLowerCase(), p);
  }
  const edgeKeys = new Set(edges.map((e) => `${e.source_id}->${e.target_id}:${e.edge_type}`));
  for (const [srcId, refs] of refsByPaperId.entries()) {
    const targets = new Set<Paper>();
    for (const sid of refs.s2Ids) {
      const t = byS2Id.get(sid);
      if (t && t.id !== srcId) targets.add(t);
    }
    for (const d of refs.dois) {
      const t = byDoiLower.get(d.toLowerCase());
      if (t && t.id !== srcId) targets.add(t);
    }
    for (const target of targets) {
      const key = `${srcId}->${target.id}:cites`;
      if (!edgeKeys.has(key)) {
        edgeKeys.add(key);
        edges.push({
          source_id: srcId,
          target_id: target.id,
          edge_type: "cites",
          origin: "s2",
        });
      }
    }
  }

  const inDeg = new Map<string, number>();
  for (const e of edges) {
    if (e.edge_type === "cites") {
      inDeg.set(e.target_id, (inDeg.get(e.target_id) ?? 0) + 1);
    }
  }
  for (const p of papers) {
    const computed = inDeg.get(p.id) ?? 0;
    if (computed > (p.local_in_degree ?? 0)) p.local_in_degree = computed;
  }

  savePapers(papers);
  saveEdges(edges);
  rebuildSqliteIndex();

  const afterAbs = papers.filter(hasAbs).length;
  return {
    before_with_abstract: beforeAbs,
    after_with_abstract: afterAbs,
    s2_matched: papers.filter((p) => Boolean(p.s2_id)).length,
    abstracts_added: abstractsAdded,
    dois_added: doisAdded,
    oa_pdfs_added: oaPdfsAdded,
    citation_edges_before: edgesBefore,
    citation_edges_after: edges.length,
  };
}
