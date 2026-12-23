import { normalizeTitle } from "./config.ts";
import { zoteroItemArxivId, zoteroItemDoi } from "@lit-workbench/core/zoteroItem";
import { loadScreeningLog, loadSearchRunHits, loadSearchRuns, saveScreeningLog, saveSearchRunHits, writeSearchRuns } from "./store.ts";
import { MISSING_ABSTRACT_RATIONALE, cleanAbstract, hasUsableAbstract, hitStatusFor, storedAbstract } from "@lit-workbench/core/abstractPolicy";
import type { ScreeningDecision, SearchRun, SearchRunHit } from "@lit-workbench/core/schema";
import { ZOTERO_LIBRARY_RUN_ID } from "@lit-workbench/core/importDate";
import { formatCreators, parseYear, type ZoteroApiItem } from "./zotero.ts";

// ---------------------------------------------------------------------------
// Items in the owner's Zotero library that are not in the catalogue go to Screening.
//
// `lit zotero sync` hands every Zotero item it could not match to a catalogue work to
// `queueZoteroItemsForScreening`. Each one becomes a screening record (or, when a search already
// found it, the existing record is tied to the Zotero item), so the owner decides on it in the
// viewer's Screening tab like any search result. Include makes it a catalogue work linked to its
// Zotero item (so the next sync converts its PDF); exclude is a human decision and stands, so the
// item never comes back while it stays in Zotero.
//
// The owner saved these on purpose, so they are not put through the keyword pre-screen: a record
// tied to a Zotero item is never auto-excluded (`isZoteroPick`). As everywhere else, relevance is
// only judged with an abstract in hand: an item without one is "needs_abstract" until the Zotero
// import worker recovers it from the PDF.
//
// All of these records hang off one standing PRISMA run (channel hand_import), rebuilt on every
// sync, so `lit prisma run-protocol` (which drops every run) loses nothing that the next sync
// does not put back.
// ---------------------------------------------------------------------------

export const ZOTERO_SCREENING_RUN_ID = ZOTERO_LIBRARY_RUN_ID;
export const ZOTERO_SCREENING_SOURCE = "ZOTERO";

export const ZOTERO_PICK_RATIONALE =
  "In your Zotero library: awaiting your screening decision (not keyword pre-screened, as you saved it yourself).";

/**
 * Item types that are works to screen. Web pages, blog posts, software, datasets, notes and the like
 * stay out of Screening.
 */
const SCHOLARLY_TYPES = new Set([
  "journalArticle",
  "conferencePaper",
  "preprint",
  "book",
  "bookSection",
  "thesis",
  "report",
  "manuscript",
]);

/** Item types that are never a work to screen, even with a DOI (a dataset's or a trial registration's). */
const NEVER_SCREENED_TYPES = new Set(["dataset", "computerProgram", "videoRecording", "podcast", "audioRecording", "note", "attachment", "annotation"]);

/**
 * Whether a Zotero item is a work to screen: a scholarly item type, or any other item (a web page,
 * document or blog post) that carries a DOI or an arXiv ID, which is how a paper saved from a
 * publisher's page or arXiv usually arrives.
 */
export function isScreenableZoteroItem(d: ZoteroApiItem["data"]): boolean {
  if (!d.title?.trim()) return false;
  if (SCHOLARLY_TYPES.has(d.itemType)) return true;
  if (NEVER_SCREENED_TYPES.has(d.itemType)) return false;
  return Boolean(zoteroItemDoi(d) || zoteroItemArxivId(d));
}

/**
 * The title of a paper saved as a web page, without what the site adds to its page title:
 * "Undesigning technology | Proceedings of the SIGCHI Conference ..." or "... on JSTOR".
 */
export function webPageTitle(title: string): string {
  const t = title.replace(/\s+on JSTOR\s*$/i, "").replace(/\s+\|\s+[^|]*$/, "").trim();
  return t.length >= 12 ? t : title.trim();
}

/** A screening record whose work is in the owner's Zotero library: never auto-excluded. */
export function isZoteroPick(s: Pick<ScreeningDecision, "zotero_item_key">): boolean {
  return Boolean(s.zotero_item_key);
}

export interface ZoteroScreeningResult {
  /** Unmatched Zotero items looked at in this sync. */
  considered: number;
  /** New screening records: with an abstract (now in Screening) and without one (on the fetch list). */
  queued: number;
  queued_missing_abstract: number;
  /** Already in the screening log, now tied to their Zotero item. */
  linked_existing: number;
  /** Of those, records the keyword pre-screen had excluded that are back in Screening. */
  reopened: number;
  /** Already in the screening log and already tied to this item: nothing to do. */
  already_queued: number;
  /** Not a work to screen (a web page or blog post with no DOI or arXiv ID, software, ...), or no title. */
  skipped: number;
}

/**
 * Queue Zotero items that matched no catalogue work for the owner's screening. `pdfFor` gives an
 * item's PDF attachment, if any. Writes the screening log, the standing run and its hits.
 */
