import { loadEnv, normalizeArxivId, normalizeAuthors, normalizeDoi, normalizeTitle } from "../config.ts";
import { cachedFetchJson, cachedFetchText, cachedPostJson, sleep } from "./http.ts";
import { NO_AUTHOR_DICE, firstSurname, surnameMatches, titleDice, titleMatchScore } from "@lit-workbench/core/match";

export interface ApiWork {
  source: "crossref" | "openalex" | "semantic-scholar" | "eric" | "arxiv";
  title: string;
  authors: string[];
  year: number | null;
  venue?: string;
  doi?: string;
  openalex_id?: string;
  s2_id?: string;
  arxiv_id?: string;
  eric_id?: string;
  abstract?: string;
  citation_count?: number;
  oa_pdf_url?: string;
  url?: string;
  reference_dois?: string[];
  referenced_openalex_ids?: string[];
  referenced_s2_ids?: string[];
}

/** Options shared by the free-text search of every source. */
export interface SourceSearchOptions {
  /** Only records published in this year or later (each API is asked to filter; nothing is filtered locally). */
  fromYear?: number;
}

function stripTags(s?: string): string | undefined {
  if (!s) return undefined;
  return s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function titleSimilarity(a: string, b: string): number {
  const ta = new Set(normalizeTitle(a).split(" ").filter((w) => w.length > 2));
  const tb = new Set(normalizeTitle(b).split(" ").filter((w) => w.length > 2));
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const w of ta) if (tb.has(w)) inter++;
  return inter / Math.max(ta.size, tb.size);
}

// ---------- Crossref ----------
interface CrossrefMessage {
  DOI?: string;
  title?: string[];
  subtitle?: string[];
  author?: Array<{ given?: string; family?: string; name?: string }>;
  "container-title"?: string[];
  published?: { "date-parts"?: number[][] };
  issued?: { "date-parts"?: number[][] };
  abstract?: string;
  "is-referenced-by-count"?: number;
  URL?: string;
  reference?: Array<{ DOI?: string }>;
}

function parseCrossrefItem(m: CrossrefMessage): ApiWork | null {
  let title = m.title?.[0]?.trim();
  if (!title) return null;
  const sub = m.subtitle?.[0]?.trim();
  if (sub && !title.toLowerCase().includes(sub.toLowerCase())) title = `${title}: ${sub}`;
  const year = m.issued?.["date-parts"]?.[0]?.[0] ?? m.published?.["date-parts"]?.[0]?.[0] ?? null;
  const authors = (m.author ?? [])
    .map((a) => (a.name ? a.name : [a.given, a.family].filter(Boolean).join(" ").trim()))
    .filter(Boolean);
  const refDois = (m.reference ?? [])
    .map((r) => normalizeDoi(r.DOI))
    .filter((d): d is string => Boolean(d));
  return {
    source: "crossref",
    title,
    authors,
    year,
    venue: m["container-title"]?.[0],
    doi: normalizeDoi(m.DOI),
    abstract: stripTags(m.abstract),
    citation_count: m["is-referenced-by-count"],
    url: m.URL,
    reference_dois: refDois.length ? refDois : undefined,
  };
}

export async function crossrefByDoi(doi: string): Promise<ApiWork | null> {
  const clean = normalizeDoi(doi);
  if (!clean) return null;
  const res = await cachedFetchJson<{ message?: CrossrefMessage }>(
    `https://api.crossref.org/works/${encodeURIComponent(clean)}`
  );
  if (!res.ok || !res.data?.message) return null;
  return parseCrossrefItem(res.data.message);
}

/** The exact Crossref request for a free-text search, so a logged run can be reproduced by hand. */
export function crossrefSearchUrl(query: string, rows: number, opts: SourceSearchOptions = {}): string {
  return `https://api.crossref.org/works?query=${encodeURIComponent(query)}&rows=${rows}${opts.fromYear ? `&filter=from-pub-date:${opts.fromYear}` : ""}`;
}

export async function crossrefSearch(query: string, rows = 5): Promise<ApiWork[]> {
  const res = await cachedFetchJson<{ message?: { items?: CrossrefMessage[] } }>(crossrefSearchUrl(query, rows));
  if (!res.ok || !res.data?.message?.items) return [];
  return res.data.message.items.map(parseCrossrefItem).filter((x): x is ApiWork => Boolean(x));
}

