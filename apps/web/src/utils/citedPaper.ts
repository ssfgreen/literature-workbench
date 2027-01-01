// The details of a cited paper, from /api/cited-paper by its entry in the reference list. Answers are
// kept while the page is open, so a second tap shows them at once.
import { isSignedOut } from "./signedOut.ts";
import { syncPasscodeHeaders } from "./syncAuth.ts";
import { timeoutSignal } from "./timeoutSignal.ts";

export interface CitedPaperDetails {
  title: string;
  authors: string[];
  year: number | null;
  /** "2024-05-11" or "2024-05", when the source has more than the year. */
  date: string | null;
  venue: string | null;
  doi: string | null;
  url: string | null;
  abstract: string | null;
  source: "library" | "screening" | "crossref" | "openalex" | "arxiv";
  /** The paper's id in the owner's library, when it is there. */
  library_id: string | null;
  zotero_item_key: string | null;
  /** Its PDF in Zotero, when that is known; else it is looked for when the paper is opened. */
  zotero_pdf_key: string | null;
  /** What highlights on its abstract are kept under, in the library or not. */
  highlight_id: string | null;
  /** What `highlight_id` was before the paper came into the library, when that was while this page was open. */
  was_id?: string;
  /** The owner has added it, and it is not in the library yet. */
  adding?: boolean;
  /** And should be by now: it can be sent again. */
  late?: boolean;
  /** Why the step that adds it did not start, when it was asked to just now. */
  lateWhy?: string;
}

export type Lookup = { state: "loading" } | { state: "found"; paper: CitedPaperDetails; /** Not all could be read: what is missing may be there. */ partial?: boolean } | { state: "none" } | { state: "error" };

/** How long an answer is kept: one about a paper outside the library may soon be out of date. */
const KEEP_MS = 5 * 60_000;
const known = new Map<string, { answer: Lookup; until: number }>();
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** The answer's paper, read defensively; only web links are kept. */
export function readDetails(raw: unknown): CitedPaperDetails | null {
  const p = raw as Partial<Record<keyof CitedPaperDetails, unknown>> | null;
  const title = str(p?.title);
  if (!p || !title) return null;
  const url = str(p.url);
  return {
    title,
    authors: Array.isArray(p.authors) ? p.authors.filter((a): a is string => typeof a === "string") : [],
    year: typeof p.year === "number" ? p.year : null,
    date: str(p.date),
    venue: str(p.venue),
    doi: str(p.doi),
    url: url && /^https?:\/\//i.test(url) ? url : null,
    abstract: str(p.abstract),
    source: p.source as CitedPaperDetails["source"],
    library_id: str(p.library_id),
    zotero_item_key: str(p.zotero_item_key),
    zotero_pdf_key: str(p.zotero_pdf_key),
    highlight_id: str(p.highlight_id),
    ...(p.adding === true ? { adding: true } : {}),
    ...(p.late === true ? { late: true } : {}),
  };
}

export async function lookUpReference(text: string, afresh = false): Promise<Lookup> {
  const had = known.get(text);
  if (!afresh && had && Date.now() < had.until) return had.answer;
  try {
    const res = await fetch(`/api/cited-paper?ref=${encodeURIComponent(text)}`, { cache: "no-store", signal: AbortSignal.timeout(40_000) });
    const body = (await res.json()) as { ok?: boolean; found?: boolean; partial?: boolean; paper?: unknown };
    if (!res.ok || !body.ok) return { state: "error" };
    const paper = body.found ? readDetails(body.paper) : null;
    const before = had?.answer.state === "found" ? had.answer.paper : null;
    const was = before?.highlight_id !== paper?.highlight_id ? before?.highlight_id : before?.was_id;
    if (paper && was) paper.was_id = was;
    const answer: Lookup = paper ? { state: "found", paper, ...(body.partial ? { partial: true } : {}) } : { state: "none" };
    if (!body.partial) known.set(text, { answer, until: paper?.library_id && paper.zotero_item_key ? Infinity : Date.now() + KEEP_MS });
    return answer;
  } catch {
    return { state: "error" };
  }
}

/** The paper once the library has it (or it is not being added any more), for one being added; null while nothing has changed. */
export async function checkAdded(text: string): Promise<CitedPaperDetails | null> {
  const now = await lookUpReference(text, true);
  return now.state === "found" && !now.partial && (now.paper.library_id || now.paper.late || !now.paper.adding) ? now.paper : null;
}

export type Added = { state: "added"; paper: CitedPaperDetails } | { state: "passcode" } | { state: "failed"; why: string };

/** Adds a looked up paper to the library. Safe to repeat. */
export async function addToLibrary(text: string, paper: CitedPaperDetails, passcode?: string): Promise<Added> {
  try {
    const res = await fetch("/api/cited-paper", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...syncPasscodeHeaders(passcode) },
      body: JSON.stringify({ ref: text, paper }),
      signal: timeoutSignal(40_000),
    });
    const body = (await res.json().catch(() => null)) as { ok?: boolean; passcodeRequired?: boolean; library_id?: unknown; started?: boolean; error?: unknown } | null;
    if (res.status === 401 && body?.passcodeRequired) return { state: "passcode" };
    if (!res.ok || !body?.ok) return { state: "failed", why: isSignedOut(res) ? "You are signed out." : (str(body?.error) ?? `HTTP ${res.status}`) };
    const library_id = str(body.library_id);
    const now = { ...paper, library_id, adding: !library_id, late: !library_id && body.started === false, lateWhy: body.started === false ? (str(body.error) ?? undefined) : undefined };
    known.set(text, { answer: { state: "found", paper: now }, until: Date.now() + KEEP_MS });
    return { state: "added", paper: now };
  } catch (err) {
    return { state: "failed", why: err instanceof Error ? err.message : String(err) };
  }
}

/** "11 May 2024", "March 2025" or "2001". The indexes write 1 January for a year alone. */
export function citedDate(p: Pick<CitedPaperDetails, "date" | "year">): string {
  const [y, m, d] = (p.date ?? "").split("-").map(Number);
  if (!y || !m || m > 12 || (m === 1 && d === 1)) return String(y || p.year || "");
  return new Date(Date.UTC(y, m - 1, d || 1)).toLocaleDateString("en-GB", { day: d ? "numeric" : undefined, month: "long", year: "numeric", timeZone: "UTC" });
}
