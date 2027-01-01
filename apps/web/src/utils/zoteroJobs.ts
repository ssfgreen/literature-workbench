import type { MissingAbstractRecord, PaperNode } from "../types";
import { getJson, isActiveJob, useJobs, type Job } from "./jobs";

// The Zotero import job as the viewer sees it (the polling is shared with the other job types: see
// jobs.ts). Also the live Zotero state of the catalogue papers (/api/zotero-state), laid over the
// static graph.json snapshot.

export interface JobFailure {
  id: string;
  kind: "paper" | "screening";
  title: string;
  reason: string;
}

export interface JobDeferred {
  id: string;
  kind: "paper" | "screening";
  title: string;
  pages?: number;
  size_mb?: number;
  reason: string;
}

/** The worker's report (`lit zotero ingest`), stored as the job's result when it finishes. */
export interface ImportResult {
  outstanding?: { papers: number; screening: number };
  pdfs_pulled?: number;
  pdfs_converted?: number;
  papers_converted?: string[];
  abstracts_recovered?: { pdf: number; pdf_excerpt: number; zotero: number };
  records_rescreened?: number;
  became_candidates?: number;
  excluded?: number;
  screening?: Array<{ id: string; title: string; outcome: "candidate" | "excluded" | "failed"; abstract_source?: string }>;
  not_ready?: Array<{ id: string; kind: "paper" | "screening"; title: string; state: "pdf_not_uploaded" | "no_pdf" }>;
  failures?: JobFailure[];
  /** PDFs over the cloud run's page or size cap: not converted and not failed, left for a local run (`lit queue`). */
  deferred_local?: JobDeferred[];
  remaining?: { papers: number; screening: number };
  /** Zotero items not in the catalogue that `lit zotero sync` sent to Screening in this run. */
  zotero_screening?: {
    queued: number;
    queued_missing_abstract: number;
    linked_existing: number;
    reopened: number;
  } | null;
}

export interface ImportPayload {
  source?: string;
  counts?: { papers: number; screening: number };
  papers?: Array<{ id: string; title: string }>;
  screening?: Array<{ id: string; title?: string; zotero_item_key: string; zotero_pdf_key?: string | null; pdf_uploaded?: boolean; has_abstract?: boolean }>;
  not_uploaded?: string[];
}

export type ZoteroJob = Job<ImportPayload, ImportResult>;

export { isActiveJob };

export interface ZoteroJobsState {
  /** false on a static preview or a deployment without a database: there are no jobs to show. */
  available: boolean;
  /** The most recent Zotero import job, whatever its state. */
  latest: ZoteroJob | null;
  /** Fetch now (after a resync has queued a job). An optional job is shown at once, before the fetch returns. */
  refresh: (optimistic?: ZoteroJob | null) => void;
}

/**
 * The latest Zotero import job, kept fresh (see `useJobs`). `onSettled` runs when a job that was
 * active is seen to have finished.
 */
export function useZoteroJobs(onSettled?: (job: ZoteroJob) => void): ZoteroJobsState {
  const { available, jobs, refresh } = useJobs<ZoteroJob>("zotero_import", 1, onSettled);
  return { available, latest: jobs[0] ?? null, refresh };
}

/** The Zotero fields of one paper as the database holds them now. */
export interface LiveZotero {
  zotero_status: "in_zotero_pdf" | "in_zotero_no_pdf" | "not_in_zotero";
  zotero_item_key: string | null;
  zotero_pdf_key: string | null;
  zotero_pdf_synced: false | null;
  markdown_path: string | null;
}

/** Papers whose database row changed after graph.json was generated, keyed by id. Empty on a static preview. */
export async function fetchLiveZotero(since: string): Promise<Record<string, LiveZotero>> {
  const data = await getJson<{ ok: boolean; papers?: Array<LiveZotero & { id: string }> }>(`/api/zotero-state?since=${encodeURIComponent(since)}`);
  const out: Record<string, LiveZotero> = {};
  for (const { id, ...rest } of data?.papers ?? []) out[id] = rest;
  return out;
}