export async function crossrefSearchFielded(title: string, surname?: string, rows = 5): Promise<ApiWork[]> {
  const params = new URLSearchParams({ "query.bibliographic": title.slice(0, 250), rows: String(rows) });
  if (surname) params.set("query.author", surname);
  const res = await cachedFetchJson<{ message?: { items?: CrossrefMessage[] } }>(
    `https://api.crossref.org/works?${params.toString()}`
  );
  if (!res.ok || !res.data?.message?.items) return [];
  return res.data.message.items.map(parseCrossrefItem).filter((x): x is ApiWork => Boolean(x));
}

// ---------- Unpaywall ----------
export async function unpaywallLookup(doi: string): Promise<{ oa_pdf_url?: string; is_oa: boolean } | null> {
  const clean = normalizeDoi(doi);
  if (!clean) return null;
  const { contactEmail } = loadEnv();
  const res = await cachedFetchJson<{
    is_oa?: boolean;
    best_oa_location?: { url_for_pdf?: string; url?: string };
    oa_locations?: Array<{ url_for_pdf?: string }>;
  }>(`https://api.unpaywall.org/v2/${encodeURIComponent(clean)}?email=${encodeURIComponent(contactEmail)}`);
  if (!res.ok || !res.data) return null;
  const pdf =
    res.data.best_oa_location?.url_for_pdf ||
    res.data.oa_locations?.find((l) => l.url_for_pdf)?.url_for_pdf ||
    undefined;
  return { oa_pdf_url: pdf, is_oa: Boolean(res.data.is_oa) };
}

// ---------- OpenCitations (free forward & backward citations by DOI) ----------
function extractDoiFromOcField(field: string): string | undefined {
  const m = field.match(/doi:(\S+)/i);
  return m ? normalizeDoi(m[1]) : undefined;
}

export async function openCitationsForward(doi: string, limit = 50): Promise<string[]> {
  const clean = normalizeDoi(doi);
  if (!clean) return [];
  const res = await cachedFetchJson<Array<{ citing?: string }>>(
    `https://api.opencitations.net/index/v2/citations/doi:${encodeURIComponent(clean)}`
  );
  if (!res.ok || !Array.isArray(res.data)) return [];
  const out: string[] = [];
  for (const row of res.data) {
    if (!row.citing) continue;
    const d = extractDoiFromOcField(row.citing);
    if (d) out.push(d);
    if (out.length >= limit) break;
  }
  return out;
}

export async function openCitationsBackward(doi: string, limit = 100): Promise<string[]> {
  const clean = normalizeDoi(doi);
  if (!clean) return [];
  const res = await cachedFetchJson<Array<{ cited?: string }>>(
    `https://api.opencitations.net/index/v2/references/doi:${encodeURIComponent(clean)}`
  );
  if (!res.ok || !Array.isArray(res.data)) return [];
  const out: string[] = [];
  for (const row of res.data) {
    if (!row.cited) continue;
    const d = extractDoiFromOcField(row.cited);
    if (d) out.push(d);
    if (out.length >= limit) break;
  }
  return out;
}

// ---------- ERIC (Free Education & Teaching Literature API) ----------
interface EricSearchDoc {
  id?: string;
  title?: string;
  author?: string[];
  publicationdateyear?: number;
  source?: string;
  description?: string;
  url?: string;
  e_fulltextauth?: number;
}

function parseEricDocs(docs: EricSearchDoc[]): ApiWork[] {
  return docs
    .filter((d) => d.title)
    .map((d) => ({
      source: "eric" as const,
      title: d.title!,
      authors: normalizeAuthors(d.author),
      year: d.publicationdateyear ?? null,
      venue: d.source,
      eric_id: d.id,
      abstract: d.description,
      url: d.url || (d.id ? `https://eric.ed.gov/?id=${d.id}` : undefined),
      oa_pdf_url: d.e_fulltextauth === 1 && d.id ? `https://files.eric.ed.gov/fulltext/${d.id}.pdf` : undefined,
    }));
}

