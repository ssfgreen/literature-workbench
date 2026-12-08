import fs from "node:fs";
import path from "node:path";
import { PATHS, ensureDir, makeProxyUrl, normalizeAuthors } from "./config.ts";
import { evaluateLensInference, inferLenses, type LensInferInput } from "./lensInfer.ts";
import { disciplineFromVenue, splitEducation } from "./discipline.ts";
import { loadAllCards, loadEdges, loadLenses, loadLineages, loadPapers, loadScreeningLog, loadSearchRunHits, loadSearchRuns } from "./store.ts";
import { isOpenCandidate, loadCandidateLinks } from "./candidates.ts";
import { writeScreeningScores } from "./agentScreen.ts";
import { admit, loadAdmissionConfig, summariseAdmission } from "./admission.ts";
import { summarizeLedger } from "./budget.ts";
import { buildAllSearchRunHits, exportPrismaReport, preScreenCandidate } from "./prisma.ts";
import { hasUsableAbstract, isMissingAbstract } from "./abstractPolicy.ts";
import { RELEVANCE_WEIGHTS, loadPaperRelevanceMap, scorePapers, scoreRelevance, tierFromScore } from "./relevance.ts";
import { hasWrongPdf } from "./schema.ts";
import type { Edge, Paper } from "./schema.ts";

/**
 * The single linear path every work follows. A work is at exactly one stage, and each stage is a
 * subset of the one before it:
 *   1 identified  -> 2 filtered -> 3 included -> 4 full text held -> 5 ingested -> 6 read -> 7 synthesised
 */
export const PIPELINE_STAGES = [
  { stage: 1, key: "identified", label: "Identified", description: "Returned by a database query, a citation chain or a hand addition" },
  { stage: 2, key: "filtered", label: "Filtered", description: "Has an abstract and passed the automatic title/abstract pre-screen; awaiting your decision" },
  { stage: 3, key: "included", label: "Included", description: "Accepted into the catalogue" },
  { stage: 4, key: "fulltext", label: "Full text held", description: "PDF in Zotero or the library" },
  { stage: 5, key: "ingested", label: "Ingested", description: "Converted to Markdown in the store" },
  { stage: 6, key: "read", label: "Read", description: "Read or skimmed by you" },
  { stage: 7, key: "synthesised", label: "Synthesised", description: "Paper card written" },
] as const;

/** Stage of a catalogued work (3 to 7). Later stages require the earlier ones. */
export function paperStage(p: Paper, hasCard: boolean): number {
  if (!p.markdown_path) return p.zotero_status === "in_zotero_pdf" ? 4 : 3;
  const read = p.read_depth === "human_skimmed" || p.read_depth === "human_read_deep";
  if (!read) return 5;
  return hasCard ? 7 : 6;
}

const hasAbstract = (a?: string) => Boolean(a && a.trim().length > 40);

function escapeBib(s: string): string {
  return s.replace(/[{}]/g, "").replace(/&/g, "\\&");
}

/** Conference proceedings vs journal, by whole words (the old substring test matched "chi" in "machine"). */
export function isConferenceVenue(venue?: string): boolean {
  if (!venue) return false;
  // Journals that have "Proceedings" or "Transactions" in their name.
  if (/proceedings of the (acm on|national academy|ieee\b(?! ))|^pacm|transactions (on|of)|journal/i.test(venue)) return false;
  return (
    /\b(CHI|DIS|ACL|NAACL|EACL|EMNLP|NeurIPS|ICLR|ICML|UIST|CSCW|IUI|AIED|IJCAI|AAAI|FAccT|AIES|LAK|EDM|SIGCSE|ICER|COLM|COLING|SIGDIAL)\b/.test(venue) ||
    /proceedings|conference|symposium|workshop|annual meeting|advances in neural information|lecture notes in|findings of the association/i.test(venue)
  );
}