export function queueZoteroItemsForScreening(
  items: ZoteroApiItem[],
  pdfFor: (itemKey: string) => ZoteroApiItem | undefined,
  opts: { dryRun?: boolean } = {}
): ZoteroScreeningResult {
  const screening = loadScreeningLog();
  const byItemKey = new Map<string, ScreeningDecision>();
  const byDoi = new Map<string, ScreeningDecision>();
  const byArxiv = new Map<string, ScreeningDecision>();
  const byTitle = new Map<string, ScreeningDecision>();
  for (const s of screening) {
    if (s.zotero_item_key) byItemKey.set(s.zotero_item_key, s);
    if (s.doi) byDoi.set(s.doi.toLowerCase(), s);
    if (s.arxiv_id) byArxiv.set(s.arxiv_id.toLowerCase(), s);
    const t = normalizeTitle(s.title);
    if (t.length >= 12 && !byTitle.has(t)) byTitle.set(t, s);
  }

  const today = new Date().toISOString().slice(0, 10);
  const result: ZoteroScreeningResult = {
    considered: items.length,
    queued: 0,
    queued_missing_abstract: 0,
    linked_existing: 0,
    reopened: 0,
    already_queued: 0,
    skipped: 0,
  };

  for (const item of items) {
    const d = item.data;
    if (!d.title || !isScreenableZoteroItem(d)) {
      result.skipped++;
      continue;
    }
    const doi = zoteroItemDoi(d);
    const arxivId = zoteroItemArxivId(d);
    // A web page's title carries the site's name: match and store the work's title.
    const title = SCHOLARLY_TYPES.has(d.itemType) ? d.title : webPageTitle(d.title);
    const pdf = pdfFor(item.key);
    const abstract = cleanAbstract(d.abstractNote);

    const tie = (s: ScreeningDecision) => {
      s.zotero_item_key = item.key;
      if (d.dateAdded) s.zotero_added_at = d.dateAdded;
      if (pdf) {
        s.zotero_pdf_key = pdf.key;
        if (pdf.data.md5) delete s.zotero_pdf_synced;
        else s.zotero_pdf_synced = false;
      }
    };

    if (byItemKey.has(item.key)) {
      // Seen in an earlier sync. Keep its PDF details current; the decision is not touched here.
      tie(byItemKey.get(item.key)!);
      result.already_queued++;
      continue;
    }

    const existing =
      (doi ? byDoi.get(doi.toLowerCase()) : undefined) ||
      (arxivId ? byArxiv.get(arxivId.toLowerCase()) : undefined) ||
      byTitle.get(normalizeTitle(title));
    if (existing && !existing.zotero_item_key) {
      // A search already found it. Tie it to the Zotero item; the owner's decision, if any, stands.
      tie(existing);
      if (!existing.abstract && hasUsableAbstract(abstract)) existing.abstract = storedAbstract(abstract);
      result.linked_existing++;
      if (existing.decided_by !== "human_verified" && existing.decision === "exclude" && !existing.paper_id) {
        // Auto-excluded on keywords, but the owner saved it: back to the owner (or the fetch list).
        existing.decision = hasUsableAbstract(existing.abstract) ? "maybe" : "needs_abstract";
        delete existing.reason;
        existing.rationale = existing.decision === "maybe" ? ZOTERO_PICK_RATIONALE : MISSING_ABSTRACT_RATIONALE;
        existing.date = today;
        result.reopened++;
      }
      byItemKey.set(item.key, existing);
      continue;
    }
    if (existing) {
      // The same work under another Zotero item (a duplicate in the library): one record is enough.
      result.already_queued++;
      continue;
    }

    const usable = hasUsableAbstract(abstract);
    const rec: ScreeningDecision = {
      id: `scr-zotero-${item.key}`,
      title,
      authors: formatCreators(d.creators).slice(0, 6),
      year: parseYear(d.date),
      venue: d.publicationTitle || d.proceedingsTitle || d.bookTitle || undefined,
      doi,
      arxiv_id: arxivId,
      url: d.url || undefined,
      abstract: usable ? storedAbstract(abstract) : undefined,
      ...(usable ? { abstract_source: "zotero" as const, abstract_match: "zotero" as const } : {}),
      source: ZOTERO_SCREENING_SOURCE,
      hit_count: 1,
      run_id: ZOTERO_SCREENING_RUN_ID,
      stage: "title_abstract",
      decision: usable ? "maybe" : "needs_abstract",
      rationale: usable ? ZOTERO_PICK_RATIONALE : MISSING_ABSTRACT_RATIONALE,
      decided_by: "agent_draft",
      date: today,
      zotero_added_at: d.dateAdded || undefined,
    };
    tie(rec);
    screening.push(rec);
    byItemKey.set(item.key, rec);
    if (doi) byDoi.set(doi.toLowerCase(), rec);
    if (arxivId) byArxiv.set(arxivId.toLowerCase(), rec);
    byTitle.set(normalizeTitle(title), rec);
    if (usable) result.queued++;
    else result.queued_missing_abstract++;
  }

  if (!opts.dryRun) {
    saveScreeningLog(screening);
    writeZoteroScreeningRun(screening);
  }
  return result;
}