/** The exact ERIC request for a free-text search. A year floor is a range on `publicationdateyear`. */
export function ericSearchUrl(query: string, rows: number, opts: SourceSearchOptions = {}): string {
  const q = opts.fromYear ? `${query} AND publicationdateyear:[${opts.fromYear} TO 2100]` : query;
  return `https://api.ies.ed.gov/eric/?search=${encodeURIComponent(q)}&rows=${rows}&format=json`;
}

export async function ericSearch(query: string, rows = 10): Promise<ApiWork[]> {
  const res = await cachedFetchJson<{ response?: { docs?: EricSearchDoc[] } }>(ericSearchUrl(query, rows));
  if (!res.ok || !res.data?.response?.docs) return [];
  return parseEricDocs(res.data.response.docs);
}

// ---------- arXiv ----------
function formatArxivQuery(raw: string): string {
  const trimmed = raw.trim();
  if (/\b(AND|OR|ANDNOT)\b/.test(trimmed) || /^(ti|abs|au|cat):/i.test(trimmed)) {
    return trimmed;
  }
  const stripped = trimmed.replace(/^all:/i, "").trim();
  const stop = new Set(["the", "a", "an", "of", "in", "on", "to", "for", "and", "with", "from", "by", "as", "at", "is", "are", "how", "why", "what", "when"]);
  const tokens = stripped
    .replace(/[^a-zA-Z0-9\s-]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !stop.has(t.toLowerCase()));
  if (tokens.length === 0) return trimmed;
  // Cap at 4-5 strongest terms so arXiv AND queries don't over-constrain to 0 results
  const core = tokens.slice(0, 4);
  return core.map((t) => `all:${t}`).join(" AND ");
}

/** The exact arXiv request for a relevance search. A year floor is a range on `submittedDate`. */
export function arxivSearchUrl(query: string, maxResults: number, opts: SourceSearchOptions = {}): string {
  const formatted = formatArxivQuery(query) + (opts.fromYear ? ` AND submittedDate:[${opts.fromYear}01010000 TO 210001010000]` : "");
  return `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(formatted)}&max_results=${maxResults}&sortBy=relevance`;
}

function parseArxivFeed(text: string): ApiWork[] {
  const entries = text.split("<entry>").slice(1);
  const works: ApiWork[] = [];
  for (const raw of entries) {
    const getTag = (tag: string): string | undefined => {
      const m = raw.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
      return m ? m[1].replace(/\s+/g, " ").trim() : undefined;
    };
    const idUrl = getTag("id");
    const title = getTag("title");
    if (!title) continue;
    const arxivId = normalizeArxivId(idUrl);
    const published = getTag("published");
    const year = published ? Number(published.slice(0, 4)) : null;
    const authors = [...raw.matchAll(/<author>[\s\S]*?<name>([^<]+)<\/name>[\s\S]*?<\/author>/gi)].map((m) =>
      m[1].trim()
    );
    const doi = normalizeDoi(getTag("arxiv:doi"));
    works.push({
      source: "arxiv",
      title,
      authors,
      year: Number.isFinite(year) ? year : null,
      venue: doi ? undefined : "arXiv",
      doi,
      arxiv_id: arxivId,
      abstract: getTag("summary"),
      url: arxivId ? `https://arxiv.org/abs/${arxivId}` : idUrl,
      oa_pdf_url: arxivId ? `https://arxiv.org/pdf/${arxivId}.pdf` : undefined,
    });
  }
  return works;
}

export async function arxivSearch(query: string, maxResults = 8): Promise<ApiWork[]> {
  const res = await cachedFetchText(arxivSearchUrl(query, maxResults));
  if (!res.ok) return [];
  return parseArxivFeed(res.text);
}

// ---------- OpenAlex (active when OPENALEX_API_KEY is configured) ----------
function reconstructAbstract(idx?: Record<string, number[]>): string | undefined {
  if (!idx) return undefined;
  const words: string[] = [];
  for (const [w, positions] of Object.entries(idx)) {
    for (const pos of positions) words[pos] = w;
  }
  const text = words.filter(Boolean).join(" ").trim();
  return text || undefined;
}

