// `lit zotero ingest`: the part of the Zotero worker that turns PDFs into text the pipeline can use.
//
// Two kinds of work, both taken from what the owner has put in Zotero:
//
//   catalogue papers    a paper with a PDF in Zotero and no Markdown yet: download the PDF, convert it
//                       (python/pdf_to_markdown.py), save `_markdown/<name>.md` and link it to the paper
//   missing abstracts   a screening record with decision "needs_abstract" that the owner has since
//                       fetched into Zotero: take the abstract from the Zotero item, or else download
//                       and convert the first pages of the PDF without figure OCR (the fast path, enough for
//                       an abstract) and extract the abstract (abstractExtract.ts), store it on
//                       the record, and run the abstract policy so that the pre-screen judges the record
//                       on title plus abstract. It becomes a candidate (shown in Screening) or is
//                       excluded; either way it leaves the missing abstract list.
//
// How a screening record is tied to a Zotero item. The site may not edit `screening_log`, so the resync
// endpoint puts the links it found in the job payload (`payload.screening = [{id, zotero_item_key}]`).
// This command reads them (`--job <id>`), and with --full-match also matches the records against the
// whole library itself (by DOI, arXiv id, then title plus first author). The link is then stored on
// the screening record (`zotero_item_key`, `zotero_pdf_key`), which the CLI owns.
//
// The work is done in batches. After each batch the files are saved and, when asked, pushed to the
// database (`--push`) and committed and pushed to git (`--git-commit`), so a run that is cut short
// loses at most one batch. A rerun skips what is already done: a paper with a `markdown_path`, a
// record that no longer needs an abstract, a PDF or Markdown file already on disk.
//
// Order and caps. Catalogue papers come first (those named in the job's payload ahead of the rest),
// then missing abstract records (--screening-first swaps them). A cloud run can cap the work it takes
// on: --max-pdf-pages (full conversions only) and --max-pdf-mb (papers and records) leave a PDF over the
// cap for a local run, recorded in `deferred_local`, not as a failure. --convert-timeout-min converts one
// PDF per converter process and defers a PDF still converting after that long; --time-budget-min starts
// no new item once the run has used that many minutes (what is left waits for the next run, undeferred).
// A deferral is also stored on the paper or record (`ingest_deferred`, with the PDF attachment key), and
// while any of the four caps is given, items deferred for the same PDF are skipped before --limit is
// applied, so they neither take a cloud run's slots nor are downloaded again. A run without caps (a
// local run) converts them and removes the marker. With --no-batch-push a run of one batch skips its own
// --push / --git-commit, because the caller saves once at the end.
//
// Zotero is read by key: only the items and attachments this run needs (the linked items of missing
// abstract records and payload links, the PDF attachments of papers waiting for conversion), 50 keys a
// request. The whole library is read only with --full-match, which also matches unlinked missing
// abstract records against every Zotero item (a manual local run; the worker's `lit zotero sync`
// already keeps the links and PDF keys current from the library's delta).
//
// Local fast path: with a Zotero data directory (`--local`, ZOTERO_DATA_DIR, or `~/Zotero` when it exists) a
// PDF is copied from `<dir>/storage/<attachment key>/` when it is there (and matches the md5 Zotero lists),
// and downloaded only when it is not. `--workers N` converts N PDFs at a time.
//
// Zotero is only reached through the helpers in zotero.ts (base URL from ZOTERO_API_BASE), and the
// converter is a child process (LIT_PDF_CONVERTER), so both can be replaced in a test.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { PATHS, ensureDir, normalizeArxivId, normalizeDoi } from "./config.ts";
import { loadPapers, loadScreeningLog, loadSearchRunHits, rebuildSqliteIndex, savePapers, saveScreeningLog, saveSearchRunHits } from "./store.ts";
import { loadPaperRelevanceMap } from "./relevance.ts";
import { sleep } from "./apis/http.ts";
import { cleanAbstract, hasUsableAbstract, isMissingAbstract, isPolicyManaged } from "./abstractPolicy.ts";
import { applyAbstractPolicy } from "./abstracts.ts";
import { extractAbstractFromMarkdown } from "./abstractExtract.ts";
import { isPreprintDoi, zoteroMatchStrength } from "./match.ts";
import type { MatchableZoteroItem } from "./match.ts";
import {
  downloadZoteroPdf,
  fetchAllZoteroParallel,
  fetchZoteroChildren,
  fetchZoteroItemsByKeys,
  formatCreators,
  hasMarkdownOnDisk,
  isPdfAttachment,
  linkMarkdown,
  parseYear,
  pdfFilenameFor,
  resolveZoteroUserId,
  setPdfSynced,
  zoteroApiBase,
} from "./zotero.ts";
import type { ZoteroApiItem } from "./zotero.ts";
import type { ZoteroScreeningResult } from "./zoteroScreening.ts";
import { getJob, jobsDb, setJobProgress } from "./dbJobs.ts";
import { runDbPush } from "./dbSync.ts";
import { hasWrongPdf } from "./schema.ts";
import type { IngestDeferral, Paper, ScreeningDecision } from "./schema.ts";
import { loadLitConfig } from "./litConfig.ts";
import { getPdfConverter } from "./pdf/converter.ts";
import { defaultPymupdfScriptPath, splitCommandArgs } from "./pdf/externalConverter.ts";
import { countPdfPagesMupdf } from "./pdf/mupdfConverter.ts";

export interface IngestOptions {
  /** The `jobs` row this run reports to: its payload supplies screening links, its progress text is updated. */
  jobId?: string;
  /** Only this catalogue paper or screening record. */
  only?: string;
  /** At most this many items in total (default: everything outstanding). */
  limit?: number;
  batchSize?: number;
  /** `lit db push` after each batch. */
  push?: boolean;
  /** `git add / commit / pull --rebase / push` in the corpus repository after each batch. */
  gitCommit?: boolean;
  /** The result so far is written here after every batch, for `lit db job finish|fail --result-file`. */
  resultFile?: string;
  /** List the work and stop: nothing is downloaded or written. */
  dryRun?: boolean;
  /**
   * Read the whole Zotero library and match unlinked missing abstract records against every item.
   * Without it only the items the run needs are fetched by key.
   */
  fullMatch?: boolean;
  /** Catalogue papers before missing abstract records (default true); false puts the records first. */
  papersFirst?: boolean;
  /** Defer a catalogue paper whose PDF has more pages than this to a local run (default: no limit). */
  maxPdfPages?: number;
  /** Defer a PDF larger than this many MB to a local run, for papers and records alike (default: no limit). */
  maxPdfMb?: number;
  /** Skip the per-batch --push / --git-commit when the run is one batch, because the caller saves once at the end. */
  noBatchPush?: boolean;
  /**
   * Convert one PDF per converter process and defer a PDF whose conversion is still running after this many
   * minutes (default: no per PDF limit; a batch gets 15 + 4 per PDF minutes, as before).
   */
  convertTimeoutMin?: number;
  /** Start no new download or conversion once the run has used this many minutes; the rest waits for the next run. */
  timeBudgetMin?: number;
  /**
   * A local run on the owner's machine (`--local`): no PDF size or page caps unless given, and 4 converter
   * workers unless `workers` is given. Reading from `zoteroDataDir` does not depend on it.
   */
  local?: boolean;
  /** Zotero Desktop's data directory: PDFs found under `storage/<key>/` are copied, not downloaded. */
  zoteroDataDir?: string;
  /** PDFs converted in parallel (python/pdf_to_markdown.py --workers). Default 1, or 4 with `local`. */
  workers?: number;
}