/**
 * Keep the PDF details of screening records that are already tied to a Zotero item in step with the
 * attachments a sync read (`pdfByParent`: parent item key to its chosen PDF attachment). An
 * incremental sync may see a PDF uploaded to an older item without seeing the item itself, so this
 * goes by `zotero_item_key` alone. Returns the number of records changed (the log is saved if any).
 */
export function updateScreeningZoteroPdfs(pdfByParent: Map<string, ZoteroApiItem>, opts: { dryRun?: boolean } = {}): number {
  if (!pdfByParent.size) return 0;
  const screening = loadScreeningLog();
  let changed = 0;
  for (const s of screening) {
    const pdf = s.zotero_item_key ? pdfByParent.get(s.zotero_item_key) : undefined;
    if (!pdf) continue;
    const synced = Boolean(pdf.data.md5);
    if (s.zotero_pdf_key === pdf.key && (synced ? s.zotero_pdf_synced === undefined : s.zotero_pdf_synced === false)) continue;
    s.zotero_pdf_key = pdf.key;
    if (synced) delete s.zotero_pdf_synced;
    else s.zotero_pdf_synced = false;
    changed++;
  }
  if (changed && !opts.dryRun) saveScreeningLog(screening);
  return changed;
}

/**
 * Build the standing PRISMA run and hit list for screening records created from the Zotero library
 * without touching disk. Returns null when there are no Zotero records and no existing run.
 */
export function buildZoteroScreeningRunAndHits(
  screening: ScreeningDecision[],
  existingRuns: Iterable<SearchRun> = []
): { run: SearchRun; hits: SearchRunHit[] } | null {
  const records = screening.filter((s) => s.run_id === ZOTERO_SCREENING_RUN_ID);
  let had = false;
  for (const r of existingRuns) {
    if (r.id === ZOTERO_SCREENING_RUN_ID) {
      had = true;
      break;
    }
  }
  if (!records.length && !had) return null;

  const hits: SearchRunHit[] = records.map((s, i) => {
    const included = s.decision === "include" && s.paper_id;
    return {
      rank: i + 1,
      status: included ? "in_corpus" : hitStatusFor(s.decision),
      ...(included ? { paper_id: s.paper_id, match_via: "Screened in" } : {}),
      screening_id: s.id,
      source: ZOTERO_SCREENING_SOURCE,
      title: s.title,
      authors: (s.authors ?? []).slice(0, 8),
      year: s.year ?? null,
      venue: s.venue,
      doi: s.doi,
      arxiv_id: s.arxiv_id,
      url: s.url,
      abstract: storedAbstract(s.abstract),
      ...(s.decision === "exclude" && s.reason ? { reason: s.reason } : {}),
      rationale: s.rationale,
    };
  });
  const included = records.filter((s) => s.decision === "include").length;
  const run: SearchRun = {
    id: ZOTERO_SCREENING_RUN_ID,
    date: new Date().toISOString().slice(0, 10),
    channel: "hand_import",
    source: "Zotero library",
    query: "Works in the owner's Zotero library that were not in the catalogue",
    records_returned: records.length,
    duplicates_removed: 0,
    new_records_added: included,
    notes: `Owner's own picks from Zotero, screened by the owner (no keyword pre-screen). ${records.length} records: ${included} included, ${
      records.filter((s) => s.decision === "maybe").length
    } awaiting a decision, ${records.filter((s) => s.decision === "needs_abstract").length} missing an abstract, ${
      records.filter((s) => s.decision === "exclude").length
    } excluded.`,
  };
  return { run, hits };
}

/**
 * Rebuild the standing PRISMA run that holds every screening record created from the Zotero library,
 * with one hit per record mirroring its current decision. Nothing is written when there are none.
 */
export function writeZoteroScreeningRun(screening: ScreeningDecision[] = loadScreeningLog()): void {
  const runs = loadSearchRuns();
  const built = buildZoteroScreeningRunAndHits(screening, runs);
  if (!built) return;
  const hitsByRun = loadSearchRunHits();
  const at = runs.findIndex((r) => r.id === ZOTERO_SCREENING_RUN_ID);
  if (at >= 0) runs[at] = built.run;
  else runs.push(built.run);
  writeSearchRuns(runs);
  hitsByRun[ZOTERO_SCREENING_RUN_ID] = built.hits;
  saveSearchRunHits(hitsByRun);
}

/**
 * Record when the owner added each Zotero item (`dateAdded`) on the screening records tied to it.
 * Every top-level item a sync read is used, so a full sync fills older records too. Returns the
 * number of records changed (the log is saved if any).
 */
export function stampScreeningZoteroAdded(items: ZoteroApiItem[], opts: { dryRun?: boolean } = {}): number {
  const added = new Map(items.filter((z) => z.data.dateAdded).map((z) => [z.key, z.data.dateAdded!]));
  if (!added.size) return 0;
  const screening = loadScreeningLog();
  let changed = 0;
  for (const s of screening) {
    const at = s.zotero_item_key ? added.get(s.zotero_item_key) : undefined;
    if (!at || s.zotero_added_at === at) continue;
    s.zotero_added_at = at;
    changed++;
  }
  if (changed && !opts.dryRun) saveScreeningLog(screening);
  return changed;
}