export interface OpenAlexWorkRaw {
  id?: string;
  doi?: string;
  title?: string;
  publication_year?: number;
  cited_by_count?: number;
  authorships?: Array<{ author?: { display_name?: string } }>;
  primary_location?: { source?: { display_name?: string }; pdf_url?: string };
  best_oa_location?: { pdf_url?: string };
  abstract_inverted_index?: Record<string, number[]>;
  ids?: { doi?: string; openalex?: string };
  referenced_works?: string[];
}

export function parseOpenAlexWork(w: OpenAlexWorkRaw): ApiWork | null {
  if (!w.title) return null;
  const doi = normalizeDoi(w.doi ?? w.ids?.doi);
  const oaId = (w.id ?? w.ids?.openalex)?.replace("https://openalex.org/", "");
  const arxivId = doi?.startsWith("10.48550/arxiv.") ? normalizeArxivId(doi) : undefined;
  return {
    source: "openalex",
    title: w.title,
    authors: normalizeAuthors((w.authorships ?? []).map((a) => a.author?.display_name ?? "")),
    year: w.publication_year ?? null,
    venue: w.primary_location?.source?.display_name,
    doi,
    openalex_id: oaId,
    arxiv_id: arxivId,
    abstract: reconstructAbstract(w.abstract_inverted_index),
    citation_count: w.cited_by_count,
    oa_pdf_url: w.best_oa_location?.pdf_url ?? w.primary_location?.pdf_url,
    referenced_openalex_ids: (w.referenced_works ?? []).map((u) => u.replace("https://openalex.org/", "")),
  };
}

/** The exact OpenAlex request for a free-text relevance search (without the contact address). */
export function openAlexSearchUrl(query: string, perPage: number, opts: SourceSearchOptions = {}): string {
  return `https://api.openalex.org/works?search=${encodeURIComponent(query)}&per-page=${perPage}${opts.fromYear ? `&filter=from_publication_date:${opts.fromYear}-01-01` : ""}`;
}

export async function openAlexSearch(query: string, perPage = 8): Promise<ApiWork[]> {
  const { contactEmail } = loadEnv();
  // OpenAlex answers without a key; a key (sent as a header by http.ts) raises the daily allowance.
  const url = `${openAlexSearchUrl(query, perPage)}&mailto=${encodeURIComponent(contactEmail)}`;
  const res = await cachedFetchJson<{ results?: OpenAlexWorkRaw[] }>(url);
  if (!res.ok || !res.data?.results) return [];
  return res.data.results.map(parseOpenAlexWork).filter((x): x is ApiWork => Boolean(x));
}

export interface OpenAlexBooleanOptions {
  /** Which text the Boolean expression is matched against. */
  field?: "title" | "title_and_abstract";
  /** Ranking of the matching records before the cut-off is applied. */
  sort?: "cited_by_count" | "relevance";
  /** Only records published on or after this date (YYYY-MM-DD). */
  fromDate?: string;
}

/** The exact OpenAlex request for a structured Boolean search, so a run can be reproduced by hand. */
export function openAlexBooleanUrl(query: string, limit: number, opts: OpenAlexBooleanOptions = {}): string {
  const field = opts.field === "title_and_abstract" ? "title_and_abstract.search" : "title.search";
  const filters = [`${field}:${encodeURIComponent(query)}`];
  if (opts.fromDate) filters.push(`from_publication_date:${opts.fromDate}`);
  const sort = opts.sort === "relevance" ? "relevance_score:desc" : "cited_by_count:desc";
  return `https://api.openalex.org/works?filter=${filters.join(",")}&sort=${sort}&per-page=${Math.min(200, Math.max(1, limit))}`;
}

/**
 * Structured Boolean search of OpenAlex ("a" OR "b", AND, parentheses) over titles or titles and abstracts.
 * Unlike the free-text relevance search, the matching set is exactly defined by the expression, and the
 * returned records are its top `limit` (at most 200) in a stated order, most cited first by default.
 */
export async function openAlexBooleanSearch(query: string, limit = 200, opts: OpenAlexBooleanOptions = {}): Promise<ApiWork[]> {
  const { contactEmail } = loadEnv();
  const url = `${openAlexBooleanUrl(query, limit, opts)}&mailto=${encodeURIComponent(contactEmail)}`;
  const res = await cachedFetchJson<{ results?: OpenAlexWorkRaw[] }>(url);
  if (!res.ok || !res.data?.results) return [];
  return res.data.results.map(parseOpenAlexWork).filter((x): x is ApiWork => Boolean(x));
}

