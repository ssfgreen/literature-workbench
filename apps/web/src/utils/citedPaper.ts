// The details of a cited paper, from /api/cited-paper by its entry in the reference list. Answers are
// kept while the page is open, so a second tap shows them at once.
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
}

export type Lookup = { state: "loading" } | { state: "found"; paper: CitedPaperDetails } | { state: "none" } | { state: "error" };

const known = new Map<string, Lookup>();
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
  };
}

export async function lookUpReference(text: string): Promise<Lookup> {
  const had = known.get(text);
  if (had) return had;
  try {
    const res = await fetch(`/api/cited-paper?ref=${encodeURIComponent(text)}`, { signal: AbortSignal.timeout(40_000) });
    const body = (await res.json()) as { ok?: boolean; found?: boolean; partial?: boolean; paper?: unknown };
    if (!res.ok || !body.ok) return { state: "error" };
    const paper = body.found ? readDetails(body.paper) : null;
    const answer: Lookup = paper ? { state: "found", paper } : { state: "none" };
    if (!body.partial) known.set(text, answer);
    return answer;
  } catch {
    return { state: "error" };
  }
}

/** "11 May 2024", "March 2025" or "2001". The indexes write 1 January for a year alone. */
export function citedDate(p: Pick<CitedPaperDetails, "date" | "year">): string {
  const [y, m, d] = (p.date ?? "").split("-").map(Number);
  if (!y || !m || m > 12 || (m === 1 && d === 1)) return String(y || p.year || "");
  return new Date(Date.UTC(y, m - 1, d || 1)).toLocaleDateString("en-GB", { day: d ? "numeric" : undefined, month: "long", year: "numeric", timeZone: "UTC" });
}