export interface IngestFailure {
  id: string;
  kind: "paper" | "screening";
  title: string;
  reason: string;
}

export interface IngestDeferred {
  id: string;
  kind: "paper" | "screening";
  title: string;
  pages?: number;
  size_mb?: number;
  reason: string;
}

export interface IngestResult {
  started_at: string;
  finished_at?: string;
  /** What was waiting when the run began (before --limit). */
  outstanding: { papers: number; screening: number };
  /** Missing abstract records tied to a Zotero item in this run (from the job payload or matched here). */
  screening_linked: number;
  batches_done: number;
  batches_total: number;
  pdfs_pulled: number;
  /** Of `pdfs_pulled`, the PDFs copied from local Zotero storage instead of downloaded. */
  pdfs_local: number;
  pdfs_converted: number;
  /** Catalogue papers that gained their Markdown. */
  papers_converted: string[];
  abstracts_recovered: { pdf: number; pdf_excerpt: number; zotero: number };
  records_rescreened: number;
  became_candidates: number;
  excluded: number;
  /** One entry per missing abstract record processed. */
  screening: Array<{ id: string; title: string; outcome: "candidate" | "excluded" | "failed"; abstract_source?: string }>;
  /** In Zotero but not ready to ingest: the PDF is not in Zotero's cloud yet, or there is no PDF (and no abstract). */
  not_ready: Array<{ id: string; kind: "paper" | "screening"; title: string; state: "pdf_not_uploaded" | "no_pdf" }>;
  failures: IngestFailure[];
  /**
   * Over --max-pdf-pages or --max-pdf-mb: not converted here and not a failure. The item keeps no
   * Markdown, so a local run (`lit queue`, `lit zotero ingest` without the caps) picks it up.
   */
  deferred_local: IngestDeferred[];
  /**
   * Deferred by an earlier capped run for the same PDF (`ingest_deferred`) and skipped by this capped run,
   * before --limit. A run without caps converts them.
   */
  skipped_deferred: Array<{ id: string; kind: "paper" | "screening"; title: string; reason: string }>;
  /** Papers whose current PDF attachment is marked as a different work (`wrong_pdf`): never converted. */
  skipped_wrong_pdf?: Array<{ id: string; title: string; zotero_pdf_key: string; reason: string }>;
  /** Left for a later run by --limit, or by --time-budget-min running out. */
  remaining: { papers: number; screening: number };
  /** True when --time-budget-min ran out before every item in the run was done. */
  stopped_by_time_budget?: boolean;
  /** What the `lit zotero sync` before this run sent to Screening (carried over from its --result-file). */
  zotero_screening?: ZoteroScreeningResult | null;
  dry_run?: boolean;
}

type Work =
  | { kind: "paper"; id: string; paper: Paper; pdfKey: string }
  | { kind: "screening"; id: string; rec: ScreeningDecision; pdfKey?: string; zoteroAbstract?: string };

/** Stored length limits for abstracts recovered here. No API can supply them again, so they are kept whole. */
const MAX_STORED_ABSTRACT = 4000;
const DEFAULT_BATCH_SIZE = 8;

const lookupTitle = (title: string) => title.replace(/^\s*\d{4}[a-z]?\.\s+/, "").trim();

function itemArxivId(item: ZoteroApiItem): string | undefined {
  const d = item.data;
  return normalizeArxivId(`${d.url ?? ""} ${d.extra ?? ""} ${d.archiveID ?? ""} ${(d.tags ?? []).map((t) => t.tag).join(" ")}`) ?? normalizeArxivId(d.DOI);
}

function matchable(item: ZoteroApiItem): MatchableZoteroItem {
  const d = item.data;
  return { title: d.title ?? "", authors: formatCreators(d.creators), year: parseYear(d.date), doi: normalizeDoi(d.DOI), arxivId: itemArxivId(item) };
}

interface Library {
  itemByKey: Map<string, ZoteroApiItem>;
  /** Best PDF attachment per parent item: one whose file is uploaded (has an md5) is preferred. */
  pdfByParent: Map<string, ZoteroApiItem>;
  attachmentByKey: Map<string, ZoteroApiItem>;
}

/** Index top level items and PDF attachments as a Library. */
function buildLibrary(items: ZoteroApiItem[]): Library {
  const itemByKey = new Map<string, ZoteroApiItem>();
  const pdfByParent = new Map<string, ZoteroApiItem>();
  const attachmentByKey = new Map<string, ZoteroApiItem>();
  for (const it of items) {
    if (it.data.deleted) continue;
    if (it.data.itemType === "attachment") {
      if (!isPdfAttachment(it.data)) continue;
      attachmentByKey.set(it.key, it);
      if (!it.data.parentItem) continue;
      const prev = pdfByParent.get(it.data.parentItem);
      if (!prev || (!prev.data.md5 && it.data.md5)) pdfByParent.set(it.data.parentItem, it);
    } else if (it.data.itemType !== "note" && it.data.itemType !== "annotation") {
      itemByKey.set(it.key, it);
    }
  }
  return { itemByKey, pdfByParent, attachmentByKey };
}

/** The whole library (--full-match): every top level item and every attachment. */
async function fetchLibrary(userId: string): Promise<Library> {
  const base = `${zoteroApiBase()}/users/${userId}`;
  const [top, att] = await Promise.all([
    fetchAllZoteroParallel<ZoteroApiItem>(`${base}/items/top?itemType=-note`, "top-items"),
    fetchAllZoteroParallel<ZoteroApiItem>(`${base}/items?itemType=attachment`, "attachments"),
  ]);
  return buildLibrary([...top.items, ...att.items]);
}

/**
 * Only what this run needs, fetched by key: the Zotero items that missing abstract records (or the
 * job's payload) are linked to, and the PDF attachments already known for them and for the papers
 * waiting for conversion. An item with children but no known PDF has its children read, so a PDF
 * attached since the link was made is still found.
 */