export function exportBibtex(): number {
  const papers = loadPapers();
  ensureDir(path.dirname(PATHS.bibFile));
  const entries: string[] = [];

  for (const p of papers) {
    const type =
      p.work_type === "book"
        ? "book"
        : p.work_type === "thesis"
          ? "phdthesis"
          : isConferenceVenue(p.venue)
            ? "inproceedings"
            : "article";
    const citeKey = p.zotero_key || p.id;
    const lines = [`@${type}{${citeKey},`];
    lines.push(`  title = {{${escapeBib(p.title)}}},`);
    const normAuthors = normalizeAuthors(p.authors);
    if (normAuthors.length) lines.push(`  author = {${escapeBib(normAuthors.join(" and "))}},`);
    if (p.year) lines.push(`  year = {${p.year}},`);
    if (p.venue) {
      const field = type === "inproceedings" ? "booktitle" : type === "book" ? "publisher" : "journal";
      lines.push(`  ${field} = {${escapeBib(p.venue)}},`);
    }
    if (p.doi && !p.doi.startsWith("10.48550/")) {
      lines.push(`  doi = {${p.doi}},`);
    } else if (p.arxiv_id) {
      lines.push(`  eprint = {${p.arxiv_id}},`);
      lines.push(`  archivePrefix = {arXiv},`);
    }
    if (p.url) lines.push(`  url = {${p.url}},`);
    const keywords = [...new Set([p.discipline, p.reading_tier, p.read_depth, ...p.tags])];
    if (keywords.length) lines.push(`  keywords = {${keywords.join(", ")}},`);
    lines.push("}");
    entries.push(lines.join("\n"));
  }

  fs.writeFileSync(PATHS.bibFile, entries.join("\n\n") + "\n", "utf8");
  return entries.length;
}

export function exportFetchQueue(): { to_get: number; in_zotero_export: number } {
  const allPapers = loadPapers();
  const relMap = loadPaperRelevanceMap(allPapers);
  const scoreOf = (p: Paper) => relMap.get(p.id)?.relevance.score ?? 0;
  const citedByOf = (p: Paper) => relMap.get(p.id)?.cited_by_included ?? p.local_in_degree ?? 0;

  const missingMd = allPapers
    .filter((p) => !p.markdown_path && p.work_type !== "book" && p.reading_tier !== "excluded")
    .sort((a, b) => scoreOf(b) - scoreOf(a) || citedByOf(b) - citedByOf(a));

  // A Zotero PDF marked as a different work (wrong_pdf) is not worth exporting: the paper still has to be fetched.
  const inZoteroExport = missingMd.filter((p) => p.zotero_status === "in_zotero_pdf" && !hasWrongPdf(p));
  const toGet = missingMd.filter((p) => p.zotero_status !== "in_zotero_pdf" || hasWrongPdf(p));

  ensureDir(PATHS.researchDir);
  const lines: string[] = [
    "# Paper Acquisition Queue",
    "",
    `Generated: ${new Date().toISOString().slice(0, 10)} | **${toGet.length} works to fetch** · **${inZoteroExport.length} works already in Zotero (PDF)** ready to export to \`pdf/\`.`,
    "",
    "> **Workflow:**",
    "> 1. **Already in Zotero (PDF):** Export these PDFs from Zotero into `pdf/` (don't re-download!), then run `pdf_to_markdown.py` + `npm run lit -- migrate`.",
    "> 2. **To Fetch:** Use direct **OA PDF** links, or click **Institutional Proxy** (when configured) or Zotero Browser Connector for paywalled publisher copies.",
    "",
    `## 1. Already in Zotero (PDF) — Export to \`pdf/\` (${inZoteroExport.length})`,
    "",
    "| Relevance | Discipline | Year | Work | Zotero Key | Cited in Lib |",
    "| :---: | :--- | :--- | :--- | :--- | :---: |",
  ];

  for (const p of inZoteroExport) {
    const first = normalizeAuthors(p.authors)[0] ?? "Unknown";
    const label = `**${first}** — ${p.title.replace(/\|/g, "/")}`;
    lines.push(
      `| \`${scoreOf(p)}\` | ${p.discipline} | ${p.year ?? "—"} | ${label} | \`${p.zotero_key ?? "—"}\` | ${citedByOf(p)} |`
    );
  }

  lines.push(
    "",
    `## 2. Actually To Fetch — OA PDF or Institutional Proxy (${toGet.length})`,
    "",
    "| Relevance | Discipline | Year | Work | Cited in Lib | Links |",
    "| :---: | :--- | :--- | :--- | :---: | :--- |"
  );

  for (const p of toGet) {
    const doiUrl = p.doi ? `https://doi.org/${p.doi}` : undefined;
    const links: string[] = [];
    const first = normalizeAuthors(p.authors)[0] ?? "Unknown";
    if (p.oa_pdf_url) links.push(`[OA PDF](${p.oa_pdf_url})`);
    if (p.arxiv_id && !p.oa_pdf_url) links.push(`[arXiv PDF](https://arxiv.org/pdf/${p.arxiv_id}.pdf)`);
    if (doiUrl) {
      links.push(`[DOI](${doiUrl})`);
      const proxyUrl = makeProxyUrl(doiUrl);
      if (proxyUrl) links.push(`[Institutional Proxy](${proxyUrl})`);
    }
    if (!links.length) {
      const gs = `https://scholar.google.com/scholar?q=${encodeURIComponent(`${first === "Unknown" ? "" : first} ${p.title}`)}`;
      links.push(`[Scholar](${gs})`);
    }
    const wrong = hasWrongPdf(p) ? ` *(⚠ Zotero PDF ${p.zotero_pdf_key} is a different work: ${p.wrong_pdf!.reason.slice(0, 90).replace(/\|/g, "/")})*` : "";
    const check = p.check_note ? ` *(⚠ ${p.check_note.slice(0, 70).replace(/\|/g, "/")})*` : "";
    const label = `**${first}** — ${p.title.replace(/\|/g, "/")}${wrong}${check}`;
    lines.push(
      `| \`${scoreOf(p)}\` | ${p.discipline} | ${p.year ?? "—"} | ${label} | ${citedByOf(p)} | ${links.join(" · ")} |`
    );
  }

  fs.writeFileSync(PATHS.fetchQueueMd, lines.join("\n") + "\n", "utf8");
  return { to_get: toGet.length, in_zotero_export: inZoteroExport.length };
}