/** Recompute pipeline stage for catalogued works (3..7) when live Zotero/markdown fields change. */
export function syncStageWithZotero(n: PaperNode): PaperNode {
  if (n.stage === undefined || n.stage < 3) return n;
  const nextStage = n.markdown_path ? Math.max(n.stage, 5) : n.zotero_status === "in_zotero_pdf" ? 4 : 3;
  return nextStage === n.stage ? n : { ...n, stage: nextStage };
}

/** Lay the live Zotero fields over a node from the snapshot. */
export function applyLiveZotero(n: PaperNode, live: LiveZotero | undefined): PaperNode {
  if (!live) return n;
  return syncStageWithZotero({
    ...n,
    zotero_status: live.zotero_status,
    zotero_item_key: live.zotero_item_key ?? undefined,
    zotero_pdf_key: live.zotero_pdf_key ?? undefined,
    zotero_pdf_synced: live.zotero_pdf_synced,
    markdown_path: live.markdown_path ?? n.markdown_path,
  });
}

export type IngestionFilter = "all" | "no_pdf" | "awaiting_ingest" | "not_ingested" | "ingested";

export const VALID_INGESTION_FILTERS = new Set<IngestionFilter>([
  "all",
  "no_pdf",
  "awaiting_ingest",
  "not_ingested",
  "ingested",
]);

/**
 * Whether a node matches the graph's Zotero PDF / ingestion filter.
 * Mirrors `zoteroStateOfPaper`: once a work has `markdown_path`, it counts as ingested.
 */
export function matchesIngestionFilter(
  n: Pick<PaperNode, "markdown_path" | "zotero_status">,
  filter: IngestionFilter
): boolean {
  if (filter === "all") return true;
  const ingested = Boolean(n.markdown_path);
  if (filter === "ingested") return ingested;
  if (filter === "not_ingested") return !ingested;
  if (filter === "awaiting_ingest") return !ingested && n.zotero_status === "in_zotero_pdf";
  return !ingested && n.zotero_status !== "in_zotero_pdf";
}

// ---------------------------------------------------------------------------------------------
// One honest state per work
// ---------------------------------------------------------------------------------------------

export type ZoteroStateKey = "converted" | "failed" | "importing" | "queued" | "not_uploaded" | "ready" | "no_pdf" | "not_in_zotero" | "screened";

export interface ZoteroState {
  key: ZoteroStateKey;
  label: string;
  /** Longer explanation, for the tooltip. */
  detail: string;
}

const NOT_UPLOADED_DETAIL =
  "The PDF is attached in Zotero, but its file has not been uploaded to Zotero's cloud storage yet. Let Zotero desktop finish syncing, then click Resync Zotero.";

/** Where a catalogue paper stands between Zotero and the converted Markdown. */
export function zoteroStateOfPaper(n: PaperNode, job: ZoteroJob | null): ZoteroState {
  if (n.markdown_path) return { key: "converted", label: "Converted", detail: `The full text is held as ${n.markdown_path}.` };
  if (n.zotero_status === "in_zotero_pdf") {
    if (n.zotero_pdf_synced === false) return { key: "not_uploaded", label: "PDF not uploaded yet", detail: NOT_UPLOADED_DETAIL };
    if (job && isActiveJob(job) && !job.stale) {
      // A job without a list (started from GitHub) takes everything that is outstanding.
      const listed = job.payload?.papers ? job.payload.papers.some((p) => p.id === n.id) : true;
      if (listed) {
        return job.status === "running"
          ? { key: "importing", label: "Importing", detail: "The import job is running: this PDF is being pulled from Zotero and converted." }
          : { key: "queued", label: "Queued for import", detail: "An import job is queued: this PDF will be pulled from Zotero and converted." };
      }
    }
    const failure = job && !isActiveJob(job) ? job.result?.failures?.find((f) => f.kind === "paper" && f.id === n.id) : undefined;
    if (failure) return { key: "failed", label: "Import failed", detail: `The last import could not process this paper: ${failure.reason}` };
    return { key: "ready", label: "PDF in Zotero", detail: "The PDF is in Zotero's cloud and not converted yet. Click Resync Zotero to queue the import." };
  }
  if (n.zotero_status === "in_zotero_no_pdf") {
    return { key: "no_pdf", label: "In Zotero, no PDF", detail: "The item is in Zotero but has no PDF attached. Attach the PDF in Zotero, let it sync, then click Resync Zotero." };
  }
  // Linked through another record of the same work (core inheritZoteroLinks): it is in Zotero, and this
  // record has not been linked to the item yet. Never "Not in Zotero" beside an Open in Zotero link.
  if (n.zotero_link_inherited && n.zotero_item_key) {
    return { key: "no_pdf", label: "In Zotero (another record)", detail: "Another record of this work is linked to a Zotero item. Click Resync Zotero to link this one to it." };
  }
  return { key: "not_in_zotero", label: "Not in Zotero", detail: "No matching item in your Zotero library. Save it with Zotero Connector, then click Resync Zotero." };
}

