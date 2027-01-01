import type { PaperNode } from "../types";
import { syncPasscodeHeaders } from "./syncAuth";
import type { ZoteroJob } from "./zoteroJobs";

/** What Zotero holds for one paper (single paper check), or a summary of the library sweep. */
export interface ZoteroCheckResult {
  found: boolean;
  hasPdf?: boolean;
  /** The PDF's file is in Zotero's cloud storage, so the import worker can download it. */
  pdfSyncedToCloud?: boolean;
  globalCheck?: boolean;
  libraryVersion?: number;
  itemsScanned?: number;
  newlyLinked?: number;
  zoteroItemKey?: string | null;
  zoteroPdfKey?: string | null;
  pdfFilename?: string | null;
  title?: string | null;
  doi?: string | null;
  abstract?: string | null;
  venue?: string | null;
}

export interface ZoteroResyncResponse {
  ok: boolean;
  passcodeRequired?: boolean;
  staticFallback?: boolean;
  error?: string;
  zotero?: ZoteroCheckResult;
  databaseConfigured?: boolean;
  /** The deployment can start the import workflow (GITHUB_DISPATCH_TOKEN is set). */
  githubConfigured?: boolean;
  workflowUrl?: string;
  /** Zotero fields were written to the database for `updatedIds`. */
  saved?: boolean;
  updatedIds?: string[];
  /** Catalogue papers whose PDF is attached in Zotero but not uploaded to its cloud yet. */
  notUploaded?: string[];
  missingAbstracts?: { matched: number; ready: number; noPdf: number; notUploaded: number };
  toIngest?: { papers: number; screening: number };
  /** Library resync: only what changed in Zotero since the last sync was read. */
  incremental?: boolean;
  sinceVersion?: number | null;
  /** The delta was too large to read in time: a job was queued for the worker to read it. */
  readIncomplete?: boolean;
  /** Items the last finished import job left for the next run (a job is queued for them). */
  leftover?: { jobId: string; papers: number; screening: number } | null;
  /** PDFs with no parent item in Zotero, new since the last sync: the worker finds out what they are. */
  strays?: number;
  /** The import job: the one just queued, or the one that was already queued or running. */
  job?: ZoteroJob | null;
  jobExisting?: boolean;
  jobError?: string | null;
  /** Single paper check: the paper already has its Markdown. */
  converted?: boolean;
}

/**
 * Ask the server to resync with Zotero: the whole library, or one paper. The server writes what it
 * finds to the database and queues an import job when there is something to pull and convert.
 */
export async function triggerZoteroResync(
  paper?: Pick<PaperNode, "id" | "title" | "doi" | "zotero_item_key"> &
    Partial<Pick<PaperNode, "authors" | "year" | "arxiv_id" | "zotero_link_inherited">>,
  passcodeOverride?: string
): Promise<ZoteroResyncResponse> {
  try {
    const res = await fetch("/api/zotero-resync", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...syncPasscodeHeaders(passcodeOverride),
      },
      body: JSON.stringify(
        paper
          ? {
              paperId: paper.id,
              title: paper.title,
              doi: paper.doi,
              // Only the record's own link: one taken from another record of the work is for Zotero to confirm.
              zoteroItemKey: paper.zotero_link_inherited ? undefined : paper.zotero_item_key,
              // Author, year and arXiv ID let the server match shorthand titles to the right Zotero item.
              authors: paper.authors,
              year: paper.year,
              arxivId: paper.arxiv_id,
              triggerImport: true,
            }
          : { triggerImport: true }
      ),
    });

    const contentType = res.headers.get("content-type") || "";
    if (!contentType.includes("application/json")) {
      return {
        ok: false,
        staticFallback: true,
        error: "Resync needs the live /api/zotero-resync endpoint, which only exists on the Vercel deployment (this is a static preview).",
      };
    }

    const data = (await res.json()) as ZoteroResyncResponse;
    if (res.status === 401 && data.passcodeRequired) {
      return { ok: false, passcodeRequired: true, error: data.error };
    }
    if (!res.ok) {
      return { ok: false, error: data.error || `HTTP ${res.status}` };
    }
    return data;
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** One or two plain sentences saying what a whole library resync actually did. */
export function describeLibraryResync(res: ZoteroResyncResponse): string {
  const parts: string[] = [];
  const scanned = res.zotero?.itemsScanned;
  const updated = res.updatedIds?.length ?? 0;
  if (res.readIncomplete) {
    parts.push("Too many Zotero changes since the last sync to read here: the import worker reads them instead.");
    if (res.jobError) parts.push(res.jobError);
    else if (res.job) parts.push(res.jobExisting ? `An import job is already ${res.job.status}; it reads them.` : "Import job queued.");
    return parts.join(" ");
  }
  const what = res.incremental
    ? `Read the Zotero changes since the last sync (${plural(scanned ?? 0, "item")})`
    : `Checked ${scanned === undefined ? "your" : scanned.toLocaleString()} Zotero item${scanned === 1 ? "" : "s"}`;
  parts.push(
    `${what}: ${
      res.databaseConfigured === false
        ? "no database is configured on this deployment, so nothing was saved"
        : updated
          ? `Zotero status saved for ${plural(updated, "paper")}`
          : "no catalogue paper changed"
    }.`
  );
  const ma = res.missingAbstracts;
  if (ma?.matched) {
    const waiting = [ma.noPdf ? `${ma.noPdf} without a PDF` : "", ma.notUploaded ? `${ma.notUploaded} not uploaded yet` : ""].filter(Boolean).join(", ");
    parts.push(`Found ${plural(ma.matched, "missing abstract record")} in Zotero (${ma.ready} ready to import${waiting ? `, ${waiting}` : ""}).`);
  }
  if (res.notUploaded?.length) {
    parts.push(
      `${plural(res.notUploaded.length, "PDF is", "PDFs are")} attached in Zotero but not yet uploaded to its cloud: let Zotero desktop finish syncing, then resync.`
    );
  }
  const papers = res.toIngest?.papers ?? 0;
  const screening = res.toIngest?.screening ?? 0;
  if (res.strays) parts.push(`Found ${plural(res.strays, "PDF")} with no entry in Zotero: the import job finds out what ${res.strays === 1 ? "it is" : "they are"}.`);
  if (res.jobError) parts.push(res.jobError);
  else if (res.job && res.jobExisting) parts.push(`An import job is already ${res.job.status}, so a second one was not started.`);
  else if (res.job && !papers && !screening && res.leftover) {
    parts.push(`Import job queued for the ${plural(res.leftover.papers + res.leftover.screening, "item")} the last run left.`);
  } else if (res.job && !papers && !screening) parts.push("Import job queued.");
  else if (res.job) parts.push(`Import job queued: ${plural(papers, "PDF")} to convert${screening ? `, ${plural(screening, "abstract")} to recover` : ""}.`);
  else if (!papers && !screening) parts.push("Nothing to import.");
  return parts.join(" ");
}