async function fetchNeededItems(userId: string, itemKeys: Set<string>, pdfKeys: Set<string>): Promise<Library> {
  const fetched = await fetchZoteroItemsByKeys(userId, [...itemKeys, ...pdfKeys]);
  const lib = buildLibrary(fetched);
  for (const key of itemKeys) {
    const item = lib.itemByKey.get(key);
    if (!item || lib.pdfByParent.has(key) || !item.meta?.numChildren) continue;
    for (const child of await fetchZoteroChildren(userId, key)) {
      if (child.data.deleted || !isPdfAttachment(child.data)) continue;
      lib.attachmentByKey.set(child.key, child);
      const prev = lib.pdfByParent.get(key);
      if (!prev || (!prev.data.md5 && child.data.md5)) lib.pdfByParent.set(key, child);
    }
  }
  return lib;
}

/**
 * Tie missing abstract records to Zotero items and store the link on the record.
 * Order of trust: a link the record already carries, a link from the job payload, then a fresh match
 * among the Zotero items that no catalogue paper is linked to. Returns the number of records linked now.
 */
function linkMissingAbstractRecords(
  missing: ScreeningDecision[],
  papers: Paper[],
  lib: Library,
  payloadLinks: Array<{ id: string; zotero_item_key: string }>,
  /** Match unlinked records against the library (only meaningful when `lib` is the whole library). */
  freshMatch: boolean
): { linked: number; changed: boolean } {
  const paperKeys = new Set(papers.map((p) => p.zotero_item_key).filter((k): k is string => Boolean(k)));
  const used = new Set<string>();
  let changed = false;
  let linked = 0;
  const setLink = (s: ScreeningDecision, itemKey: string | undefined) => {
    const pdf = itemKey ? lib.pdfByParent.get(itemKey) : undefined;
    const pdfKey = pdf?.key;
    const notUploaded = pdf && !pdf.data.md5 ? false : undefined;
    if (s.zotero_item_key === itemKey && s.zotero_pdf_key === pdfKey && s.zotero_pdf_synced === notUploaded) return;
    if (itemKey) s.zotero_item_key = itemKey;
    else delete s.zotero_item_key;
    if (pdfKey) s.zotero_pdf_key = pdfKey;
    else delete s.zotero_pdf_key;
    if (notUploaded === false) s.zotero_pdf_synced = false;
    else delete s.zotero_pdf_synced;
    changed = true;
  };

  // 1. Links already on the record, as long as the item is still in the library.
  for (const s of missing) {
    if (!s.zotero_item_key) continue;
    if (lib.itemByKey.has(s.zotero_item_key) && !paperKeys.has(s.zotero_item_key) && !used.has(s.zotero_item_key)) {
      used.add(s.zotero_item_key);
      setLink(s, s.zotero_item_key); // refreshes the PDF key
    } else {
      setLink(s, undefined);
    }
  }
  // 2. Links the site found when the owner clicked Resync.
  const byId = new Map(missing.map((s) => [s.id, s]));
  for (const l of payloadLinks) {
    const s = byId.get(l.id);
    if (!s || s.zotero_item_key || !lib.itemByKey.has(l.zotero_item_key) || paperKeys.has(l.zotero_item_key) || used.has(l.zotero_item_key)) continue;
    used.add(l.zotero_item_key);
    setLink(s, l.zotero_item_key);
    linked++;
  }
  // 3. A fresh match for the items nothing is linked to yet.
  const open = freshMatch ? missing.filter((s) => !s.zotero_item_key) : [];
  if (open.length) {
    const byDoi = new Map<string, ScreeningDecision>();
    const byArxiv = new Map<string, ScreeningDecision>();
    for (const s of open) {
      const doi = normalizeDoi(s.doi);
      if (doi && !byDoi.has(doi)) byDoi.set(doi, s);
      if (s.arxiv_id && !byArxiv.has(s.arxiv_id)) byArxiv.set(s.arxiv_id, s);
    }
    const candidates: Array<{ rec: ScreeningDecision; key: string; rank: number }> = [];
    for (const [key, item] of lib.itemByKey) {
      if (paperKeys.has(key) || used.has(key)) continue;
      const m = matchable(item);
      if (m.title.length < 12 && !m.doi && !m.arxivId) continue;
      let rec = (m.doi && byDoi.get(m.doi)) || (m.arxivId && byArxiv.get(m.arxivId)) || undefined;
      let strength = rec ? 3 : 0;
      if (!rec) {
        for (const s of open) {
          const st = zoteroMatchStrength({ title: lookupTitle(s.title), authors: s.authors, year: s.year, doi: normalizeDoi(s.doi), arxiv_id: s.arxiv_id }, m);
          if (st > strength) {
            strength = st;
            rec = s;
          }
        }
      }
      if (!rec || !strength) continue;
      // When Zotero holds two copies of one work, prefer the one with an uploaded PDF, then the published copy.
      const pdf = lib.pdfByParent.get(key);
      const rank = strength + (pdf?.data.md5 ? 0.5 : pdf ? 0.2 : 0) + (item.data.itemType !== "preprint" && !isPreprintDoi(m.doi) ? 0.01 : 0);
      candidates.push({ rec, key, rank });
    }
    candidates.sort((a, b) => b.rank - a.rank);
    for (const c of candidates) {
      if (c.rec.zotero_item_key || used.has(c.key)) continue;
      used.add(c.key);
      setLink(c.rec, c.key);
      linked++;
    }
  }
  return { linked, changed };
}

function converterCommand(): string[] {
  const custom = process.env.LIT_PDF_CONVERTER?.trim();
  if (custom) return splitCommandArgs(custom);
  const pdfCfg = loadLitConfig(PATHS.repoRoot).pdf;
  if (pdfCfg?.converter === "command" && pdfCfg.command?.trim()) {
    return splitCommandArgs(pdfCfg.command.trim());
  }
  return ["uv", "run", defaultPymupdfScriptPath()];
}

/** Flags for converting a screening record's PDF only to pick out its abstract: the first pages, no figure OCR. */
const SCREENING_CONVERT_ARGS = ["--max-pages", "5", "--no-figure-ocr"];

/**
 * Convert every PDF in `inDir` to `<stem>.md` in `outDir`. Returns the reason per file that produced no Markdown.
 * `extraArgs` are passed to the converter as they are, so a LIT_PDF_CONVERTER replacement must accept (or ignore)
 * `--max-pages N` and `--no-figure-ocr`.
 */
