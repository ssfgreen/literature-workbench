import { getJson, plural, type Job } from "./jobs";
import { getSavedSyncPasscode, saveSyncPasscode } from "./zoteroResync";

// "New search": the request the form sends to POST /api/search, and the search job as the worker
// (`lit search-job`, in the corpus repo's search.yml) reports it.

export interface SearchRequest {
  query: string;
  sources?: string[];
  lens_id?: string;
  /** At most this many records from each source. */
  limit?: number;
  from_year?: number;
  note?: string;
}

/** The worker's report, stored as the job's result when it finishes. */
export interface SearchResult {
  run_id?: string;
  query?: string;
  sources?: string[];
  limit_per_source?: number;
  from_year?: number;
  per_source?: Array<{ source: string; returned: number }>;
  /** Sources that were asked and did not answer: their records are not in the run. */
  source_errors?: Array<{ source: string; error: string }>;
  records_identified?: number;
  duplicates_between_sources?: number;
  records_returned?: number;
  already_in_catalogue?: number;
  already_screened?: { total: number; candidate: number; excluded: number; needs_abstract: number; included: number };
  new_records?: number;
  new_candidates?: number;
  excluded?: number;
  missing_abstract?: number;
  abstracts_backfilled?: number;
  missing_abstract_records?: Array<{ id: string; title: string; year?: number | null; doi?: string }>;
  screening_method?: string;
  llm_screening?: string;
  backfill_error?: string;
  rerun?: boolean;
}

export type SearchJob = Job<SearchRequest & { requested_at?: string; source?: string }, SearchResult>;

/** What GET /api/search says this deployment accepts. */
export interface SearchConfig {
  ok: boolean;
  databaseConfigured: boolean;
  githubConfigured: boolean;
  passcodeRequired: boolean;
  workflowUrl: string;
  sources: Array<{ id: string; label: string }>;
  defaults: { sources: string[]; limit: number };
  limits: { max_limit: number; min_year: number; min_query_chars: number; max_query_chars: number; max_note_chars: number; max_active: number };
  lenses: string[];
}

/** Used until the live configuration has loaded, and on a static preview (where nothing can be submitted). */
export const FALLBACK_SEARCH_CONFIG: SearchConfig = {
  ok: false,
  databaseConfigured: false,
  githubConfigured: false,
  passcodeRequired: false,
  workflowUrl: "",
  sources: [
    { id: "openalex", label: "OpenAlex" },
    { id: "semantic-scholar", label: "Semantic Scholar" },
    { id: "crossref", label: "Crossref" },
    { id: "arxiv", label: "arXiv" },
    { id: "eric", label: "ERIC" },
  ],
  defaults: { sources: ["openalex", "semantic-scholar", "crossref"], limit: 25 },
  limits: { max_limit: 100, min_year: 1900, min_query_chars: 3, max_query_chars: 500, max_note_chars: 500, max_active: 20 },
  lenses: [],
};

export const fetchSearchConfig = (): Promise<SearchConfig | null> => getJson<SearchConfig>("/api/search");

export interface SubmitSearchResponse {
  ok: boolean;
  /** 0 when the request did not reach the endpoint. */
  status: number;
  job?: SearchJob | null;
  /** How many searches are queued or running ahead of this one. */
  ahead?: number;
  duplicate?: boolean;
  passcodeRequired?: boolean;
  staticFallback?: boolean;
  error?: string;
  errors?: string[];
}

/** Queue a search. A passcode that the server accepts is remembered for the other write actions too. */
export async function submitSearch(request: SearchRequest, passcodeOverride?: string): Promise<SubmitSearchResponse> {
  const passcode = passcodeOverride ?? getSavedSyncPasscode();
  try {
    const res = await fetch("/api/search", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(passcode ? { "x-sync-passcode": passcode } : {}) },
      body: JSON.stringify(request),
    });
    if (!(res.headers.get("content-type") || "").includes("application/json")) {
      return { ok: false, status: res.status, staticFallback: true, error: "Submitting a search needs the live /api/search endpoint, which only exists on the Vercel deployment (this is a static preview)." };
    }
    const data = (await res.json()) as Omit<SubmitSearchResponse, "status">;
    if (res.status === 401 && data.passcodeRequired) return { ok: false, status: 401, passcodeRequired: true, error: data.error };
    if (res.status !== 401 && passcodeOverride) saveSyncPasscode(passcodeOverride);
    return { ...data, ok: res.ok && data.ok, status: res.status, error: data.error || (res.ok ? undefined : `HTTP ${res.status}`) };
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

/** "openalex" -> "OpenAlex" */
export function sourceLabel(id: string, config: SearchConfig = FALLBACK_SEARCH_CONFIG): string {
  return config.sources.find((s) => s.id === id)?.label ?? id;
}

/** What a job was asked to do: "OpenAlex, Crossref · up to 25 per source · from 2020 · lens x" */
export function describeRequest(p: SearchJob["payload"], config?: SearchConfig): string {
  if (!p) return "";
  const parts = [(p.sources ?? []).map((s) => sourceLabel(s, config)).join(", ")];
  if (p.limit) parts.push(`up to ${p.limit} per source`);
  if (p.from_year) parts.push(`from ${p.from_year}`);
  if (p.lens_id) parts.push(`lens ${p.lens_id}`);
  return parts.filter(Boolean).join(" · ");
}

/**
 * The outcome in one sentence:
 * "214 returned, 31 new candidates for screening, 12 need an abstract, 150 excluded, 21 already known".
 */
export function summariseSearch(r: SearchResult): string {
  const known = (r.already_in_catalogue ?? 0) + (r.already_screened?.total ?? 0);
  const missing = r.missing_abstract ?? 0;
  return [
    `${(r.records_returned ?? 0).toLocaleString()} returned`,
    `${plural(r.new_candidates ?? 0, "new candidate")} for screening`,
    `${missing.toLocaleString()} ${missing === 1 ? "needs" : "need"} an abstract`,
    `${(r.excluded ?? 0).toLocaleString()} excluded`,
    `${known.toLocaleString()} already known`,
  ].join(", ");
}