export async function openAlexBatchByDoi(dois: string[]): Promise<ApiWork[]> {
  const { contactEmail } = loadEnv();
  if (dois.length === 0) return [];
  const clean = [...new Set(dois.map((d) => normalizeDoi(d)).filter((d): d is string => Boolean(d)))];
  const out: ApiWork[] = [];
  const chunkSize = 45;
  for (let i = 0; i < clean.length; i += chunkSize) {
    const chunk = clean.slice(i, i + chunkSize);
    const filter = chunk.map((d) => `https://doi.org/${d}`).join("|");
    const url = `https://api.openalex.org/works?filter=doi:${encodeURIComponent(filter)}&per-page=${chunk.length}&mailto=${encodeURIComponent(contactEmail)}`;
    const res = await cachedFetchJson<{ results?: OpenAlexWorkRaw[] }>(url);
    if (res.ok && res.data?.results) {
      for (const w of res.data.results) {
        const parsed = parseOpenAlexWork(w);
        if (parsed) out.push(parsed);
      }
    }
    await sleep(150);
  }
  return out;
}

/** OpenAlex works by OpenAlex ID (W...), for records that have an ID but no DOI (theses, reports). */
export async function openAlexBatchById(ids: string[]): Promise<ApiWork[]> {
  const { contactEmail } = loadEnv();
  const clean = [...new Set(ids.map((i) => i.replace("https://openalex.org/", "").trim()).filter((i) => /^W\d+$/.test(i)))];
  const out: ApiWork[] = [];
  const chunkSize = 45;
  for (let i = 0; i < clean.length; i += chunkSize) {
    const chunk = clean.slice(i, i + chunkSize);
    const url = `https://api.openalex.org/works?filter=openalex_id:${encodeURIComponent(chunk.join("|"))}&per-page=${chunk.length}&mailto=${encodeURIComponent(contactEmail)}`;
    const res = await cachedFetchJson<{ results?: OpenAlexWorkRaw[] }>(url);
    if (res.ok && res.data?.results) {
      for (const w of res.data.results) {
        const parsed = parseOpenAlexWork(w);
        if (parsed) out.push(parsed);
      }
    }
    await sleep(150);
  }
  return out;
}

// ---------- Semantic Scholar (active when SEMANTIC_SCHOLAR_API_KEY is configured) ----------
interface S2SearchPaper {
  paperId?: string;
  title?: string;
  authors?: Array<{ name?: string }>;
  year?: number;
  venue?: string;
  abstract?: string;
  citationCount?: number;
  externalIds?: { DOI?: string; ArXiv?: string };
  openAccessPdf?: { url?: string };
  url?: string;
}

function parseS2SearchPapers(papers: S2SearchPaper[]): ApiWork[] {
  return papers
    .filter((p) => p.title)
    .map((p) => ({
      source: "semantic-scholar" as const,
      title: p.title!,
      authors: normalizeAuthors((p.authors ?? []).map((a) => a.name ?? "")),
      year: p.year ?? null,
      venue: p.venue || undefined,
      doi: normalizeDoi(p.externalIds?.DOI),
      s2_id: p.paperId,
      arxiv_id: normalizeArxivId(p.externalIds?.ArXiv),
      abstract: p.abstract,
      citation_count: p.citationCount,
      oa_pdf_url: p.openAccessPdf?.url,
      url: p.url,
    }));
}

/** The exact Semantic Scholar request for a relevance search. A year floor is `year=YYYY-`. */
export function semanticScholarSearchUrl(query: string, limit: number, opts: SourceSearchOptions = {}): string {
  const fields = "paperId,title,authors,year,venue,abstract,citationCount,externalIds,openAccessPdf,url";
  return `https://api.semanticscholar.org/graph/v1/paper/search?query=${encodeURIComponent(query)}&limit=${limit}&fields=${fields}${opts.fromYear ? `&year=${opts.fromYear}-` : ""}`;
}