function convertBatch(
  inDir: string,
  outDir: string,
  stems: string[],
  extraArgs: string[] = [],
  timeoutMs = (15 + 4 * stems.length) * 60_000
): { reasons: Map<string, string>; timedOut: boolean } {
  const [cmd, ...args] = converterCommand();
  const res = spawnSync(cmd, [...args, inDir, "-o", outDir, "--no-flatten", "--keep-duplicates", ...extraArgs], {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
  });
  const out = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
  process.stderr.write(
    out
      .split("\n")
      .filter((l) => /^(converted|FAILED|duplicate|up to date)/.test(l))
      .map((l) => `  [convert] ${l}\n`)
      .join("")
  );
  // spawnSync reports its own time limit as an ETIMEDOUT error with the process killed.
  const timedOut = (res.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  const crashed = timedOut
    ? `The converter was stopped after ${Math.round(timeoutMs / 60_000)} min (time limit)`
    : res.error
      ? `The converter could not be run (${res.error.message})`
      : res.status === null
        ? "The converter was stopped (time limit)"
        : undefined;
  const reasons = new Map<string, string>();
  for (const stem of stems) {
    if (fs.existsSync(path.join(outDir, `${stem}.md`))) continue;
    const failed = out.split("\n").find((l) => l.startsWith("FAILED") && l.includes(`${stem}.pdf`));
    const dup = out.split("\n").find((l) => l.startsWith("duplicate") && l.includes(`${stem}.pdf`));
    reasons.set(
      stem,
      failed
        ? `PDF conversion failed: ${failed.replace(/^FAILED\s+/, "").slice(0, 300)}`
        : dup
          ? "The PDF is a duplicate of another PDF in the same batch, so it was not converted"
          : (crashed ?? `PDF conversion produced no Markdown (converter exit code ${res.status})`)
    );
  }
  return { reasons, timedOut };
}

/**
 * The first PDF in `<dataDir>/storage/<pdfKey>/` (Zotero Desktop's copy of the attachment), or null when
 * there is none, e.g. the file is not synced to this machine.
 */
export function findLocalZoteroPdf(pdfKey: string, dataDir: string): string | null {
  if (!/^[A-Z0-9]+$/i.test(pdfKey)) return null;
  const dir = path.join(dataDir, "storage", pdfKey);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const pdf = names
    .filter((n) => n.toLowerCase().endsWith(".pdf") && !n.startsWith("."))
    .sort()
    .find((n) => fs.statSync(path.join(dir, n)).isFile());
  return pdf ? path.join(dir, pdf) : null;
}

function git(args: string[]): { ok: boolean; out: string } {
  const res = spawnSync("git", args, { cwd: PATHS.repoRoot, encoding: "utf8" });
  return { ok: res.status === 0, out: `${res.stdout ?? ""}${res.stderr ?? ""}`.trim() };
}

/** Commit the batch (data files and new Markdown) and push it. Throws when the push does not land. */
async function commitBatch(message: string): Promise<boolean> {
  const add = git(["add", "data/", "_markdown/"]);
  if (!add.ok) throw new Error(`git add failed: ${add.out}`);
  if (git(["diff", "--cached", "--quiet"]).ok) return false;
  const commit = git(["commit", "-m", message]);
  if (!commit.ok) throw new Error(`git commit failed: ${commit.out}`);
  let last = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await sleep(3000 * attempt);
    const pull = git(["pull", "--rebase", "--autostash", "origin", "main"]);
    if (!pull.ok) {
      last = `git pull --rebase failed: ${pull.out}`;
      git(["rebase", "--abort"]);
      continue;
    }
    const push = git(["push", "origin", "HEAD:main"]);
    if (push.ok) return true;
    last = `git push failed: ${push.out}`;
  }
  throw new Error(last);
}

// ---------------------------------------------------------------------------------------------
// LLM HOOK POINT (disabled). Tagging and summarising of newly converted papers will go here once an
// API key is available: after a batch has been converted and linked, before it is pushed. Nothing
// calls a language model today. To enable it, implement the body, set LLM_ENRICHMENT_ENABLED and add
// the key to the workflow step (the matching, also disabled, step is in zotero-sync.yml).
// ---------------------------------------------------------------------------------------------
const LLM_ENRICHMENT_ENABLED = false;
function llmEnrichmentHook(_convertedPaperIds: string[]): void {
  if (!LLM_ENRICHMENT_ENABLED) return;
  throw new Error("LLM enrichment is not implemented yet.");
}

const safeStem = (id: string) => id.replace(/[^\w.-]+/g, "_");

/**
 * Page counts of the given PDFs (undefined where the file cannot be read), using the pure-TS
 * MuPDF WASM engine in-process without spawning Python or `uv`.
 */
async function countPdfPages(files: string[]): Promise<Array<number | undefined>> {
  if (!files.length) return [];
  const counts = await Promise.all(files.map((f) => countPdfPagesMupdf(f)));
  return counts.map((n) => (typeof n === "number" ? n : undefined));
}

