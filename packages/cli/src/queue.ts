// `lit queue`: the work waiting for the owner's laptop or a coding agent, read from the corpus files only.
//
//   pdf        catalogue papers whose PDF is in Zotero's cloud but have no Markdown on disk yet (heavy
//              compute: `lit zotero ingest --local`), with whether Zotero Desktop holds a local copy,
//              and the missing abstract records whose Zotero item has a PDF. Items a capped cloud run
//              deferred (`ingest_deferred`: over the page or size cap, or a conversion that timed out)
//              come first, since the cloud runs skip them and only a local run will convert them
//   llm        converted papers without tags (a small model: Haiku, Hydrogen) and without a fact card in
//              library/cards/ (Claude or a coding agent), reading list and tier1 first, with token and USD
//              estimates from the budget priors
//
// Nothing is written: not the corpus, not the cost priors, not the database. The Turso reading list is read
// when TURSO_DATABASE_URL is set; without it reading list membership is left out of the ordering.
import fs from "node:fs";
import path from "node:path";
import { PATHS, loadEnv } from "./config.ts";
import { loadPapers, loadScreeningLog } from "./store.ts";
import { loadPaperRelevanceMap, tierFromScore } from "./relevance.ts";
import { forecastFullTextPapers, forecastTask, readCostPriors } from "./budget.ts";
import type { BudgetForecast } from "./budget.ts";
import { isMissingAbstract, isPolicyManaged } from "@lit-workbench/core/abstractPolicy";
import { hasMarkdownOnDisk } from "./zotero.ts";
import { findLocalZoteroPdf } from "./zoteroIngest.ts";
import { openDb } from "./db.ts";
import type { IngestDeferral, Paper } from "@lit-workbench/core/schema";

export type QueueKind = "pdf" | "llm" | "all";

export interface QueueOptions {
  kind?: QueueKind;
  /** At most this many entries per list (0 or absent: all). Totals always count everything. */
  limit?: number;
  /** Zotero Desktop's data directory (default: ZOTERO_DATA_DIR, else ~/Zotero when it exists). */
  zoteroDataDir?: string;
}

interface PaperEntry {
  id: string;
  title: string;
  year: number | null;
  relevance: number;
  tier1: boolean;
  on_reading_list: boolean;
}

export interface PdfQueueEntry extends PaperEntry {
  zotero_pdf_key: string;
  /** Zotero Desktop's copy of the PDF, when the data directory holds one. */
  local_pdf: string | null;
  local_pdf_mb: number | null;
  /** Deferred to a local run by a capped cloud run, for this PDF (cloud runs skip it). */
  deferred: IngestDeferral | null;
}

export interface ScreeningAbstractEntry {
  id: string;
  title: string;
  year: number | null;
  zotero_item_key: string;
  zotero_pdf_key: string;
  /** false while the PDF is not yet in Zotero's cloud storage. */
  pdf_uploaded: boolean;
  local_pdf: string | null;
  /** Deferred to a local run by a capped cloud run, for this PDF (cloud runs skip it). */
  deferred: IngestDeferral | null;
}

export interface LlmQueueEntry extends PaperEntry {
  markdown_path: string;
  markdown_tokens: number;
  has_tags: boolean;
  has_card: boolean;
}

export interface QueueReport {
  generated_at: string;
  repo_root: string;
  zotero_data_dir: string | null;
  reading_list: { source: "turso" | "not_configured" | "unavailable"; size: number; note?: string };
  totals: {
    pdf: number;
    pdf_local: number;
    pdf_not_uploaded: number;
    /** Of `pdf`, the papers a cloud run deferred to a local run. */
    pdf_deferred: number;
    screening_abstracts: number;
    /** Of `screening_abstracts`, the records a cloud run deferred to a local run. */
    screening_abstracts_deferred: number;
    screening_abstracts_missing: number;
    screening_abstracts_linked: number;
    llm_tagging: number;
    llm_cards: number;
  };
  pdf?: PdfQueueEntry[];
  screening_abstracts?: ScreeningAbstractEntry[];
  llm_tagging?: LlmQueueEntry[];
  llm_cards?: LlmQueueEntry[];
  estimates: {
    pdf?: { papers: number; local_mb: number; local_copies: number };
    /** Title and abstract per paper, priced with the abstract_screen priors. */
    llm_tagging?: Omit<BudgetForecast, "paper_breakdown"> & { basis: string };
    /** Whole Markdown per paper, priced with the full_text_card priors. */
    llm_cards?: Omit<BudgetForecast, "paper_breakdown"> & { basis: string };
  };
  commands: { pdf?: string; llm_tagging?: string; llm_cards?: string };
  /** Issue #54: what agent output may and may not be. */
  rules: string[];
}