export async function semanticScholarSearch(query: string, limit = 8): Promise<ApiWork[]> {
  const { semanticScholarApiKey } = loadEnv();
  if (!semanticScholarApiKey) return [];
  const res = await cachedFetchJson<{ data?: S2SearchPaper[] }>(semanticScholarSearchUrl(query, limit), { headers: { "x-api-key": semanticScholarApiKey } });
  if (!res.ok || !res.data?.data) return [];
  return parseS2SearchPapers(res.data.data);
}

export interface SemanticScholarBatchItemRaw {
  paperId?: string;
  title?: string;
  authors?: Array<{ name?: string }>;
  year?: number;
  venue?: string;
  abstract?: string | null;
  tldr?: { text?: string } | null;
  citationCount?: number;
  externalIds?: { DOI?: string; ArXiv?: string };
  openAccessPdf?: { url?: string } | null;
  url?: string;
  references?: Array<{ paperId?: string; externalIds?: { DOI?: string; ArXiv?: string } }>;
}

export async function semanticScholarBatchByIds(ids: string[], includeRefs = true): Promise<Array<ApiWork | null>> {
  const { semanticScholarApiKey } = loadEnv();
  if (ids.length === 0) return [];
  const fields = [
    "paperId",
    "title",
    "authors",
    "year",
    "venue",
    "abstract",
    "tldr",
    "citationCount",
    "externalIds",
    "openAccessPdf",
    "url",
    ...(includeRefs ? ["references.paperId", "references.externalIds"] : []),
  ].join(",");
  const url = `https://api.semanticscholar.org/graph/v1/paper/batch?fields=${fields}`;
  const headers: Record<string, string> = {};
  if (semanticScholarApiKey) headers["x-api-key"] = semanticScholarApiKey;

  const out: Array<ApiWork | null> = [];
  const chunkSize = 50;
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i, i + chunkSize);
    const res = await cachedPostJson<Array<SemanticScholarBatchItemRaw | null>>(url, { ids: chunk }, { headers });
    if (!res.ok || !Array.isArray(res.data)) {
      for (let j = 0; j < chunk.length; j++) out.push(null);
      continue;
    }
    for (const item of res.data) {
      if (!item || !item.title) {
        out.push(null);
        continue;
      }
      const abs = item.abstract?.trim() || (item.tldr?.text ? `[TL;DR] ${item.tldr.text.trim()}` : undefined);
      const refS2Ids = (item.references ?? []).map((r) => r.paperId).filter((x): x is string => Boolean(x));
      const refDois = (item.references ?? [])
        .map((r) => normalizeDoi(r.externalIds?.DOI))
        .filter((x): x is string => Boolean(x));
      out.push({
        source: "semantic-scholar",
        title: item.title,
        authors: normalizeAuthors((item.authors ?? []).map((a) => a.name ?? "")),
        year: item.year ?? null,
        venue: item.venue || undefined,
        doi: normalizeDoi(item.externalIds?.DOI),
        s2_id: item.paperId,
        arxiv_id: normalizeArxivId(item.externalIds?.ArXiv),
        abstract: abs,
        citation_count: item.citationCount,
        oa_pdf_url: item.openAccessPdf?.url,
        url: item.url,
        referenced_s2_ids: refS2Ids.length ? refS2Ids : undefined,
        reference_dois: refDois.length ? refDois : undefined,
      });
    }
  }
  return out;
}