/** The same for a record on the missing abstract list. null when Zotero knows nothing about it yet. */
export function zoteroStateOfMissing(r: MissingAbstractRecord, job: ZoteroJob | null): ZoteroState | null {
  if (job) {
    const done = !isActiveJob(job) ? job.result?.screening?.find((s) => s.id === r.id) : undefined;
    if (done?.outcome === "candidate" || done?.outcome === "excluded") {
      const from = done.abstract_source === "pdf_excerpt" ? "an excerpt of the PDF" : done.abstract_source === "zotero" ? "the Zotero item's abstract" : "the abstract in the PDF";
      return {
        key: "screened",
        label: done.outcome === "candidate" ? "Now in Screening" : "Screened: excluded",
        detail: `The last import screened this record on ${from}. It leaves this list when the viewer has redeployed.`,
      };
    }
    const failure = !isActiveJob(job) ? job.result?.failures?.find((f) => f.kind === "screening" && f.id === r.id) : undefined;
    if (failure) return { key: "failed", label: "Import failed", detail: `The last import could not process this record: ${failure.reason}` };
    const link = job.payload?.screening?.find((s) => s.id === r.id);
    if (link && isActiveJob(job) && !job.stale) {
      if (link.pdf_uploaded || link.has_abstract) {
        return job.status === "running"
          ? { key: "importing", label: "Importing", detail: "The import job is running: the abstract is being recovered and the record screened." }
          : { key: "queued", label: "Queued for import", detail: "Found in Zotero. An import job is queued to recover the abstract and screen the record." };
      }
      return link.zotero_pdf_key
        ? { key: "not_uploaded", label: "PDF not uploaded yet", detail: NOT_UPLOADED_DETAIL }
        : { key: "no_pdf", label: "In Zotero, no PDF", detail: "Found in Zotero, but the item has no PDF and no abstract. Attach the PDF, let Zotero sync, then click Resync Zotero." };
    }
    const waiting = job.result?.not_ready?.find((x) => x.kind === "screening" && x.id === r.id);
    if (waiting?.state === "pdf_not_uploaded") return { key: "not_uploaded", label: "PDF not uploaded yet", detail: NOT_UPLOADED_DETAIL };
  }
  if (r.zotero_state === "pdf_not_uploaded") return { key: "not_uploaded", label: "PDF not uploaded yet", detail: NOT_UPLOADED_DETAIL };
  if (r.zotero_state === "no_pdf") {
    return { key: "no_pdf", label: "In Zotero, no PDF", detail: "Found in Zotero, but the item has no PDF and no abstract. Attach the PDF, let Zotero sync, then click Resync Zotero." };
  }
  if (r.zotero_state === "pdf") return { key: "ready", label: "PDF in Zotero", detail: "Found in Zotero with a PDF. Click Resync Zotero to queue the import." };
  return null;
}

/** Badge colours per state: [text, background, border]. */
export const ZOTERO_STATE_COLORS: Record<ZoteroStateKey, [string, string, string]> = {
  converted: ["#065f46", "#d1fae5", "#a7f3d0"],
  screened: ["#065f46", "#d1fae5", "#a7f3d0"],
  importing: ["#1e40af", "#dbeafe", "#bfdbfe"],
  queued: ["#1e40af", "#eff6ff", "#bfdbfe"],
  ready: ["#065f46", "#ecfdf5", "#a7f3d0"],
  not_uploaded: ["#92400e", "#fef3c7", "#fde68a"],
  failed: ["#991b1b", "#fee2e2", "#fecaca"],
  no_pdf: ["#57534e", "#f5f5f4", "#e7e5e4"],
  not_in_zotero: ["#78716c", "transparent", "#e7e5e4"],
};
