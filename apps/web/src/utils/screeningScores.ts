// Lazy loader for public/screening_scores.json (about 12.6 MB): every screening record with its
// agent score and pipeline decision. Never fetched on page load: only the excluded scopes in
// Screening, the Missing Abstract list and the Searches tab ask for it. Memoised for the session.
import { isLiveDataSource } from "./dataSource";
import type { Admission, AgentScreen } from "../types";

export interface ScreeningScoreRow {
  id: string;
  title: string;
  authors?: string[];
  year?: number | null;
  venue?: string;
  doi?: string;
  url?: string;
  arxiv_id?: string;
  run_id?: string;
  citation_count?: number;
  has_abstract?: boolean;
  decision: "include" | "exclude" | "maybe" | "needs_abstract" | string;
  decided_by?: "agent_draft" | "human_verified" | string;
  reason?: string;
  paper_id?: string;
  admission?: Admission | null;
  agent_screen?: AgentScreen | null;
}

let cache: Promise<Map<string, ScreeningScoreRow>> | null = null;
let cacheKey: string | null = null;

export function loadScreeningScores(): Promise<Map<string, ScreeningScoreRow>> {
  const url = isLiveDataSource() ? "/api/screening-scores" : "/screening_scores.json";
  if (!cache || cacheKey !== url) {
    cacheKey = url;
    cache = fetch(url)
      .then((r) => {
        if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
        return r.json();
      })
      .then((d: { rows?: ScreeningScoreRow[] }) => new Map((d.rows ?? []).map((row) => [row.id, row])))
      .catch((e) => {
        cache = null; // let a later view try again
        cacheKey = null;
        throw e;
      });
  }
  return cache;
}

/** The rows if they are already in memory, without starting a fetch. */
let settled: Map<string, ScreeningScoreRow> | null = null;
export function screeningScoresIfLoaded(): Map<string, ScreeningScoreRow> | null {
  return settled;
}

/** React-free subscription helper: resolves the loader and remembers the result. */
export function ensureScreeningScores(): Promise<Map<string, ScreeningScoreRow>> {
  return loadScreeningScores().then((m) => (settled = m));
}