// ---------- Canonical Resolver (preferring published peer-reviewed version over arXiv) ----------
export async function resolveCanonicalWork(input: {
  title: string;
  authors?: string[];
  year?: number | null;
  doi?: string;
  arxiv_id?: string;
}): Promise<ApiWork | null> {
  // 1. Direct DOI lookup via Crossref (canonical published record)
  if (input.doi && !input.doi.startsWith("10.48550/arxiv")) {
    const cr = await crossrefByDoi(input.doi);
    if (cr) {
      await sleep(120);
      return cr;
    }
  }

  // 2. If arXiv ID is present, check arXiv metadata for an upgraded published DOI first
  let arxivFallback: ApiWork | null = null;
  if (input.arxiv_id) {
    const ax = await arxivSearch(`id:${input.arxiv_id}`, 1);
    if (ax[0]) {
      arxivFallback = ax[0];
      if (ax[0].doi && !ax[0].doi.startsWith("10.48550/arxiv")) {
        const cr = await crossrefByDoi(ax[0].doi);
        if (cr) {
          return { ...cr, arxiv_id: input.arxiv_id, oa_pdf_url: cr.oa_pdf_url ?? ax[0].oa_pdf_url };
        }
      }
    }
  }

  // 3. Fielded title + first-author search on Crossref to find canonical published DOI.
  // firstSurname copes with shorthand ("Kim et al.", "Lee and See"); titleMatchScore with "LLMs" etc.
  const firstAuthor = firstSurname(input.authors) ?? "";
  const query = [input.title, firstAuthor].filter(Boolean).join(" ").slice(0, 180);
  const fielded = await crossrefSearchFielded(input.title, firstAuthor, 5);
  const candidates = fielded.length ? fielded : await crossrefSearch(query, 5);
  await sleep(120);

  let best: ApiWork | null = null;
  let bestScore = 0;
  for (const c of candidates) {
    // A known first author must agree; with none known, the titles must be essentially identical.
    if (firstAuthor && !surnameMatches(firstAuthor, c.authors)) continue;
    if (!firstAuthor && titleDice(input.title, c.title) < NO_AUTHOR_DICE) continue;
    const sim = titleMatchScore(input.title, c.title);
    if (input.year && c.year && Math.abs(input.year - c.year) > 3) continue;
    const yearClose = !input.year || !c.year || Math.abs(input.year - c.year) <= 2;
    const isArxivDoi = Boolean(c.doi?.startsWith("10.48550/arxiv"));
    const score = sim + (yearClose ? 0.15 : -0.2) + (isArxivDoi ? -0.1 : 0.08);
    if (sim >= 0.65 && score > bestScore) {
      bestScore = score;
      best = c;
    }
  }

  if (best) {
    return {
      ...best,
      arxiv_id: input.arxiv_id ?? arxivFallback?.arxiv_id,
      abstract: best.abstract ?? arxivFallback?.abstract,
      oa_pdf_url: best.oa_pdf_url ?? arxivFallback?.oa_pdf_url,
    };
  }

  // 4. Optional keyed OpenAlex / Semantic Scholar fallback
  const fits = (c: ApiWork) =>
    firstAuthor
      ? surnameMatches(firstAuthor, c.authors) && titleMatchScore(input.title, c.title) >= 0.8
      : titleDice(input.title, c.title) >= NO_AUTHOR_DICE;
  const oa = await openAlexSearch(query, 3);
  for (const c of oa) if (fits(c)) return c;
  const semanticScholar = await semanticScholarSearch(query, 3);
  for (const c of semanticScholar) if (fits(c)) return c;

  return arxivFallback;
}

export type SearchSource = ApiWork["source"];
export const SEARCH_SOURCES: SearchSource[] = ["openalex", "semantic-scholar", "crossref", "arxiv", "eric"];

/** What one source answered to one search: the records, and enough to report or reproduce the request. */
export interface SourceSearchResult {
  source: SearchSource;
  works: ApiWork[];
  ok: boolean;
  /** HTTP status (0 when the request did not complete). */
  status: number;
  /** The request as sent, without any key or contact address. */
  request: string;
  error?: string;
}

/**
 * One free-text search of one source that says what happened. The plain `...Search` functions above
 * answer [] when a request fails; a logged search run must instead record that a source did not
 * answer. The response cache is not used: the run's date states when the databases were asked.
 */