export function exportReadingList(): number {
  const allPapers = loadPapers();
  const relMap = loadPaperRelevanceMap(allPapers);
  const scoreOf = (p: Paper) => relMap.get(p.id)?.relevance.score ?? 0;
  const papers = allPapers.filter((p) => p.reading_tier !== "excluded");
  const lenses = loadLenses();
  ensureDir(PATHS.researchDir);

  const badge = (depth: Paper["read_depth"]) => {
    switch (depth) {
      case "human_read_deep":
        return "✓ Read (Deep)";
      case "human_skimmed":
        return "◐ Skimmed";
      case "agent_extracted":
        return "⚡ Agent-Extracted";
      case "fulltext_unread":
        return "📄 PDF Ingested (Unread)";
      default:
        return "○ Abstract Only";
    }
  };

  const lines: string[] = [
    "# Prioritised Reading List",
    "",
    `Generated: ${new Date().toISOString().slice(0, 10)} | Total tracked works: **${papers.length}**`,
    "",
    "> **Epistemic Status Legend:** `✓ Read (Deep)` · `◐ Skimmed` · `⚡ Agent-Extracted` · `📄 PDF Ingested (Unread)` · `○ Abstract Only`",
    "",
  ];

  for (const lens of lenses) {
    const matched = papers
      .filter((p) => p.lenses.some((l) => l.lens_id === lens.id))
      .sort((a, b) => scoreOf(b) - scoreOf(a) || (b.local_in_degree ?? 0) - (a.local_in_degree ?? 0));
    lines.push(`## ${lens.name} (${matched.length})`, "");
    for (const tier of ["tier1", "tier2", "tier3"] as const) {
      const group = matched.filter((p) => tierFromScore(scoreOf(p)) === tier);
      if (!group.length) continue;
      lines.push(`### ${tier.toUpperCase()} (${group.length})`, "");
      for (const p of group.slice(0, 40)) {
        const cite = `${normalizeAuthors(p.authors)[0] ?? "Unknown"} (${p.year ?? "n.d."})`;
        const note = p.notes ? ` — ${p.notes.slice(0, 160)}` : "";
        lines.push(`- **${cite}** *${p.title}* [Rel ${scoreOf(p)} · ${badge(p.read_depth)}] \`${p.id}\`${note}`);
      }
      lines.push("");
    }
  }

  fs.writeFileSync(PATHS.readingListMd, lines.join("\n") + "\n", "utf8");
  return papers.length;
}