export async function runZoteroIngest(opts: IngestOptions = {}): Promise<IngestResult> {
  const batchSize = opts.batchSize && opts.batchSize > 0 ? Math.floor(opts.batchSize) : DEFAULT_BATCH_SIZE;
  const workers = opts.workers && opts.workers > 0 ? Math.floor(opts.workers) : opts.local ? 4 : 1;
  // Only passed when above 1, so a LIT_PDF_CONVERTER replacement need not know the flag.
  const workerArgs = workers > 1 ? ["--workers", String(workers)] : [];
  const positive = (n: number | undefined) => (n && n > 0 ? n : undefined);
  const convertTimeoutMin = positive(opts.convertTimeoutMin);
  const timeBudgetMin = positive(opts.timeBudgetMin);
  // A capped (cloud) run skips items deferred for the PDF they have now; a run without caps converts them.
  const capped = Boolean(positive(opts.maxPdfPages) || positive(opts.maxPdfMb) || convertTimeoutMin || timeBudgetMin);
  const isDeferred = (d: IngestDeferral | undefined, pdfKey: string | undefined) => Boolean(capped && d && pdfKey && d.zotero_pdf_key === pdfKey);
  const runStart = Date.now();
  const budgetLeftMs = () => (timeBudgetMin ? runStart + timeBudgetMin * 60_000 - Date.now() : Infinity);
  // With a time limit per PDF or a run budget, each PDF gets a converter process of its own, so that a
  // time limit names the PDF that was slow and the others are not lost with it.
  const onePerProcess = Boolean(convertTimeoutMin || timeBudgetMin);
  const { userId } = await resolveZoteroUserId();
  const db = opts.jobId ? jobsDb() : null;
  const progress = async (text: string, counts: { done?: number; total?: number } = {}) => {
    process.stderr.write(`[ingest] ${text}\n`);
    if (!db || !opts.jobId || opts.dryRun) return;
    try {
      await setJobProgress(db, opts.jobId, text, counts);
    } catch (err) {
      process.stderr.write(`[ingest] could not update the job's progress: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  };

  let papers = loadPapers();
  let screening = loadScreeningLog();

  // Links from the job payload, when the run was started from the site.
  let payloadLinks: Array<{ id: string; zotero_item_key: string; zotero_pdf_key?: string | null }> = [];
  // Catalogue papers the owner asked for (`payload.papers = [{id, title}]`): converted before the rest.
  const payloadPapers = new Set<string>();
  if (db && opts.jobId) {
    const job = await getJob(db, opts.jobId);
    const payload = job?.payload as { screening?: unknown; papers?: unknown } | null;
    if (Array.isArray(payload?.papers)) {
      for (const p of payload.papers) if (p && typeof (p as { id?: unknown }).id === "string") payloadPapers.add((p as { id: string }).id);
    }
    const raw = payload?.screening;
    if (Array.isArray(raw)) {
      payloadLinks = raw.filter(
        (l): l is { id: string; zotero_item_key: string } => Boolean(l) && typeof l.id === "string" && typeof l.zotero_item_key === "string"
      );
    }
  }

  const missing = screening.filter((s) => isMissingAbstract(s) && isPolicyManaged(s));
  // Papers that may need a conversion: their PDF attachment is read to see whether it is uploaded.
  const papersToConvert = papers.filter(
    (p) => p.zotero_pdf_key && !hasMarkdownOnDisk(p) && !hasWrongPdf(p) && (!opts.only || p.id === opts.only)
  );
  let lib: Library;
  if (opts.fullMatch) {
    await progress("Reading the whole Zotero library (--full-match)");
    lib = await fetchLibrary(userId);
  } else {
    const itemKeys = new Set<string>();
    const pdfKeys = new Set<string>();
    for (const s of missing) {
      if (s.zotero_item_key) itemKeys.add(s.zotero_item_key);
      if (s.zotero_pdf_key) pdfKeys.add(s.zotero_pdf_key);
    }
    for (const l of payloadLinks) {
      itemKeys.add(l.zotero_item_key);
      if (typeof l.zotero_pdf_key === "string" && l.zotero_pdf_key) pdfKeys.add(l.zotero_pdf_key);
    }
    for (const p of papersToConvert) pdfKeys.add(p.zotero_pdf_key!);
    await progress(`Reading ${itemKeys.size} Zotero items and ${pdfKeys.size} PDF attachments by key`);
    lib = await fetchNeededItems(userId, itemKeys, pdfKeys);
  }
  const link = linkMissingAbstractRecords(missing, papers, lib, payloadLinks, Boolean(opts.fullMatch));

  // Whether each paper's PDF has reached Zotero's cloud, as this listing shows it.
  let papersChanged = false;
  for (const p of opts.fullMatch ? papers : papersToConvert) {
    const att = p.zotero_pdf_key ? lib.attachmentByKey.get(p.zotero_pdf_key) : undefined;
    if (att && setPdfSynced(p, Boolean(att.data.md5))) {
      p.updated_at = new Date().toISOString();
      papersChanged = true;
    }
  }

  const result: IngestResult = {
    started_at: new Date().toISOString(),
    outstanding: { papers: 0, screening: 0 },
    screening_linked: link.linked,
    batches_done: 0,
    batches_total: 0,
    pdfs_pulled: 0,
    pdfs_local: 0,
    pdfs_converted: 0,
    papers_converted: [],
    abstracts_recovered: { pdf: 0, pdf_excerpt: 0, zotero: 0 },
    records_rescreened: 0,
    became_candidates: 0,
    excluded: 0,
    screening: [],
    not_ready: [],
    failures: [],
    deferred_local: [],
    skipped_deferred: [],
    remaining: { papers: 0, screening: 0 },
  };
  // `lit zotero sync --result-file` ran first and wrote its Screening counts to the same file: keep them.
  if (opts.resultFile && fs.existsSync(opts.resultFile)) {
    try {
      const prev = JSON.parse(fs.readFileSync(opts.resultFile, "utf8")) as Partial<IngestResult>;
      if (prev.zotero_screening !== undefined) result.zotero_screening = prev.zotero_screening;
    } catch {
      // not ours: overwritten below
    }
  }

  // ---- the work list: catalogue papers first (those in the job's payload ahead of the rest), then
  // missing abstract records; --screening-first swaps the two groups
  const screeningWork: Work[] = [];
  for (const s of missing) {
    if (!s.zotero_item_key || (opts.only && s.id !== opts.only)) continue;
    const item = lib.itemByKey.get(s.zotero_item_key)!;
    const note = cleanAbstract(item.data.abstractNote);
    const pdf = lib.pdfByParent.get(s.zotero_item_key);
    if (hasUsableAbstract(note)) screeningWork.push({ kind: "screening", id: s.id, rec: s, zoteroAbstract: note });
    else if (pdf?.data.md5 && isDeferred(s.ingest_deferred, pdf.key))
      result.skipped_deferred.push({ id: s.id, kind: "screening", title: s.title, reason: s.ingest_deferred!.reason });
    else if (pdf?.data.md5) screeningWork.push({ kind: "screening", id: s.id, rec: s, pdfKey: pdf.key });
    else result.not_ready.push({ id: s.id, kind: "screening", title: s.title, state: pdf ? "pdf_not_uploaded" : "no_pdf" });
  }
  const relMap = loadPaperRelevanceMap(papers);
  const scoreOf = (p: Paper) => relMap.get(p.id)?.relevance.score ?? 0;
  const paperWork: Work[] = [];
  const asked = (p: Paper) => (payloadPapers.has(p.id) ? 1 : 0);
  for (const p of [...papers].sort(
    (a, b) => asked(b) - asked(a) || scoreOf(b) - scoreOf(a) || (b.local_in_degree ?? 0) - (a.local_in_degree ?? 0)
  )) {
    if (hasMarkdownOnDisk(p) || !p.zotero_pdf_key || (opts.only && p.id !== opts.only)) continue;
    if (hasWrongPdf(p)) {
      (result.skipped_wrong_pdf ??= []).push({ id: p.id, title: p.title, zotero_pdf_key: p.zotero_pdf_key, reason: p.wrong_pdf!.reason });
      process.stderr.write(`[ingest] ${p.id}: Zotero attachment ${p.zotero_pdf_key} is marked as a different work, skipped (replace it in Zotero)\n`);
    } else if (p.zotero_pdf_synced === false) result.not_ready.push({ id: p.id, kind: "paper", title: p.title, state: "pdf_not_uploaded" });
    else if (isDeferred(p.ingest_deferred, p.zotero_pdf_key))
      result.skipped_deferred.push({ id: p.id, kind: "paper", title: p.title, reason: p.ingest_deferred!.reason });
    else paperWork.push({ kind: "paper", id: p.id, paper: p, pdfKey: p.zotero_pdf_key });
  }
  result.outstanding = { papers: paperWork.length, screening: screeningWork.length };
  if (result.skipped_deferred.length) {
    process.stderr.write(
      `[ingest] ${result.skipped_deferred.length} item(s) deferred to a local run by an earlier run are skipped (run without caps to convert them)\n`
    );
  }
  const all = opts.papersFirst === false ? [...screeningWork, ...paperWork] : [...paperWork, ...screeningWork];
  const queue = opts.limit && opts.limit > 0 ? all.slice(0, opts.limit) : all;
  const left = all.slice(queue.length);
  result.remaining = { papers: left.filter((w) => w.kind === "paper").length, screening: left.filter((w) => w.kind === "screening").length };
  result.batches_total = Math.ceil(queue.length / batchSize);
  // One batch and a caller that saves once at the end: no per-batch database push or commit.
  const batchPush = !(opts.noBatchPush && result.batches_total <= 1);

  const writeResult = () => {
    if (!opts.resultFile) return;
    ensureDir(path.dirname(path.resolve(opts.resultFile)));
    fs.writeFileSync(opts.resultFile, JSON.stringify(result, null, 2), "utf8");
  };

  if (opts.dryRun) {
    result.dry_run = true;
    result.finished_at = new Date().toISOString();
    const localNote = (w: Work) =>
      w.pdfKey && opts.zoteroDataDir && findLocalZoteroPdf(w.pdfKey, opts.zoteroDataDir) ? " (local Zotero copy)" : "";
    process.stderr.write(queue.map((w) => `  would ingest ${w.kind} ${w.id}${localNote(w)}\n`).join(""));
    return result;
  }

  // The links, and the upload flags, are worth keeping even when there is nothing to convert.
  if (link.changed) saveScreeningLog(screening);
  if (papersChanged) savePapers(papers);
  writeResult();

  const workDir = path.join(PATHS.apiCacheDir, "zotero_ingest");
  const pdfDir = path.join(PATHS.repoRoot, "pdf");
  const mdDir = PATHS.legacyMarkdownDir;
  let done = 0;
  if (opts.zoteroDataDir && fs.existsSync(path.join(opts.zoteroDataDir, "storage"))) {
    await progress(`Looking for PDFs in local Zotero storage first (${opts.zoteroDataDir})`);
  } else if (opts.local || opts.zoteroDataDir) {
    await progress(`No Zotero storage folder at ${opts.zoteroDataDir ?? "~/Zotero"} (set ZOTERO_DATA_DIR): every PDF is downloaded`);
  }

  /**
   * Get the attachment's PDF: copied to `dest` from local Zotero storage when it is there, else downloaded
   * to `downloadDest` (default `dest`).
   */
  const fetchPdf = async (
    pdfKey: string,
    dest: string,
    downloadDest = dest
  ): Promise<{ ok: true; local: boolean } | { ok: false; reason: string }> => {
    const local = opts.zoteroDataDir ? findLocalZoteroPdf(pdfKey, opts.zoteroDataDir) : null;
    if (local) {
      // A local copy that differs from the file in Zotero's cloud is stale (not yet synced): download instead.
      const md5 = lib.attachmentByKey.get(pdfKey)?.data.md5;
      if (!md5 || crypto.createHash("md5").update(fs.readFileSync(local)).digest("hex") === md5) {
        ensureDir(path.dirname(dest));
        fs.copyFileSync(local, dest);
        result.pdfs_local++;
        process.stderr.write(`[ingest] local Zotero hit ${pdfKey}: ${local}\n`);
        return { ok: true, local: true };
      }
      process.stderr.write(`[ingest] local Zotero copy of ${pdfKey} differs from Zotero's cloud copy: downloading\n`);
    }
    const dl = await downloadZoteroPdf(userId, pdfKey, downloadDest);
    return dl.ok ? { ok: true, local: false } : dl;
  };

  // Items --time-budget-min left for the next run (not deferred, not failed).
  const leftover: Array<{ kind: "paper" | "screening"; id: string }> = [];
  const outOfTime = () => {
    if (budgetLeftMs() > 0) return false;
    if (!result.stopped_by_time_budget) process.stderr.write(`[ingest] the ${timeBudgetMin} minute time budget is used up: the rest waits for the next run\n`);
    result.stopped_by_time_budget = true;
    return true;
  };
  for (let b = 0; b < result.batches_total; b++) {
    const batchIds = queue.slice(b * batchSize, (b + 1) * batchSize).map((w) => ({ kind: w.kind, id: w.id }));
    if (outOfTime()) {
      for (const w of queue.slice(b * batchSize)) leftover.push({ kind: w.kind, id: w.id });
      break;
    }
    const leftoverBefore = leftover.length;
    // Work on fresh copies: a `--push` between batches goes through the files, and so must every change.
    papers = loadPapers();
    screening = loadScreeningLog();
    const paperById = new Map(papers.map((p) => [p.id, p]));
    const recById = new Map(screening.map((s) => [s.id, s]));
    const label = `Batch ${b + 1} of ${result.batches_total}`;
    await progress(`${label}: downloading PDFs from Zotero (${done} of ${queue.length} items done)`, { done, total: queue.length });

    // Papers and screening records are converted separately: papers in full, records on the fast path.
    const inDir = path.join(workDir, "in");
    const outDir = path.join(workDir, "out");
    const screenInDir = path.join(workDir, "in-screening");
    const screenOutDir = path.join(workDir, "out-screening");
    fs.rmSync(workDir, { recursive: true, force: true });
    for (const d of [inDir, outDir, screenInDir, screenOutDir]) ensureDir(d);

    const fail = (w: { kind: "paper" | "screening"; id: string }, title: string, reason: string) => {
      result.failures.push({ id: w.id, kind: w.kind, title, reason });
      if (w.kind === "screening") result.screening.push({ id: w.id, title, outcome: "failed" });
      process.stderr.write(`[ingest] ${w.kind} ${w.id}: ${reason}\n`);
    };
    let recordsChanged = false;
    /** Leave the item for a local run: in the result, and on the paper or record so that capped runs skip it. */
    const defer = (
      w: { kind: "paper" | "screening"; id: string },
      title: string,
      info: { pages?: number; size_mb?: number },
      reason: string,
      pdfKey: string | undefined
    ) => {
      result.deferred_local.push({ id: w.id, kind: w.kind, title, ...info, reason });
      const target = w.kind === "paper" ? paperById.get(w.id) : recById.get(w.id);
      if (target && pdfKey) {
        const at = new Date().toISOString();
        const marker: IngestDeferral = { reason, zotero_pdf_key: pdfKey, at };
        if (info.pages !== undefined) marker.pages = info.pages;
        if (info.size_mb !== undefined) marker.size_mb = info.size_mb;
        target.ingest_deferred = marker;
        if (w.kind === "paper") (target as Paper).updated_at = at;
        else recordsChanged = true;
      }
      process.stderr.write(`[ingest] ${w.kind} ${w.id}: deferred to a local run (${reason})\n`);
    };
    const sizeMb = (file: string) => fs.statSync(file).size / (1024 * 1024);
    const roundMb = (mb: number) => Math.round(mb * 100) / 100;
    /** The reason a PDF is over --max-pdf-mb, or undefined. */
    const tooLarge = (mb: number) =>
      opts.maxPdfMb && opts.maxPdfMb > 0 && mb > opts.maxPdfMb ? `the PDF is ${roundMb(mb)} MB, over the ${opts.maxPdfMb} MB limit for this run` : undefined;
    const now = () => new Date().toISOString();
    const fullAbstracts = new Map<string, string>();
    const convert: Array<{
      kind: "paper" | "screening";
      id: string;
      stem: string;
      pdfKey: string;
      size_mb?: number;
      filename?: string;
      prevFilename?: string;
    }> = [];
    const convertedPapers: string[] = [];
    const touchedRecords: string[] = [];
    const setAbstract = (s: ScreeningDecision, text: string, source: "zotero" | "pdf" | "pdf_excerpt") => {
      const abstract = text.slice(0, MAX_STORED_ABSTRACT);
      s.abstract = abstract;
      s.abstract_source = source;
      s.abstract_match = "zotero";
      delete s.ingest_deferred;
      fullAbstracts.set(s.id, abstract);
      result.abstracts_recovered[source]++;
      touchedRecords.push(s.id);
    };

    for (const w of batchIds) {
      if (outOfTime()) {
        leftover.push(w);
        continue;
      }
      if (w.kind === "screening") {
        const s = recById.get(w.id);
        const orig = queue.find((q) => q.kind === "screening" && q.id === w.id) as Extract<Work, { kind: "screening" }>;
        if (!s || !isMissingAbstract(s)) continue; // settled since the list was made
        if (orig.zoteroAbstract) {
          setAbstract(s, orig.zoteroAbstract, "zotero");
          continue;
        }
        const stem = safeStem(s.id);
        const dl = await fetchPdf(orig.pdfKey!, path.join(screenInDir, `${stem}.pdf`));
        if (!dl.ok) {
          fail(w, s.title, dl.reason);
          continue;
        }
        result.pdfs_pulled++;
        // Only the first pages are converted, so only the file size can make a record too heavy for this run.
        const pdfFile = path.join(screenInDir, `${stem}.pdf`);
        const mb = sizeMb(pdfFile);
        const big = tooLarge(mb);
        if (big) {
          fs.rmSync(pdfFile, { force: true });
          defer(w, s.title, { size_mb: roundMb(mb) }, big, orig.pdfKey);
          continue;
        }
        convert.push({ kind: "screening", id: s.id, stem, pdfKey: orig.pdfKey!, size_mb: roundMb(mb) });
      } else {
        const p = paperById.get(w.id);
        if (!p || hasMarkdownOnDisk(p) || !p.zotero_pdf_key) continue;
        const filename = pdfFilenameFor(p);
        const stem = filename.replace(/\.pdf$/i, "");
        // Markdown left by a run that was cut short after converting: link it, no download needed.
        if (fs.existsSync(path.join(mdDir, `${stem}.md`))) {
          p.pdf_filename = filename;
          delete p.ingest_deferred;
          linkMarkdown(p, `${stem}.md`, now());
          convertedPapers.push(p.id);
          continue;
        }
        const pdfPath = path.join(pdfDir, filename);
        if (fs.existsSync(pdfPath)) {
          fs.copyFileSync(pdfPath, path.join(inDir, filename));
        } else {
          // A local Zotero copy goes straight to the converter; a download is also kept in pdf/.
          const dl = await fetchPdf(p.zotero_pdf_key, path.join(inDir, filename), pdfPath);
          if (!dl.ok) {
            fail(w, p.title, dl.reason);
            continue;
          }
          result.pdfs_pulled++;
          if (!dl.local) {
            fs.copyFileSync(pdfPath, path.join(inDir, filename));
            await sleep(200);
          }
        }
        // Measure the copy in inDir: a local Zotero copy never lands in pdf/. The converter reads the whole
        // of inDir, so a deferred PDF must be taken out of it.
        const inPdf = path.join(inDir, filename);
        const mb = sizeMb(inPdf);
        const big = tooLarge(mb);
        if (big) {
          fs.rmSync(inPdf, { force: true });
          defer(w, p.title, { size_mb: roundMb(mb) }, big, p.zotero_pdf_key);
          continue;
        }
        // A local Zotero copy is already in inDir; a download or an earlier copy in pdf/ is too by now.
        // pdf_filename is set below, once the page cap has had its say.
        convert.push({ kind: "paper", id: p.id, stem, pdfKey: p.zotero_pdf_key, size_mb: roundMb(mb), filename });
      }
    }

    // Full conversions over --max-pdf-pages are left for a local run (one quick page count for the batch).
    if (opts.maxPdfPages && opts.maxPdfPages > 0) {
      const paperItems = convert.filter((c) => c.kind === "paper");
      const pages = await countPdfPages(paperItems.map((c) => path.join(inDir, `${c.stem}.pdf`)));
      paperItems.forEach((c, i) => {
        const n = pages[i];
        if (n === undefined || n <= opts.maxPdfPages!) return;
        fs.rmSync(path.join(inDir, `${c.stem}.pdf`), { force: true });
        convert.splice(convert.indexOf(c), 1);
        defer(c, paperById.get(c.id)!.title, { pages: n, size_mb: c.size_mb }, `the PDF has ${n} pages, over the ${opts.maxPdfPages} page limit for this run`, c.pdfKey);
      });
    }
    for (const c of convert) {
      if (c.kind !== "paper" || !c.filename) continue;
      const p = paperById.get(c.id)!;
      c.prevFilename = p.pdf_filename;
      p.pdf_filename = c.filename;
    }

    if (convert.length) {
      await progress(`${label}: converting ${convert.length} PDF${convert.length === 1 ? "" : "s"} to Markdown (${done} of ${queue.length} items done)`, {
        done,
        total: queue.length,
      });
      // Catalogue papers get the full conversion (figures, tables, references) that is kept in `_markdown/`.
      // A screening record's Markdown is only read for its abstract and then thrown away, so only its first
      // pages are converted, without figure OCR (scanned pages are still OCR'd), under a tighter time limit.
      const reasons = new Map<string, string>();
      // Deferred for a timeout, or left for the next run by the time budget: neither converted nor failed.
      const setAside = new Set<(typeof convert)[number]>();
      const envConverter = process.env.LIT_PDF_CONVERTER?.trim();
      const litCfg = loadLitConfig(PATHS.repoRoot);
      const selectedKind = litCfg.pdf?.converter ?? "builtin-ts";
      const useInProcessConverter =
        !envConverter &&
        (selectedKind === "builtin-ts" ||
          (selectedKind === "command" && Boolean(litCfg.pdf?.command && /\{(?:input|pdf|output|out_?dir)\}/i.test(litCfg.pdf.command))));

      if (useInProcessConverter) {
        const converter = getPdfConverter(litCfg);
        for (const c of convert) {
          if (outOfTime()) {
            setAside.add(c);
            leftover.push(c);
            continue;
          }
          const srcPdf = path.join(c.kind === "paper" ? inDir : screenInDir, `${c.stem}.pdf`);
          const dstMd = path.join(c.kind === "paper" ? outDir : screenOutDir, `${c.stem}.md`);
          const title = c.kind === "paper" ? paperById.get(c.id)!.title : recById.get(c.id)!.title;
          try {
            const md = await converter.convertToMarkdown(
              srcPdf,
              c.kind === "paper" ? { title } : { maxPages: 5, noFigureOcr: true, title }
            );
            fs.writeFileSync(dstMd, md, "utf8");
            process.stderr.write(`  [convert] converted ${c.stem}.pdf -> ${c.stem}.md (${converter.name})\n`);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            reasons.set(c.stem, `PDF conversion failed: ${msg.slice(0, 300)}`);
            process.stderr.write(`  [convert] FAILED ${c.stem}.pdf: ${msg}\n`);
          }
        }
      } else if (!onePerProcess) {
        const paperStems = convert.filter((c) => c.kind === "paper").map((c) => c.stem);
        const screenStems = convert.filter((c) => c.kind === "screening").map((c) => c.stem);
        if (paperStems.length) for (const [k, v] of convertBatch(inDir, outDir, paperStems, workerArgs).reasons) reasons.set(k, v);
        if (screenStems.length) {
          const r = convertBatch(screenInDir, screenOutDir, screenStems, [...SCREENING_CONVERT_ARGS, ...workerArgs], (3 + screenStems.length) * 60_000);
          for (const [k, v] of r.reasons) reasons.set(k, v);
        }
      } else {
        // One PDF per process: a paper gets --convert-timeout-min (else the old 19 minutes for one PDF), a
        // record's fast path its usual 4 minutes or less, and neither more than the time budget has left.
        for (const c of convert) {
          const limitMin = c.kind === "paper" ? (convertTimeoutMin ?? 19) : Math.min(4, convertTimeoutMin ?? 4);
          const limitMs = limitMin * 60_000;
          const timeoutMs = Math.min(limitMs, budgetLeftMs());
          if (outOfTime()) {
            setAside.add(c);
            leftover.push(c);
            continue;
          }
          const [dir, out, extra] = c.kind === "paper" ? [inDir, outDir, []] : [screenInDir, screenOutDir, SCREENING_CONVERT_ARGS];
          const r = convertBatch(path.join(dir, `${c.stem}.pdf`), out, [c.stem], extra, timeoutMs);
          if (r.timedOut && !fs.existsSync(path.join(out, `${c.stem}.md`))) {
            setAside.add(c);
            const title = c.kind === "paper" ? paperById.get(c.id)!.title : recById.get(c.id)!.title;
            if (timeoutMs < limitMs) {
              // Cut short by the run's budget, not by its own limit: tried again next run.
              leftover.push(c);
              process.stderr.write(`[ingest] ${c.kind} ${c.id}: conversion stopped by the time budget, left for the next run\n`);
            } else {
              defer(c, title, { size_mb: c.size_mb }, `the PDF conversion timed out after ${limitMin} min in this run`, c.pdfKey);
            }
            continue;
          }
          for (const [k, v] of r.reasons) reasons.set(k, v);
        }
      }
      for (const c of convert) {
        const mdPath = path.join(c.kind === "paper" ? outDir : screenOutDir, `${c.stem}.md`);
        const title = c.kind === "paper" ? paperById.get(c.id)!.title : recById.get(c.id)!.title;
        if (setAside.has(c)) {
          if (c.kind === "paper") {
            const p = paperById.get(c.id)!;
            if (c.prevFilename === undefined) delete p.pdf_filename;
            else p.pdf_filename = c.prevFilename;
          }
          continue;
        }
        if (!fs.existsSync(mdPath)) {
          fail(c, title, reasons.get(c.stem) ?? "PDF conversion produced no Markdown");
          continue;
        }
        result.pdfs_converted++;
        if (c.kind === "paper") {
          const p = paperById.get(c.id)!;
          ensureDir(mdDir);
          fs.copyFileSync(mdPath, path.join(mdDir, `${c.stem}.md`));
          delete p.ingest_deferred;
          linkMarkdown(p, `${c.stem}.md`, now());
          convertedPapers.push(p.id);
        } else {
          const s = recById.get(c.id)!;
          const found = extractAbstractFromMarkdown(fs.readFileSync(mdPath, "utf8"));
          if (!found || !hasUsableAbstract(found.text)) {
            fail(c, s.title, "The PDF was converted but holds too little readable text to screen on (a scan without a text layer?)");
            continue;
          }
          setAbstract(s, found.text, found.source);
        }
      }
    }

    // Save, then let the abstract policy re-screen the records that now have an abstract.
    result.papers_converted.push(...convertedPapers);
    savePapers(papers);
    if (touchedRecords.length) {
      const hitsByRun = loadSearchRunHits();
      applyAbstractPolicy(screening, hitsByRun, papers, fullAbstracts);
      for (const id of touchedRecords) {
        const s = recById.get(id)!;
        const outcome = s.decision === "maybe" ? "candidate" : s.decision === "exclude" ? "excluded" : "failed";
        result.records_rescreened++;
        if (outcome === "candidate") result.became_candidates++;
        else if (outcome === "excluded") result.excluded++;
        result.screening.push({ id, title: s.title, outcome, abstract_source: s.abstract_source });
      }
      saveScreeningLog(screening);
      saveSearchRunHits(hitsByRun);
    } else if (recordsChanged) {
      saveScreeningLog(screening);
    }
    rebuildSqliteIndex();
    llmEnrichmentHook(convertedPapers);

    done += batchIds.length - (leftover.length - leftoverBefore);
    result.batches_done = b + 1;
    writeResult();
    if (opts.push && batchPush) {
      await progress(`${label}: saving to the database (${done} of ${queue.length} items done)`, { done, total: queue.length });
      await runDbPush({});
    }
    if (opts.gitCommit && batchPush) {
      const committed = await commitBatch(
        `Zotero import: batch ${b + 1} of ${result.batches_total} (${convertedPapers.length} converted, ${touchedRecords.length} abstracts recovered)`
      );
      process.stderr.write(`[ingest] ${label}: ${committed ? "committed and pushed" : "nothing to commit"}\n`);
    }
    const deferred = result.deferred_local.length ? `, ${result.deferred_local.length} deferred to a local run` : "";
    await progress(`${label} done: ${done} of ${queue.length} items processed, ${result.failures.length} failed${deferred}`, { done, total: queue.length });
  }

  if (leftover.length) {
    result.remaining.papers += leftover.filter((w) => w.kind === "paper").length;
    result.remaining.screening += leftover.filter((w) => w.kind === "screening").length;
  }
  fs.rmSync(workDir, { recursive: true, force: true });
  result.finished_at = new Date().toISOString();
  writeResult();
  return result;
}