export const AGENT_RULES = [
  "Agent output stays labelled `agent_draft` until the owner has checked it.",
  "Never write anything under `notes/`: that is the owner's own writing.",
  'Never write critiques or "relevance to the thesis"; extract facts only (who was studied, setting, duration, claims with page numbers).',
  "Never make screening decisions (include, exclude or maybe).",
];

const PDF_COMMAND =
  "npm run lit -- db pull && npm run lit -- zotero ingest --local --workers 4 && npm run lit -- db push && npm run lit -- export";

async function readReadingList(): Promise<{ ids: Set<string>; info: QueueReport["reading_list"] }> {
  if (!loadEnv().tursoDatabaseUrl) return { ids: new Set(), info: { source: "not_configured", size: 0 } };
  try {
    const res = await openDb().execute("SELECT item_id FROM reading_list");
    const ids = new Set(res.rows.map((r) => String(r[0])));
    return { ids, info: { source: "turso", size: ids.size } };
  } catch (err) {
    const note = err instanceof Error ? err.message : String(err);
    return { ids: new Set(), info: { source: "unavailable", size: 0, note } };
  }
}

const round = (n: number, places = 1) => Number(n.toFixed(places));

export async function buildQueue(opts: QueueOptions = {}): Promise<QueueReport> {
  const kind = opts.kind ?? "all";
  const take = <T>(rows: T[]) => (opts.limit && opts.limit > 0 ? rows.slice(0, opts.limit) : rows);
  const dataDir = opts.zoteroDataDir ?? loadEnv().zoteroDataDir ?? null;
  const localPdf = (key: string | undefined) => (key && dataDir ? findLocalZoteroPdf(key, dataDir) : null);

  const papers = loadPapers();
  const relMap = loadPaperRelevanceMap(papers);
  const { ids: readingList, info: readingListInfo } = await readReadingList();
  const entry = (p: Paper): PaperEntry => {
    const score = relMap.get(p.id)?.relevance.score ?? 0;
    return {
      id: p.id,
      title: p.title,
      year: p.year,
      relevance: score,
      tier1: p.reading_tier === "tier1" || tierFromScore(score) === "tier1",
      on_reading_list: readingList.has(p.id),
    };
  };
  // Reading list first, then tier1, then relevance, then how often the corpus cites the paper.
  const inDegree = new Map(papers.map((p) => [p.id, p.local_in_degree ?? 0]));
  const byPriority = (a: PaperEntry, b: PaperEntry) =>
    Number(b.on_reading_list) - Number(a.on_reading_list) ||
    Number(b.tier1) - Number(a.tier1) ||
    b.relevance - a.relevance ||
    (inDegree.get(b.id) ?? 0) - (inDegree.get(a.id) ?? 0) ||
    a.id.localeCompare(b.id);

  const report: QueueReport = {
    generated_at: new Date().toISOString(),
    repo_root: PATHS.repoRoot,
    zotero_data_dir: dataDir,
    reading_list: readingListInfo,
    totals: {
      pdf: 0,
      pdf_local: 0,
      pdf_not_uploaded: 0,
      pdf_deferred: 0,
      screening_abstracts: 0,
      screening_abstracts_deferred: 0,
      screening_abstracts_missing: 0,
      screening_abstracts_linked: 0,
      llm_tagging: 0,
      llm_cards: 0,
    },
    estimates: {},
    commands: {},
    rules: AGENT_RULES,
  };

  // A deferral counts while it names the PDF the item has now (zoteroIngest.ts skips it on the same terms).
  const deferral = (d: IngestDeferral | undefined, pdfKey: string | undefined) => (d && pdfKey && d.zotero_pdf_key === pdfKey ? d : null);

  if (kind === "pdf" || kind === "all") {
    const waiting = papers.filter((p) => p.zotero_status === "in_zotero_pdf" && p.zotero_pdf_key && !hasMarkdownOnDisk(p));
    report.totals.pdf_not_uploaded = waiting.filter((p) => p.zotero_pdf_synced === false).length;
    const pdf: PdfQueueEntry[] = waiting
      .filter((p) => p.zotero_pdf_synced !== false)
      .map((p) => {
        const local = localPdf(p.zotero_pdf_key);
        return {
          ...entry(p),
          zotero_pdf_key: p.zotero_pdf_key!,
          local_pdf: local,
          local_pdf_mb: local ? round(fs.statSync(local).size / 1024 / 1024, 2) : null,
          deferred: deferral(p.ingest_deferred, p.zotero_pdf_key),
        };
      })
      .sort((a, b) => Number(Boolean(b.deferred)) - Number(Boolean(a.deferred)) || byPriority(a, b));
    const local = pdf.filter((e) => e.local_pdf);
    report.totals.pdf = pdf.length;
    report.totals.pdf_local = local.length;
    report.totals.pdf_deferred = pdf.filter((e) => e.deferred).length;
    report.pdf = take(pdf);
    report.estimates.pdf = {
      papers: pdf.length,
      local_copies: local.length,
      local_mb: round(local.reduce((s, e) => s + (e.local_pdf_mb ?? 0), 0), 1),
    };

    // The same command also recovers the abstracts of missing abstract records whose Zotero item has a PDF.
    const missing = loadScreeningLog().filter((s) => isMissingAbstract(s) && isPolicyManaged(s));
    const withPdf: ScreeningAbstractEntry[] = missing
      .filter((s) => s.zotero_item_key && s.zotero_pdf_key)
      .map((s) => ({
        id: s.id,
        title: s.title,
        year: s.year ?? null,
        zotero_item_key: s.zotero_item_key!,
        zotero_pdf_key: s.zotero_pdf_key!,
        pdf_uploaded: s.zotero_pdf_synced !== false,
        local_pdf: localPdf(s.zotero_pdf_key),
        deferred: deferral(s.ingest_deferred, s.zotero_pdf_key),
      }))
      .sort(
        (a, b) =>
          Number(Boolean(b.deferred)) - Number(Boolean(a.deferred)) || Number(b.pdf_uploaded) - Number(a.pdf_uploaded) || a.id.localeCompare(b.id)
      );
    report.totals.screening_abstracts_missing = missing.length;
    report.totals.screening_abstracts_linked = missing.filter((s) => s.zotero_item_key).length;
    report.totals.screening_abstracts = withPdf.length;
    report.totals.screening_abstracts_deferred = withPdf.filter((s) => s.deferred).length;
    report.screening_abstracts = take(withPdf);
    if (pdf.length || withPdf.length) report.commands.pdf = PDF_COMMAND;
  }

  if (kind === "llm" || kind === "all") {
    const priors = readCostPriors();
    const cards = new Set(
      fs.existsSync(PATHS.cardsDir)
        ? fs.readdirSync(PATHS.cardsDir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -".json".length))
        : []
    );
    const converted: LlmQueueEntry[] = papers
      .filter((p) => hasMarkdownOnDisk(p))
      .map((p) => ({
        ...entry(p),
        markdown_path: p.markdown_path!,
        markdown_tokens: Math.ceil(fs.statSync(path.join(PATHS.repoRoot, p.markdown_path!)).size / 3.8),
        has_tags: (p.tags ?? []).length > 0,
        has_card: cards.has(p.id),
      }))
      .sort(byPriority);
    const tagging = converted.filter((e) => !e.has_tags);
    const carding = converted.filter((e) => !e.has_card);
    report.totals.llm_tagging = tagging.length;
    report.totals.llm_cards = carding.length;
    report.llm_tagging = take(tagging);
    report.llm_cards = take(carding);
    if (tagging.length) {
      const { paper_breakdown: _, ...f } = forecastTask("abstract_screen", tagging.length, priors);
      report.estimates.llm_tagging = { ...f, basis: "title and abstract per paper, abstract_screen priors" };
      report.commands.llm_tagging = `npm run lit -- queue --kind llm --json   # then tag the llm_tagging papers with a small model (Haiku / Hydrogen)`;
    }
    if (carding.length) {
      const { paper_breakdown: _, ...f } = forecastFullTextPapers(
        carding.map((e) => e.id),
        priors
      );
      report.estimates.llm_cards = { ...f, basis: "whole Markdown per paper, full_text_card priors" };
      const first = report.llm_cards.slice(0, 5).map((e) => e.id).join(",");
      report.commands.llm_cards = `npm run lit -- budget estimate --papers ${first}   # then write agent_draft fact cards to library/cards/<id>.json`;
    }
  }
  return report;
}