export async function searchSource(source: SearchSource, query: string, limit: number, opts: SourceSearchOptions = {}): Promise<SourceSearchResult> {
  const fresh = { skipCache: true };
  const failed = (request: string, status: number, note = ""): SourceSearchResult => ({
    source,
    works: [],
    ok: false,
    status,
    request,
    error: `${status ? `HTTP ${status}` : "no answer (network error or timeout)"}${note}`,
  });
  switch (source) {
    case "openalex": {
      const request = openAlexSearchUrl(query, limit, opts);
      const res = await cachedFetchJson<{ results?: OpenAlexWorkRaw[] }>(`${request}&mailto=${encodeURIComponent(loadEnv().contactEmail)}`, fresh);
      if (!res.ok || !res.data?.results) return failed(request, res.status);
      return { source, ok: true, status: res.status, request, works: res.data.results.map(parseOpenAlexWork).filter((x): x is ApiWork => Boolean(x)) };
    }
    case "semantic-scholar": {
      const request = semanticScholarSearchUrl(query, limit, opts);
      // Without a key the request goes to the shared unauthenticated pool, which is often rate limited.
      // (http.ts adds the key header when SEMANTIC_SCHOLAR_API_KEY is set, and retries a 429 with back-off.)
      const res = await cachedFetchJson<{ data?: S2SearchPaper[]; total?: number }>(request, fresh);
      if (!res.ok || !res.data) return failed(request, res.status, loadEnv().semanticScholarApiKey ? "" : " (SEMANTIC_SCHOLAR_API_KEY is not set, so the shared rate limit applies)");
      return { source, ok: true, status: res.status, request, works: parseS2SearchPapers(res.data.data ?? []) };
    }
    case "crossref": {
      const request = crossrefSearchUrl(query, limit, opts);
      const res = await cachedFetchJson<{ message?: { items?: CrossrefMessage[] } }>(request, fresh);
      if (!res.ok || !res.data?.message?.items) return failed(request, res.status);
      return { source, ok: true, status: res.status, request, works: res.data.message.items.map(parseCrossrefItem).filter((x): x is ApiWork => Boolean(x)) };
    }
    case "arxiv": {
      const request = arxivSearchUrl(`all:${query}`, limit, opts);
      const res = await cachedFetchText(request, fresh);
      if (!res.ok) return failed(request, res.status);
      return { source, ok: true, status: res.status, request, works: parseArxivFeed(res.text) };
    }
    case "eric": {
      const request = ericSearchUrl(query, limit, opts);
      const res = await cachedFetchJson<{ response?: { docs?: EricSearchDoc[] } }>(request, fresh);
      if (!res.ok || !res.data?.response) return failed(request, res.status);
      return { source, ok: true, status: res.status, request, works: parseEricDocs(res.data.response.docs ?? []) };
    }
  }
}

export async function searchAcrossApis(
  query: string,
  source: "all" | "crossref" | "eric" | "arxiv" | "openalex" | "semantic-scholar" = "all",
  limit = 6
): Promise<ApiWork[]> {
  const tasks: Array<Promise<ApiWork[]>> = [];
  if (source === "all" || source === "crossref") tasks.push(crossrefSearch(query, limit));
  if (source === "all" || source === "eric") tasks.push(ericSearch(query, limit));
  if (source === "all" || source === "arxiv") tasks.push(arxivSearch(`all:${query}`, limit));
  if (source === "all" || source === "openalex") tasks.push(openAlexSearch(query, limit));
  if (source === "all" || source === "semantic-scholar") tasks.push(semanticScholarSearch(query, limit));
  const results = (await Promise.all(tasks)).flat();

  // Deduplicate by DOI or normalized title
  const dedup = new Map<string, ApiWork>();
  for (const w of results) {
    const key = w.doi ? `doi:${w.doi}` : `title:${normalizeTitle(w.title)}`;
    const existing = dedup.get(key);
    if (!existing) {
      dedup.set(key, w);
    } else {
      // Prefer published DOI + richer metadata
      dedup.set(key, {
        ...existing,
        doi: existing.doi && !existing.doi.startsWith("10.48550/") ? existing.doi : w.doi ?? existing.doi,
        openalex_id: existing.openalex_id ?? w.openalex_id,
        s2_id: existing.s2_id ?? w.s2_id,
        arxiv_id: existing.arxiv_id ?? w.arxiv_id,
        eric_id: existing.eric_id ?? w.eric_id,
        abstract: existing.abstract && existing.abstract.length > (w.abstract?.length ?? 0) ? existing.abstract : w.abstract ?? existing.abstract,
        oa_pdf_url: existing.oa_pdf_url ?? w.oa_pdf_url,
        citation_count: Math.max(existing.citation_count ?? 0, w.citation_count ?? 0) || undefined,
      });
    }
  }
  return [...dedup.values()];
}