export function exportUiGraph(): {
  nodes: number;
  edges: number;
  lineages: number;
  candidates_drawn: number;
  admission: { rule: string; admitted: number; held_back: number; excluded: number; needs_abstract: number };
  screening_scores: number;
  missing_abstracts: number;
  candidate_edges: number;
  lens_inference: { by_search_run: number; inferred: number; by_keywords: number; by_discipline: number; still_untagged: number; holdout: { held_out: number; decided: number; correct: number; accuracy: number } };
  pipeline: string[];
} {
  const papers = loadPapers();
  const edges = loadEdges();
  const cards = loadAllCards();
  const lineages = loadLineages();
  const lenses = loadLenses();
  const budget = summarizeLedger();
  const prisma = exportPrismaReport();

  const paperIds = new Set(papers.map((p) => p.id));
  const validEdges = edges.filter((e) => paperIds.has(e.source_id) && paperIds.has(e.target_id));

  // Stage 2: screening candidates, with the links and ranking computed by `lit candidates link`.
  const screening = loadScreeningLog();
  const links = loadCandidateLinks();
  const hitsByRun = loadSearchRunHits();
  const knownRuns = new Set(loadSearchRuns().map((r) => r.id));
  const paperRelevance = scorePapers(papers, validEdges, hitsByRun, knownRuns);
  const lensDiscipline = new Map(lenses.map((l) => [l.id, l.discipline]));
  // Policy: a record is only a screening candidate with an abstract in hand. One that still says
  // "maybe" without an abstract (the log predates `lit abstracts backfill`) is counted as missing its abstract.
  const openCandidates = screening.filter((s) => isOpenCandidate(s) && hasUsableAbstract(s.abstract));
  const missingAbstract = screening.filter((s) => isMissingAbstract(s) || (isOpenCandidate(s) && !hasUsableAbstract(s.abstract)));
  const drawnCandidates = openCandidates;
  const drawnIds = new Set(drawnCandidates.map((s) => s.id));
  // Which candidates Screening shows by default (admission.ts). Held back ones stay in the nodes.
  const admissionConfig = loadAdmissionConfig();
  const admissionRule = summariseAdmission(drawnCandidates, admissionConfig, {
    excluded: screening.filter((s) => s.decision === "exclude").length,
    needs_abstract: missingAbstract.length,
  });
  const candidateNodes = drawnCandidates.map((s) => {
    const l = links?.candidates[s.id];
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
      discipline: splitEducation(disciplineFromVenue(s) ?? ((s.lens_id && lensDiscipline.get(s.lens_id)) || "Other"), s),
      version_status: "candidate",
      read_depth: "abstract_only",
      reading_tier: rel ? tierFromScore(rel.score) : "unscreened",
      lenses: s.lens_id ? [{ lens_id: s.lens_id }] : [],
      tags: [],
      abstract: s.abstract,
      // Only said when the owner supplied the text through Zotero, so the viewer can mark a PDF excerpt as such.
      abstract_source: s.abstract_source === "pdf" || s.abstract_source === "pdf_excerpt" || s.abstract_source === "zotero" ? s.abstract_source : undefined,
      url: s.url ?? (s.doi ? `https://doi.org/${s.doi}` : undefined),
      proxy_url: s.doi ? makeProxyUrl(`https://doi.org/${s.doi}`) || undefined : undefined,
      // A candidate saved in the owner's Zotero opens there ("Show in Zotero") instead of the find-it links.
      zotero_item_key: s.zotero_item_key || undefined,
      zotero_added_at: s.zotero_added_at || undefined,
      citation_count: l?.citation_count ?? s.citation_count,
      local_in_degree: l?.cited_by_included.length ?? 0,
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
  const candidateEdges: Edge[] = [];
  for (const s of drawnCandidates) {
    const l = links?.candidates[s.id];
    if (!l) continue;
    for (const t of l.cites_included) if (paperIds.has(t)) candidateEdges.push({ source_id: s.id, target_id: t, edge_type: "cites", origin: "openalex" });
    for (const src of l.cited_by_included) if (paperIds.has(src)) candidateEdges.push({ source_id: src, target_id: s.id, edge_type: "cites", origin: "openalex" });
    for (const t of l.cites_candidates) if (drawnIds.has(t)) candidateEdges.push({ source_id: s.id, target_id: t, edge_type: "cites", origin: "openalex" });
  }

  // The fetch list: records no source has an abstract for. Kept out of `nodes` (they are not screened
  // and not drawn), ordered by the same unified relevance score.
  const missingAbstracts = missingAbstract
    .map((s) => {
      const l = links?.candidates[s.id];
      const searches = (l?.found_by ?? [{ run_id: s.run_id, search_id: s.run_id.split("-")[0] }]).filter((f) => knownRuns.has(f.run_id));
      const citedBy = l?.cited_by_included.filter((id) => paperIds.has(id)).length ?? 0;
      const cites = l?.cites_included.filter((id) => paperIds.has(id)).length ?? 0;
      const citationCount = l?.citation_count ?? s.citation_count;
      const matchedTerms = l?.matched_terms ?? preScreenCandidate(s.title, undefined).matched_terms;
      const terms = matchedTerms.context.length + matchedTerms.mechanism.length;
      const relevance = scoreRelevance({
        cited_by_included: citedBy,
        cites_included: cites,
        queries: searches.length,
        terms,
        citation_count: citationCount,
        year: s.year,
      });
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
        // Set once `lit zotero ingest` has found the record in the owner's Zotero library but could not yet use it.
        zotero_item_key: s.zotero_item_key,
        zotero_state: !s.zotero_item_key ? undefined : !s.zotero_pdf_key ? ("no_pdf" as const) : s.zotero_pdf_synced === false ? ("pdf_not_uploaded" as const) : ("pdf" as const),
        priority: relevance.score,
        relevance,
      };
    })
    .sort((a, b) => b.priority - a.priority || (b.citation_count ?? 0) - (a.citation_count ?? 0) || a.title.localeCompare(b.title));

  const stageOf = new Map(papers.map((p) => [p.id, paperStage(p, cards.has(p.id))]));
  const excludedCount = screening.filter((s) => s.decision === "exclude").length;
  const reached = (n: number, onlyWithAbstract: boolean) =>
    papers.filter((p) => stageOf.get(p.id)! >= n && (!onlyWithAbstract || hasAbstract(p.abstract))).length;
  const pipeline = PIPELINE_STAGES.map((st) => {
    if (st.stage === 1) {
      // Every identified record leaves stage 1 by exactly one door: excluded with an abstract in hand,
      // parked for want of an abstract, or on to stage 2.
      return {
        ...st,
        count: papers.length + openCandidates.length + missingAbstract.length + excludedCount,
        in_graph: 0,
        dropped: excludedCount,
        dropped_label: "excluded at title/abstract, with an abstract in hand",
        also_dropped: [
          {
            key: "missing_abstract",
            count: missingAbstract.length,
            label: "have no abstract, so no relevance decision was made: on your fetch list",
          },
        ],
      };
    }
    if (st.stage === 2) {
      return {
        ...st,
        count: papers.length + openCandidates.length,
        in_graph: reached(3, false) + drawnCandidates.length,
        dropped: openCandidates.length,
        dropped_label: "awaiting your screening decision",
      };
    }
    const next = st.stage < 7 ? reached(st.stage + 1, false) : 0;
    const count = reached(st.stage, false);
    const droppedLabels: Record<number, string> = {
      3: "full text not yet obtained",
      4: "held but not converted",
      5: "not yet read",
      6: "no paper card yet",
      7: "",
    };
    // The graph draws every catalogued work, with or without an abstract, so it matches the Library tab.
    return { ...st, count, in_graph: count, dropped: st.stage < 7 ? count - next : 0, dropped_label: droppedLabels[st.stage] };
  });

  const paperNodes = papers.map((p) => {
    const scored = paperRelevance.get(p.id);
    return {
      ...p,
      authors: normalizeAuthors(p.authors),
      local_in_degree: scored ? scored.cited_by_included : p.local_in_degree ?? 0,
      reading_tier: p.reading_tier === "excluded" ? "excluded" : scored ? tierFromScore(scored.relevance.score) : p.reading_tier,
      relevance: scored?.relevance ?? null,
      proxy_url: p.doi ? makeProxyUrl(`https://doi.org/${p.doi}`) || undefined : undefined,
      card: cards.get(p.id) ?? null,
      stage: stageOf.get(p.id),
      keywords: links?.paper_keywords?.[p.id] ?? [],
    };
  });

  // A work with no lens of its own is filed in two steps. First by provenance: if a search run made under
  // a lens retrieved it (the runs that re-find known items do), it gets that run's lens, which is the same
  // basis a screening candidate's lens has. What is left gets its best-matching lens, marked as inferred
  // (see lensInfer.ts). Neither is written back to papers.jsonl.
  const lensIdSet = new Set(lenses.map((l) => l.id));
  const runLens = new Map(loadSearchRuns().flatMap((r) => (r.lens_id && lensIdSet.has(r.lens_id) ? [[r.id, r.lens_id] as const] : [])));
  const byRun = new Map<string, Array<{ lens_id: string; source: "search_run"; rationale: string }>>();
  for (const p of papers) {
    if (p.lenses.length > 0) continue;
    const found = new Map<string, string[]>();
    for (const e of p.discovery_events ?? []) {
      const lensId = e.run_id ? runLens.get(e.run_id) : undefined;
      if (lensId) found.set(lensId, [...(found.get(lensId) ?? []), e.run_id!]);
    }
    if (found.size > 0) {
      byRun.set(
        p.id,
        [...found].map(([lens_id, runs]) => ({ lens_id, source: "search_run" as const, rationale: `Retrieved by a search under this lens (${[...new Set(runs)].join(", ")}).` }))
      );
    }
  }
  const lensInputs: LensInferInput[] = [...paperNodes, ...candidateNodes].map((n) => ({
    id: n.id,
    title: n.title,
    abstract: n.abstract,
    keywords: n.keywords,
    discipline: n.discipline,
    lens_ids: n.lenses.length > 0 ? n.lenses.map((l) => l.lens_id) : (byRun.get(n.id) ?? []).map((l) => l.lens_id),
  }));
  const inferred = inferLenses(lenses, lensInputs);
  const withLens = <T extends { id: string; lenses: Array<{ lens_id: string }> }>(n: T): T => {
    if (n.lenses.length > 0) return n;
    const got = byRun.get(n.id) ?? (inferred.has(n.id) ? [inferred.get(n.id)!] : undefined);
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

  const payload = {
    generated_at: new Date().toISOString(),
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
    admission_rule: { id: admissionRule.id, label: admissionRule.label, description: admissionRule.description, counts: admissionRule.counts, admitted_by: admissionRule.admitted_by },
    nodes: [...paperNodes.map(withLens), ...candidateNodes.map(withLens)],
    edges: [...validEdges, ...candidateEdges],
  };

  ensureDir(path.dirname(PATHS.graphJson));
  fs.writeFileSync(PATHS.graphJson, JSON.stringify(payload, null, 2), "utf8");

  const viewerDir = path.dirname(PATHS.viewerGraphJson);
  ensureDir(viewerDir);
  // The viewer copy is loaded by the browser, so it is written compact.
  fs.writeFileSync(PATHS.viewerGraphJson, JSON.stringify(payload), "utf8");
  const allRunHits = buildAllSearchRunHits();
  fs.writeFileSync(path.join(viewerDir, "search_run_hits.json"), JSON.stringify(allRunHits, null, 2), "utf8");
  const screeningScores = writeScreeningScores();

  return {
    nodes: papers.length,
    edges: validEdges.length,
    lineages: lineages.length,
    candidates_drawn: candidateNodes.length,
    admission: { rule: admissionRule.id, ...admissionRule.counts },
    screening_scores: screeningScores.count,
    missing_abstracts: missingAbstracts.length,
    candidate_edges: candidateEdges.length,
    lens_inference: lensInference,
    pipeline: pipeline.map((p) => `${p.stage} ${p.label}: ${p.count} (${p.in_graph} in graph)`),
  };
}