const usd = (f: { cost_by_model_usd: Record<string, number> }) =>
  ["haiku", "sonnet", "opus"]
    .filter((m) => f.cost_by_model_usd[m] !== undefined)
    .map((m) => `${m} $${f.cost_by_model_usd[m].toFixed(2)}`)
    .join(", ");
const flags = (e: PaperEntry) => [e.on_reading_list ? "reading list" : "", e.tier1 ? "tier1" : ""].filter(Boolean).join(", ");
const yearOf = (y: number | null) => (y ? String(y) : "n.d.");
const short = (t: string, n = 80) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

/** The report as plain text for a terminal. */
export function formatQueue(r: QueueReport): string {
  const out: string[] = [];
  const more = (shown: number, total: number) => (total > shown ? [`  ... and ${total - shown} more (--limit 0 lists all)`] : []);
  out.push(`Corpus: ${r.repo_root}`);
  out.push(
    `Reading list: ${r.reading_list.source === "turso" ? `${r.reading_list.size} entries (Turso)` : r.reading_list.source === "unavailable" ? `not read (${r.reading_list.note})` : "not configured (TURSO_DATABASE_URL), so not used in the ordering"}`
  );
  out.push(`Zotero data directory: ${r.zotero_data_dir ?? "none found (set ZOTERO_DATA_DIR); local copies not checked"}`);

  if (r.pdf) {
    out.push("", `== PDF / heavy compute queue: ${r.totals.pdf} papers to convert ==`);
    if (r.zotero_data_dir) out.push(`  ${r.totals.pdf_local} of them have a local Zotero copy (${r.estimates.pdf?.local_mb ?? 0} MB)`);
    if (r.totals.pdf_deferred) out.push(`  ${r.totals.pdf_deferred} of them deferred by a cloud run (listed first; cloud runs skip them)`);
    if (r.totals.pdf_not_uploaded) out.push(`  (and ${r.totals.pdf_not_uploaded} waiting for the PDF to reach Zotero's cloud storage)`);
    for (const e of r.pdf) {
      const local = e.local_pdf ? `local ${e.local_pdf_mb} MB` : r.zotero_data_dir ? "no local copy" : "";
      const tags = [e.deferred ? `deferred: ${e.deferred.reason}` : "", flags(e), local].filter(Boolean).join("; ");
      out.push(`  [${String(e.relevance).padStart(3)}] ${e.id} (${yearOf(e.year)}) ${short(e.title)}${tags ? `  [${tags}]` : ""}`);
    }
    out.push(...more(r.pdf.length, r.totals.pdf));
    out.push(
      "",
      `Missing abstract records: ${r.totals.screening_abstracts_missing} (linked to a Zotero item: ${r.totals.screening_abstracts_linked}; with a Zotero PDF: ${r.totals.screening_abstracts}${r.totals.screening_abstracts_deferred ? `; deferred by a cloud run: ${r.totals.screening_abstracts_deferred}` : ""})`
    );
    for (const s of r.screening_abstracts ?? []) {
      const state = [s.deferred ? `deferred: ${s.deferred.reason}` : "", s.pdf_uploaded ? "" : "PDF not uploaded yet", s.local_pdf ? "local copy" : ""]
        .filter(Boolean)
        .join("; ");
      out.push(`  ${s.id} (${yearOf(s.year)}) ${short(s.title)}${state ? `  [${state}]` : ""}`);
    }
    out.push(...more(r.screening_abstracts?.length ?? 0, r.totals.screening_abstracts));
    if (r.commands.pdf) out.push("", "Next:", `  ${r.commands.pdf}`);
  }

  if (r.llm_tagging || r.llm_cards) {
    out.push("", `== LLM / coding agent queue ==`);
    out.push("", `Tagging (Haiku / Hydrogen): ${r.totals.llm_tagging} converted papers without tags`);
    for (const e of r.llm_tagging ?? []) out.push(`  [${String(e.relevance).padStart(3)}] ${e.id} (${yearOf(e.year)}) ${short(e.title)}${flags(e) ? `  [${flags(e)}]` : ""}`);
    out.push(...more(r.llm_tagging?.length ?? 0, r.totals.llm_tagging));
    const t = r.estimates.llm_tagging;
    if (t) out.push(`  Estimate: ~${t.estimated_input_tokens.toLocaleString("en-GB")} in / ~${t.estimated_output_tokens.toLocaleString("en-GB")} out tokens (${t.basis}): ${usd(t)}`);
    if (r.commands.llm_tagging) out.push(`  Next: ${r.commands.llm_tagging}`);

    out.push("", `Fact cards (Claude / coding agent): ${r.totals.llm_cards} converted papers without library/cards/<id>.json`);
    for (const e of r.llm_cards ?? []) {
      out.push(`  [${String(e.relevance).padStart(3)}] ${e.id} (${yearOf(e.year)}) ~${e.markdown_tokens.toLocaleString("en-GB")} tok ${short(e.title, 70)}${flags(e) ? `  [${flags(e)}]` : ""}`);
    }
    out.push(...more(r.llm_cards?.length ?? 0, r.totals.llm_cards));
    const c = r.estimates.llm_cards;
    if (c) out.push(`  Estimate: ~${c.estimated_input_tokens.toLocaleString("en-GB")} in / ~${c.estimated_output_tokens.toLocaleString("en-GB")} out tokens (${c.basis}): ${usd(c)}`);
    if (r.commands.llm_cards) out.push(`  Next: ${r.commands.llm_cards}`);

    out.push("", "Rules for agent work (#54):", ...r.rules.map((x) => `  - ${x}`));
  }
  return out.join("\n");
}
