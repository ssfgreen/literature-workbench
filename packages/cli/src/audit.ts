import fs from "node:fs";
import path from "node:path";
import { PATHS, ensureDir, normalizeArxivId, normalizeDoi } from "./config.ts";
import { loadPapers, rebuildSqliteIndex, savePapers } from "./store.ts";
import { cachedFetchJson, cachedFetchText, sleep } from "./apis/http.ts";
import {
  fetchAllZoteroParallel,
  getZoteroHeaders,
  resolveZoteroUserId,
  type ZoteroApiItem,
} from "./zotero.ts";
import {
  firstSurname,
  hasPlaceholderAuthors,
  isPreprintDoi,
  isPreprintUrl,
  surnameMatches,
  titleMatchScore,
  titleDice,
  NO_AUTHOR_DICE,
} from "@lit-workbench/core/match";
import type { Paper } from "@lit-workbench/core/schema";

// ---------------------------------------------------------------------------
// Metadata audit: find records (corpus and/or Zotero) whose DOI, title or
// authors do not point at the canonical published version, e.g. arXiv copies
// of CHI papers, shorthand stubs ("Kim et al.", "...on LLMs") with no DOI, or
// corpus records that never linked to the Zotero item that holds the paper.
// ---------------------------------------------------------------------------

export interface CrossrefCandidate {
  doi: string;
  title: string;
  authors: string[];
  year: number | null;
  venue?: string;
  type: string;
  score: number;
  surname_match: boolean;
  published: boolean;
}

interface CrossrefRaw {
  DOI?: string;
  title?: string[];
  subtitle?: string[];
  author?: Array<{ given?: string; family?: string; name?: string }>;
  "container-title"?: string[];
  issued?: { "date-parts"?: number[][] };
  published?: { "date-parts"?: number[][] };
  type?: string;
}

let lookupFailures = 0;

// Crossref allows anonymous clients roughly one concurrent query, so serialise Crossref calls per host.
const hostQueues = new Map<string, Promise<unknown>>();
function serialisePerHost<T>(url: string, fn: () => Promise<T>): Promise<T> {
  const host = new URL(url).host;
  const prev = hostQueues.get(host) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  hostQueues.set(host, next.catch(() => undefined));
  return next;
}

/** Crossref/OpenAlex throttle bursts with 429s; retry so a rate limit is never mistaken for "no match". */
export async function fetchJsonRetry<T>(url: string): Promise<T | null> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await serialisePerHost(url, async () => {
      const r = await cachedFetchJson<T>(url, { timeoutMs: 30000 });
      if (!r.fromCache) await sleep(120);
      return r;
    });
    if (res.ok) return res.data;
    if (res.status === 404) return null;
    await sleep(1500 * 2 ** attempt);
  }
  lookupFailures++;
  throw new Error(`lookup failed after retries: ${url}`);
}

const NON_WORK_TYPES = new Set(["peer-review", "component", "dataset", "grant", "database", "standard"]);

function toCandidate(m: CrossrefRaw, title: string, surname?: string): CrossrefCandidate | null {
  const doi = normalizeDoi(m.DOI);
  const clean = (t?: string) => t?.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
  let ctitle = clean(m.title?.[0]);
  const sub = clean(m.subtitle?.[0]);
  // Crossref often keeps the subtitle separately ("Trust in Automation" + "Integrating Empirical Evidence...").
  if (ctitle && sub && !ctitle.toLowerCase().includes(sub.toLowerCase())) ctitle = `${ctitle}: ${sub}`;
  if (!doi || !ctitle || NON_WORK_TYPES.has(m.type ?? "")) return null;
  const authors = (m.author ?? [])
    .map((a) => (a.name ? a.name : [a.given, a.family].filter(Boolean).join(" ").trim()))
    .filter(Boolean);
  const year = m.issued?.["date-parts"]?.[0]?.[0] ?? m.published?.["date-parts"]?.[0]?.[0] ?? null;
  const type = m.type ?? "unknown";
  return {
    doi,
    title: ctitle,
    authors,
    year,
    venue: m["container-title"]?.[0],
    type,
    score: Number(titleMatchScore(title, ctitle).toFixed(3)),
    surname_match: surnameMatches(surname, authors),
    published: type !== "posted-content" && !isPreprintDoi(doi),
  };
}

/** Crossref fielded search: title in query.bibliographic, first-author surname in query.author. */
export async function crossrefAuthorTitleSearch(
  title: string,
  surname?: string,
  rows = 8
): Promise<CrossrefCandidate[]> {
  const params = new URLSearchParams({
    "query.bibliographic": title.slice(0, 250),
    rows: String(rows),
    select: "DOI,title,subtitle,author,container-title,issued,published,type",
  });
  if (surname) params.set("query.author", surname);
  const data = await fetchJsonRetry<{ message?: { items?: CrossrefRaw[] } }>(
    `https://api.crossref.org/works?${params.toString()}`
  );
  const items = data?.message?.items ?? [];
  return items
    .map((m) => toCandidate(m, title, surname))
    .filter((c): c is CrossrefCandidate => Boolean(c))
    .sort((a, b) => b.score - a.score);
}

export async function crossrefDoiRecord(doi: string, title: string, surname?: string): Promise<CrossrefCandidate | null> {
  const data = await fetchJsonRetry<{ message?: CrossrefRaw }>(`https://api.crossref.org/works/${encodeURIComponent(doi)}`);
  return data?.message ? toCandidate(data.message, title, surname) : null;
}

export interface VenueVersion {
  venue: string;
  venue_type: string;
  url?: string;
  doi?: string;
  openalex_id: string;
  title: string;
  score: number;
}

interface OpenAlexWork {
  id: string;
  doi?: string | null;
  title?: string | null;
  publication_year?: number | null;
  authorships?: Array<{ author?: { display_name?: string } }>;
  locations?: Array<{
    version?: string | null;
    landing_page_url?: string | null;
    source?: { display_name?: string; type?: string } | null;
  }>;
}

/**
 * OpenAlex merges preprint and venue versions into one work, so it can see published versions that
 * have no Crossref DOI (TMLR, NeurIPS, ICLR, COLM on OpenReview, etc.).
 */
export async function openAlexVenueVersion(title: string, surname?: string): Promise<VenueVersion | undefined> {
  const params = new URLSearchParams({
    search: title.slice(0, 200),
    "per-page": "5",
    select: "id,doi,title,publication_year,authorships,locations",
  });
  const data = await fetchJsonRetry<{ results?: OpenAlexWork[] }>(`https://api.openalex.org/works?${params}`);
  for (const w of data?.results ?? []) {
    const score = titleMatchScore(title, w.title ?? "");
    const authors = (w.authorships ?? []).map((a) => a.author?.display_name ?? "").filter(Boolean);
    if (score < 0.85 || (surname && !surnameMatches(surname, authors))) continue;
    const loc = (w.locations ?? []).find(
      (l) =>
        l.version === "publishedVersion" &&
        l.source?.display_name &&
        ["journal", "conference", "book series", "ebook platform"].includes(l.source.type ?? "") &&
        !isPreprintUrl(l.landing_page_url)
    );
    if (!loc) continue;
    const landingDoi = normalizeDoi(loc.landing_page_url ?? undefined);
    const workDoi = normalizeDoi(w.doi ?? undefined);
    const doi = [landingDoi, workDoi].find((d) => d && !isPreprintDoi(d));
    return {
      venue: loc.source!.display_name!,
      venue_type: loc.source!.type ?? "",
      url: loc.landing_page_url ?? undefined,
      doi,
      openalex_id: w.id,
      title: w.title ?? "",
      score: Number(score.toFixed(3)),
    };
  }
  return undefined;
}

/** A candidate is trusted when the title is close and either the first author matches or the title is near-identical. */
export const COMPANION_RE = /^(supplementary|supplemental|appendix|correction|erratum|corrigendum|reply|response to|comment on|commentary on|review of|book review|editorial|preface|retraction)\b/i;

export function isConfident(
  c: CrossrefCandidate,
  surname: string | undefined,
  year: number | null | undefined,
  ownTitle?: string
): boolean {
  // An appendix, erratum or review of a paper is a different document from the paper itself.
  if (ownTitle && COMPANION_RE.test(ownTitle.trim()) !== COMPANION_RE.test(c.title.trim())) return false;
  // Sister-track summaries ("... (Extended Abstract)", IJCAI journal track) are not the paper itself.
  if (/\(extended abstract\)|\(abstract\)$/i.test(c.title)) return false;
  if (year && c.year && (c.year < year - 2 || c.year > year + 3)) return false;
  if (surname && c.surname_match) return c.score >= 0.78;
  // No author evidence (unknown, or a different first author): the titles must be essentially the same.
  return ownTitle ? titleDice(ownTitle, c.title) >= NO_AUTHOR_DICE : c.score >= 0.97;
}

const TYPE_PREF: Record<string, number> = {
  "journal-article": 3,
  "proceedings-article": 3,
  "book-chapter": 2,
  book: 2,
  monograph: 2,
  report: 1,
  "posted-content": 0,
};

/** Weaker tier: same first author, close year, related title (e.g. retitled on publication). Needs review. */
function isPossible(c: CrossrefCandidate, surname: string | undefined, year: number | null | undefined): boolean {
  if (!surname || !c.surname_match) return false;
  if (year && c.year && (c.year < year - 1 || c.year > year + 3)) return false;
  return c.score >= 0.6;
}

export function pickBest(cands: CrossrefCandidate[], published: boolean): CrossrefCandidate | undefined {
  return cands
    .filter((c) => c.published === published)
    .sort((a, b) => b.score - a.score || (TYPE_PREF[b.type] ?? 1) - (TYPE_PREF[a.type] ?? 1))[0];
}

// ---------------------------------------------------------------------------

export type IssueCode =
  | "preprint_has_published_version"
  | "preprint_published_no_doi"
  | "possible_published_version"
  | "missing_doi"
  | "doi_differs_from_match"
  | "doi_title_mismatch"
  | "wrong_doi"
  | "descriptive_title"
  | "preprint_only"
  | "missing_arxiv_id"
  | "placeholder_authors"
  | "shortened_title"
  | "pdf_is_preprint_copy"
  | "in_zotero_not_linked"
  | "no_crossref_match"
  | "lookup_failed";

const ISSUE_LABELS: Record<IssueCode, string> = {
  preprint_has_published_version: "Preprint DOI/URL, but a published version exists",
  preprint_published_no_doi: "Preprint, but published at a venue without a Crossref DOI (e.g. OpenReview)",
  possible_published_version: "Possible published version (same first author, retitled?): check",
  missing_doi: "No DOI, but the published record was found",
  doi_differs_from_match: "Stored DOI differs from the best author+title match",
  doi_title_mismatch: "Stored DOI resolves to a differently titled work",
  wrong_doi: "Stored DOI belongs to a different paper",
  descriptive_title: "Title is a description, not the paper's real title (DOI is right)",
  preprint_only: "Preprint only: verified against arXiv, no published version found",
  missing_arxiv_id: "No identifier stored, but the paper was found on arXiv",
  placeholder_authors: "Author list is a citation shorthand (e.g. 'Kim et al.')",
  shortened_title: "Title is abbreviated or differs from the published title",
  pdf_is_preprint_copy: "Published item, but the attached PDF came from a preprint server",
  in_zotero_not_linked: "Paper is in Zotero, but the corpus record is not linked to it",
  no_crossref_match: "No confident Crossref match for author+title",
  lookup_failed: "Crossref/OpenAlex lookup failed (rate limit or network): rerun",
};

export interface AuditFinding {
  origin: "corpus" | "zotero";
  id: string;
  title: string;
  authors: string[];
  year: number | null;
  current_doi?: string;
  current_url?: string;
  item_type?: string;
  issues: IssueCode[];
  action: "fix" | "review" | "info";
  canonical?: CrossrefCandidate;
  preprint_match?: CrossrefCandidate;
  possible?: CrossrefCandidate;
  venue_version?: VenueVersion;
  arxiv?: ArxivMeta;
  drop_doi?: boolean;
  drop_arxiv?: boolean;
  zotero_item_key?: string;
  zotero_pdf_key?: string;
  zotero_link_target?: { item_key: string; pdf_key?: string; title: string };
  pdf_note?: string;
}

interface AuditInput {
  origin: "corpus" | "zotero";
  id: string;
  title: string;
  authors: string[];
  year: number | null;
  doi?: string;
  url?: string;
  itemType?: string;
  arxivId?: string;
  zoteroItemKey?: string;
  zoteroStatus?: string;
  pdf?: { key: string; title?: string; url?: string; filename?: string };
  extra?: string;
  libraryCatalog?: string;
}

function zoteroAuthors(z: ZoteroApiItem): string[] {
  return (z.data.creators ?? [])
    .filter((c) => !c.creatorType || c.creatorType === "author")
    .map((c) => (c.name ? c.name : [c.firstName, c.lastName].filter(Boolean).join(" ").trim()))
    .filter(Boolean);
}

function parseYear(s?: string): number | null {
  const m = s?.match(/\b(19\d{2}|20\d{2})\b/);
  return m ? Number(m[1]) : null;
}

function isPreprintRecord(r: AuditInput): boolean {
  return (
    r.itemType === "preprint" ||
    isPreprintDoi(r.doi) ||
    (!r.doi && isPreprintUrl(r.url)) ||
    /arxiv/i.test(r.libraryCatalog ?? "") ||
    (!r.doi && Boolean(r.arxivId))
  );
}

function pdfLooksPreprint(pdf?: AuditInput["pdf"]): string | undefined {
  if (!pdf) return undefined;
  if (isPreprintUrl(pdf.url)) return `attachment URL ${pdf.url}`;
  if (/arxiv|preprint/i.test(pdf.title ?? "")) return `attachment titled "${pdf.title}"`;
  if (/^\d{4}\.\d{4,5}(v\d+)?\.pdf$/i.test(pdf.filename ?? "")) return `arXiv-style filename ${pdf.filename}`;
  return undefined;
}

export interface ArxivMeta {
  id: string;
  title: string;
  authors: string[];
  year: number | null;
  /** Published DOI declared by the authors on arXiv, when present. */
  doi?: string;
  journal_ref?: string;
  abstract?: string;
}

function parseArxivFeed(xml: string): ArxivMeta[] {
  const out: ArxivMeta[] = [];
  for (const raw of xml.split("<entry>").slice(1)) {
    const tag = (t: string) => raw.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)<\\/${t}>`, "i"))?.[1].replace(/\s+/g, " ").trim();
    const id = normalizeArxivId(tag("id"));
    const title = tag("title");
    if (!id || !title) continue;
    const published = tag("published");
    const doi = normalizeDoi(tag("arxiv:doi"));
    out.push({
      id,
      title: title.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'"),
      authors: [...raw.matchAll(/<author>[\s\S]*?<name>([^<]+)<\/name>/gi)].map((m) => m[1].trim()),
      year: published ? Number(published.slice(0, 4)) : null,
      doi: doi && !isPreprintDoi(doi) ? doi : undefined,
      journal_ref: tag("arxiv:journal_ref"),
      abstract: tag("summary"),
    });
  }
  return out;
}

export async function fetchTextRetry(url: string): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await serialisePerHost(url, async () => {
      const r = await cachedFetchText(url, { timeoutMs: 45000 });
      if (!r.fromCache) await sleep(3100); // arXiv asks for one request every three seconds
      return r;
    });
    if (res.ok) return res.text;
    await sleep(3000 * 2 ** attempt);
  }
  lookupFailures++;
  return "";
}

/** Authoritative arXiv records (exact title, full author list, author-declared published DOI) by ID. */
export async function fetchArxivMeta(ids: string[]): Promise<Map<string, ArxivMeta>> {
  const out = new Map<string, ArxivMeta>();
  const unique = [...new Set(ids)].sort();
  for (let i = 0; i < unique.length; i += 40) {
    const batch = unique.slice(i, i + 40);
    const xml = await fetchTextRetry(
      `https://export.arxiv.org/api/query?id_list=${batch.join(",")}&max_results=${batch.length}`
    );
    for (const m of parseArxivFeed(xml)) out.set(m.id, m);
  }
  return out;
}

export async function arxivTitleSearch(title: string, surname?: string): Promise<ArxivMeta | undefined> {
  const q = `ti:"${title.replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 150)}"`;
  const xml = await fetchTextRetry(
    `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(q)}&max_results=5`
  );
  return parseArxivFeed(xml).find(
    (m) => titleMatchScore(title, m.title) >= 0.9 && (!surname || surnameMatches(surname, m.authors))
  );
}

interface AuditContext {
  deep: boolean;
  arxiv: Map<string, ArxivMeta>;
  /** How many records of the same origin share each DOI (a DOI used twice is wrong for one of them). */
  doiCounts: Map<string, number>;
  arxivShared: boolean;
}

async function auditOne(r: AuditInput, ctx: AuditContext): Promise<AuditFinding> {
  const { deep } = ctx;
  const ownSurname = firstSurname(r.authors);
  const finding: AuditFinding = {
    origin: r.origin,
    id: r.id,
    title: r.title,
    authors: r.authors,
    year: r.year,
    current_doi: r.doi,
    current_url: r.url,
    item_type: r.itemType,
    issues: [],
    action: "info",
    zotero_item_key: r.zoteroItemKey,
    zotero_pdf_key: r.pdf?.key,
  };

  const preprint = isPreprintRecord(r);
  const hasPublishedDoi = Boolean(r.doi && !isPreprintDoi(r.doi));
  const placeholder = r.origin === "corpus" && hasPlaceholderAuthors(r.authors);
  const pdfNote = hasPublishedDoi && !preprint ? pdfLooksPreprint(r.pdf) : undefined;

  // Zotero items that already carry a published DOI only need the PDF provenance check unless --deep.
  const needsSearch = !hasPublishedDoi || preprint || placeholder || deep || r.origin === "corpus";
  if (!needsSearch) {
    if (pdfNote) {
      finding.issues.push("pdf_is_preprint_copy");
      finding.pdf_note = pdfNote;
      finding.action = "review";
    }
    return finding;
  }

  // The arXiv record (looked up by ID) is authoritative for the real title and author list, so
  // search with it when the stored record is a shorthand stub.
  let ax = r.arxivId ? ctx.arxiv.get(r.arxivId) : undefined;
  if (ax && titleMatchScore(r.title, ax.title) < 0.4) {
    // A differently titled arXiv record is only trusted when the first author agrees and no other
    // record claims the same arXiv ID (two records sharing one ID means one of them is wrong).
    // A stub with no real author list has nothing to contradict the ID, so the ID wins.
    if (ctx.arxivShared || (ownSurname && !surnameMatches(ownSurname, ax.authors))) {
      ax = undefined;
      finding.drop_arxiv = true;
    }
  }
  // A record with a published DOI is checked against its own title; stubs without one use arXiv's.
  const useArxivTitle = Boolean(ax) && !hasPublishedDoi;
  const title = useArxivTitle ? ax!.title : r.title;
  const surname = useArxivTitle ? firstSurname(ax!.authors) ?? ownSurname : ownSurname;

  let cands: CrossrefCandidate[] = [];
  let searched = false;
  const search = async () => {
    if (!searched) {
      cands = await crossrefAuthorTitleSearch(title, surname);
      searched = true;
    }
  };
  if (!hasPublishedDoi || preprint || placeholder || deep) await search();
  let confident = cands.filter((c) => isConfident(c, surname, r.year, title));
  let published = pickBest(confident, true);
  let preprintMatch = pickBest(confident, false);

  // Authors sometimes record the published DOI on arXiv even when the paper was retitled.
  if (!published && ax?.doi) {
    const declared = await crossrefDoiRecord(ax.doi, title, surname);
    // Require real title overlap: authors also list DOIs of related papers (ELEPHANT -> the Science paper).
    if (declared?.published && declared.score >= 0.5) published = declared;
  }

  if (hasPublishedDoi) {
    // Verify the stored DOI is real and points at this work.
    const stored = await crossrefDoiRecord(r.doi!, title, surname);
    if (stored && stored.score >= 0.6) {
      if (published && published.doi.toLowerCase() !== r.doi!.toLowerCase() && published.score > stored.score + 0.1) {
        finding.issues.push("doi_differs_from_match");
      } else {
        published = stored;
      }
    } else if (stored) {
      // The DOI resolves to a differently titled work: wrong DOI, or a descriptive stub title?
      await search();
      confident = cands.filter((c) => isConfident(c, surname, r.year, title));
      const alt = pickBest(confident, true);
      const shared = (ctx.doiCounts.get(r.doi!.toLowerCase()) ?? 0) > 1;
      if (alt && alt.doi.toLowerCase() !== r.doi!.toLowerCase()) {
        published = alt;
        finding.issues.push("wrong_doi");
      } else if (!shared && (stored.surname_match || (!surname && stored.score >= 0.25))) {
        published = stored;
        finding.issues.push("descriptive_title");
      } else if (shared) {
        finding.issues.push("wrong_doi");
        finding.drop_doi = true;
      } else {
        finding.issues.push("doi_title_mismatch");
      }
    }
  }

  // Corpus records with no identifier at all: try arXiv by title.
  const lacksId = !r.doi || finding.drop_doi;
  if (!published && lacksId && !ax && r.origin === "corpus" && title.split(/\s+/).length >= 3) {
    const hit = await arxivTitleSearch(title, surname);
    if (hit) {
      ax = hit;
      finding.issues.push("missing_arxiv_id");
      if (hit.doi) {
        const declared = await crossrefDoiRecord(hit.doi, hit.title, firstSurname(hit.authors));
        if (declared?.published && declared.score >= 0.5) published = declared;
      }
    }
  }

  // No Crossref published DOI: ask OpenAlex whether a venue version exists (TMLR, ICLR, ICML...).
  if (!published && (preprint || ax)) {
    const venue = await openAlexVenueVersion(ax?.title ?? title, ax ? firstSurname(ax.authors) : surname);
    if (venue?.doi) {
      const viaDoi = await crossrefDoiRecord(venue.doi, title, surname);
      if (viaDoi && viaDoi.published && viaDoi.score >= 0.78) published = viaDoi;
      else finding.venue_version = venue;
    } else if (venue) {
      finding.venue_version = venue;
    }
  }

  // Preprint DOIs that Crossref knows (SSRN, PsyArXiv...) give the real title and authors.
  if (!published && !ax && !preprintMatch && r.doi && isPreprintDoi(r.doi)) {
    const pre = await crossrefDoiRecord(r.doi, title, surname);
    if (pre) preprintMatch = pre;
  }

  if (published) finding.canonical = published;
  if (preprintMatch) finding.preprint_match = preprintMatch;
  if (ax) finding.arxiv = ax;

  const doiChanges = finding.issues.includes("wrong_doi");
  if (published && preprint && !doiChanges) finding.issues.push("preprint_has_published_version");
  else if (published && !r.doi) finding.issues.push("missing_doi");
  else if (!published && finding.venue_version) finding.issues.push("preprint_published_no_doi");
  else if (!published && (ax || preprintMatch)) finding.issues.push("preprint_only");

  if (!published && !finding.venue_version && (preprint || !r.doi)) {
    const possible = cands
      .filter((c) => c.published && !confident.includes(c) && isPossible(c, surname, r.year))
      .sort((a, b) => b.score - a.score)[0];
    if (possible) {
      finding.possible = possible;
      finding.issues.push("possible_published_version");
    }
  }

  // Best available source for the real title and authors.
  const reference = published ?? (ax ? { title: ax.title, authors: ax.authors } : preprintMatch);
  if (placeholder) finding.issues.push("placeholder_authors");
  if (reference && r.origin === "corpus" && !finding.issues.includes("descriptive_title")) {
    const a = r.title.toLowerCase().replace(/[^a-z0-9]+/g, "");
    const b = reference.title.toLowerCase().replace(/[^a-z0-9]+/g, "");
    if (a !== b && !b.startsWith(a)) finding.issues.push("shortened_title");
  }
  if (pdfNote) {
    finding.issues.push("pdf_is_preprint_copy");
    finding.pdf_note = pdfNote;
  }
  if (!published && !hasPublishedDoi && !preprintMatch && !ax && !finding.venue_version && !finding.possible) {
    finding.issues.push("no_crossref_match");
  }

  const has = (c: IssueCode) => finding.issues.includes(c);
  const fixable =
    has("preprint_has_published_version") ||
    has("missing_doi") ||
    has("wrong_doi") ||
    has("descriptive_title") ||
    has("missing_arxiv_id") ||
    (r.origin === "corpus" && Boolean(finding.drop_arxiv)) ||
    (r.origin === "corpus" && has("preprint_published_no_doi")) ||
    (has("placeholder_authors") && Boolean(reference));
  const reviewable =
    has("doi_differs_from_match") ||
    has("preprint_published_no_doi") ||
    has("possible_published_version") ||
    has("doi_title_mismatch") ||
    has("pdf_is_preprint_copy") ||
    has("shortened_title") ||
    has("placeholder_authors");
  finding.action = fixable ? "fix" : reviewable ? "review" : "info";
  return finding;
}

export async function runPool<T, R>(items: T[], concurrency: number, fn: (t: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let cursor = 0;
  let done = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const i = cursor++;
      out[i] = await fn(items[i], i);
      done++;
      if (done % 50 === 0 || done === items.length) process.stderr.write(`  audited ${done}/${items.length}\n`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return out;
}

export interface ZoteroSnapshot {
  items: ZoteroApiItem[];
  pdfByParent: Map<string, ZoteroApiItem>;
  userId: string;
}

export async function loadZoteroSnapshot(): Promise<ZoteroSnapshot> {
  const { userId } = await resolveZoteroUserId();
  const [t, a] = await Promise.all([
    fetchAllZoteroParallel<ZoteroApiItem>(`https://api.zotero.org/users/${userId}/items/top?itemType=-note`, "top-items"),
    fetchAllZoteroParallel<ZoteroApiItem>(
      `https://api.zotero.org/users/${userId}/items?itemType=attachment`,
      "attachments"
    ),
  ]);
  const pdfByParent = new Map<string, ZoteroApiItem>();
  for (const att of a.items) {
    if (att.data.deleted || !att.data.parentItem) continue;
    if (att.data.contentType !== "application/pdf" && !/\.pdf$/i.test(att.data.filename ?? "")) continue;
    // Prefer a non-preprint PDF when an item has several attachments.
    const prev = pdfByParent.get(att.data.parentItem);
    const isPre = (x: ZoteroApiItem) => /arxiv|preprint/i.test(`${x.data.title ?? ""} ${x.data.url ?? ""}`);
    if (!prev || (isPre(prev) && !isPre(att))) pdfByParent.set(att.data.parentItem, att);
  }
  const items = t.items.filter(
    (it) => !it.data.deleted && it.data.itemType !== "attachment" && it.data.itemType !== "note"
  );
  return { items, pdfByParent, userId };
}

function zoteroToInput(z: ZoteroApiItem, pdfByParent: Map<string, ZoteroApiItem>): AuditInput {
  const d = z.data;
  const pdf = pdfByParent.get(z.key);
  return {
    origin: "zotero",
    id: z.key,
    title: d.title ?? "",
    authors: zoteroAuthors(z),
    year: parseYear(d.date),
    doi: normalizeDoi(d.DOI) ?? normalizeDoi(d.extra?.match(/^DOI:\s*(\S+)/im)?.[1]),
    url: d.url,
    itemType: d.itemType,
    arxivId: normalizeArxivId(`${d.url ?? ""} ${d.extra ?? ""} ${d.archiveID ?? ""} ${d.DOI ?? ""}`),
    zoteroItemKey: z.key,
    pdf: pdf ? { key: pdf.key, title: pdf.data.title, url: pdf.data.url, filename: pdf.data.filename } : undefined,
    extra: d.extra,
    libraryCatalog: d.libraryCatalog ?? d.repository,
  };
}

function paperToInput(p: Paper): AuditInput {
  return {
    origin: "corpus",
    id: p.id,
    title: p.title,
    authors: p.authors ?? [],
    year: p.year ?? null,
    doi: p.doi,
    url: p.url,
    arxivId: p.arxiv_id ?? normalizeArxivId(p.doi?.startsWith("10.48550/") ? p.doi.replace(/^10\.48550\/arxiv\./i, "arXiv:") : ""),
    zoteroItemKey: p.zotero_item_key,
    zoteroStatus: p.zotero_status,
  };
}

export interface AuditOptions {
  source?: "corpus" | "zotero" | "both";
  author?: string;
  title?: string;
  only?: string;
  limit?: number;
  deep?: boolean;
  apply?: boolean;
  zoteroWrite?: boolean;
  concurrency?: number;
}

export interface AuditResult {
  generated_at: string;
  scanned: { corpus: number; zotero: number };
  counts: Record<string, number>;
  applied?: { corpus_records_updated: number; zotero_links_added: number; zotero_items_tagged: number };
  report_md: string;
  report_json: string;
  findings: AuditFinding[];
}

function matchesFilter(r: AuditInput, opts: AuditOptions): boolean {
  if (opts.only && r.id !== opts.only) return false;
  if (opts.author) {
    const want = opts.author.toLowerCase();
    if (!r.authors.some((a) => a.toLowerCase().includes(want))) return false;
  }
  if (opts.title && titleMatchScore(opts.title, r.title) < 0.5 && !r.title.toLowerCase().includes(opts.title.toLowerCase())) {
    return false;
  }
  return true;
}

export async function runMetadataAudit(opts: AuditOptions = {}): Promise<AuditResult> {
  const source = opts.source ?? "both";
  const papers = loadPapers();
  const useZotero = source !== "corpus";
  const needZoteroSnapshot = true; // corpus-only audits still use Zotero to find unlinked copies

  let snapshot: ZoteroSnapshot | undefined;
  if (needZoteroSnapshot) {
    try {
      snapshot = await loadZoteroSnapshot();
    } catch (err) {
      if (useZotero) throw err;
      process.stderr.write(`Zotero unavailable (${String(err)}); skipping Zotero linking.\n`);
    }
  }

  let inputs: AuditInput[] = [];
  if (source !== "zotero") {
    inputs.push(...papers.filter((p) => p.work_type !== "book" && p.work_type !== "policy").map(paperToInput));
  }
  if (useZotero && snapshot) {
    inputs.push(
      ...snapshot.items
        .filter((z) => !["book", "webpage", "computerProgram", "dataset", "blogPost", "videoRecording", "podcast"].includes(z.data.itemType))
        .map((z) => zoteroToInput(z, snapshot!.pdfByParent))
    );
  }
  inputs = inputs.filter((r) => r.title && matchesFilter(r, opts));
  if (opts.limit && opts.limit > 0) inputs = inputs.slice(0, opts.limit);

  const arxivIds = inputs.map((r) => r.arxivId).filter((x): x is string => Boolean(x));
  process.stderr.write(`Fetching ${new Set(arxivIds).size} arXiv records by ID...\n`);
  const arxiv = await fetchArxivMeta(arxivIds);
  const doiCounts = new Map<string, number>();
  for (const r of inputs) {
    if (!r.doi) continue;
    const k = `${r.origin}:${r.doi.toLowerCase()}`;
    doiCounts.set(k, (doiCounts.get(k) ?? 0) + 1);
  }
  const arxivCounts = new Map<string, number>();
  for (const r of inputs) {
    if (r.arxivId) arxivCounts.set(`${r.origin}:${r.arxivId}`, (arxivCounts.get(`${r.origin}:${r.arxivId}`) ?? 0) + 1);
  }
  const ctxFor = (r: AuditInput): AuditContext => ({
    deep: Boolean(opts.deep),
    arxiv,
    arxivShared: (arxivCounts.get(`${r.origin}:${r.arxivId}`) ?? 0) > 1,
    doiCounts: new Map([[r.doi?.toLowerCase() ?? "", doiCounts.get(`${r.origin}:${r.doi?.toLowerCase()}`) ?? 0]]),
  });
  // Human decisions: data/audit_reviewed.json maps a record id to issue codes that were checked and dismissed.
  const reviewedPath = path.join(PATHS.dataDir, "audit_reviewed.json");
  const reviewed: Record<string, string[]> = fs.existsSync(reviewedPath)
    ? JSON.parse(fs.readFileSync(reviewedPath, "utf8"))
    : {};

  process.stderr.write(`Auditing ${inputs.length} records against Crossref (author + title)...\n`);
  const findings = await runPool(inputs, Math.max(1, Math.min(6, opts.concurrency ?? 3)), async (r) => {
    try {
      return await auditOne(r, ctxFor(r));
    } catch {
      return {
        origin: r.origin, id: r.id, title: r.title, authors: r.authors, year: r.year,
        current_doi: r.doi, current_url: r.url, item_type: r.itemType,
        issues: ["lookup_failed"], action: "review", zotero_item_key: r.zoteroItemKey,
      } satisfies AuditFinding;
    }
  });
  for (const f of findings) {
    const dismissed = reviewed[f.id];
    if (!dismissed || dismissed[0] === "_comment") continue;
    f.issues = f.issues.filter((i) => !dismissed.includes(i));
    if (dismissed.includes("possible_published_version")) delete f.possible;
    if (!f.issues.some((i) => !["preprint_only", "no_crossref_match"].includes(i))) f.action = "info";
  }
  if (lookupFailures) process.stderr.write(`  ${lookupFailures} lookups failed after retries (reported as lookup_failed)\n`);

  // Cross-link: corpus records that are not linked to Zotero, but whose DOI (stored or found) is in Zotero.
  if (snapshot) {
    const zByDoi = new Map<string, ZoteroApiItem>();
    for (const z of snapshot.items) {
      const doi = normalizeDoi(z.data.DOI) ?? normalizeDoi(z.data.extra?.match(/^DOI:\s*(\S+)/im)?.[1]);
      if (doi) zByDoi.set(doi.toLowerCase(), z);
    }
    for (const f of findings.filter((x) => x.origin === "zotero" && x.canonical)) {
      const z = snapshot.items.find((it) => it.key === f.id);
      if (z && !zByDoi.has(f.canonical!.doi.toLowerCase())) zByDoi.set(f.canonical!.doi.toLowerCase(), z);
    }
    const linkedKeys = new Set(papers.map((p) => p.zotero_item_key).filter(Boolean));
    for (const f of findings.filter((x) => x.origin === "corpus")) {
      const p = papers.find((x) => x.id === f.id);
      if (!p || p.zotero_item_key) continue;
      const dois = [f.current_doi, f.canonical?.doi].filter((d): d is string => Boolean(d)).map((d) => d.toLowerCase());
      const z = dois.map((d) => zByDoi.get(d)).find(Boolean);
      if (z && !linkedKeys.has(z.key)) {
        linkedKeys.add(z.key);
        f.issues.push("in_zotero_not_linked");
        f.zotero_link_target = {
          item_key: z.key,
          pdf_key: snapshot.pdfByParent.get(z.key)?.key,
          title: z.data.title ?? "",
        };
        f.action = "fix";
      }
    }
  }

  const flagged = findings.filter((f) => f.issues.length > 0);
  const counts: Record<string, number> = {};
  for (const f of flagged) for (const i of f.issues) counts[`${f.origin}:${i}`] = (counts[`${f.origin}:${i}`] ?? 0) + 1;

  let applied: AuditResult["applied"];
  if (opts.apply || opts.zoteroWrite) {
    applied = { corpus_records_updated: 0, zotero_links_added: 0, zotero_items_tagged: 0 };
    if (opts.apply) {
      const res = applyCorpusFixes(papers, flagged);
      applied.corpus_records_updated = res.updated;
      applied.zotero_links_added = res.linked;
    }
    if (opts.zoteroWrite && snapshot) {
      applied.zotero_items_tagged = await writeZoteroFlags(snapshot, flagged);
    }
  }

  const generated_at = new Date().toISOString();
  const report_md = path.join(PATHS.researchDir, "metadata_audit.md");
  const report_json = path.join(PATHS.dataDir, "metadata_audit.json");
  ensureDir(PATHS.researchDir);
  const partial = Boolean(opts.only || opts.author || opts.title || opts.limit);
  if (!partial) {
    fs.writeFileSync(report_json, JSON.stringify({ generated_at, counts, findings: flagged }, null, 1) + "\n", "utf8");
    fs.writeFileSync(report_md, renderReport(flagged, generated_at, inputs), "utf8");
  }

  return {
    generated_at,
    scanned: {
      corpus: inputs.filter((i) => i.origin === "corpus").length,
      zotero: inputs.filter((i) => i.origin === "zotero").length,
    },
    counts,
    applied,
    report_md: partial ? "(not written for filtered runs)" : path.relative(PATHS.repoRoot, report_md),
    report_json: partial ? "(not written for filtered runs)" : path.relative(PATHS.repoRoot, report_json),
    findings: flagged,
  };
}

function applyCorpusFixes(papers: Paper[], findings: AuditFinding[]): { updated: number; linked: number } {
  const byId = new Map(papers.map((p) => [p.id, p]));
  const now = new Date().toISOString();
  let updated = 0;
  let linked = 0;
  for (const f of findings) {
    if (f.origin !== "corpus" || f.action !== "fix") continue;
    const p = byId.get(f.id);
    if (!p) continue;
    const before = JSON.stringify(p);
    const has = (c: IssueCode) => f.issues.includes(c);
    const c = f.canonical;
    const keepArxivId = () => {
      if (p.doi && /^10\.48550\/arxiv\./i.test(p.doi) && !p.arxiv_id) {
        p.arxiv_id = normalizeArxivId(p.doi.replace(/^10\.48550\/arxiv\./i, "arXiv:"));
      }
    };

    // 1. DOI: swap in the published DOI, or drop one that belongs to another paper.
    const doiOwner = c ? papers.find((o) => o.id !== p.id && o.doi?.toLowerCase() === c.doi.toLowerCase()) : undefined;
    if (doiOwner) {
      // The published version is already its own corpus record: report the duplicate, do not copy the DOI.
      process.stderr.write(`  ${p.id}: published DOI ${c!.doi} already belongs to ${doiOwner.id} (likely duplicate); not applied\n`);
    } else if (c && (has("missing_doi") || has("preprint_has_published_version") || has("wrong_doi"))) {
      keepArxivId();
      p.doi = c.doi;
      p.url = `https://doi.org/${c.doi}`;
      if (c.venue) p.venue = c.venue;
      if (c.year) p.year = c.year;
      if (p.version_status === "preprint_only") p.version_status = "preprint_fulltext_published_meta";
    } else if (has("wrong_doi") && f.drop_doi) {
      delete p.doi;
      if (p.url?.includes("doi.org/")) delete p.url;
    }

    if (f.drop_arxiv) delete p.arxiv_id;

    // 2. arXiv identity for records that had none (or lost a wrong DOI).
    if (f.arxiv && !p.arxiv_id) p.arxiv_id = f.arxiv.id;
    if (f.arxiv && !p.doi) {
      p.doi = `10.48550/arxiv.${f.arxiv.id}`;
      if (!p.url) p.url = `https://arxiv.org/abs/${f.arxiv.id}`;
      if (!p.year && f.arxiv.year) p.year = f.arxiv.year;
    }

    // 3. Published at a venue that issues no DOI (ICLR, ICML, TMLR...): record venue and landing page.
    if (!c && f.venue_version) {
      keepArxivId();
      p.venue = f.venue_version.venue;
      if (f.venue_version.url) p.url = f.venue_version.url;
      if (p.version_status === "preprint_only") p.version_status = "preprint_fulltext_published_meta";
    }

    // 4. Real title and authors, from the published record, else arXiv, else the preprint server.
    const ref = c ?? (f.arxiv ? { title: f.arxiv.title, authors: f.arxiv.authors } : f.preprint_match);
    if (ref) {
      if (has("placeholder_authors") && ref.authors.length) p.authors = ref.authors;
      // Adopt the real title when the stored one was a stub; a title that sits beside an already
      // verified DOI and real authors usually came from the PDF and is kept (listed for review).
      const stubTitle =
        has("descriptive_title") || has("placeholder_authors") || has("missing_doi") ||
        has("preprint_has_published_version") || has("wrong_doi") || has("missing_arxiv_id");
      if (stubTitle && has("shortened_title") || has("descriptive_title")) p.title = ref.title;
    }
    if (c) {
      if (!p.venue && c.venue) p.venue = c.venue;
      if (!p.year && c.year) p.year = c.year;
    }

    if (f.zotero_link_target) {
      p.zotero_item_key = f.zotero_link_target.item_key;
      p.zotero_pdf_key = f.zotero_link_target.pdf_key;
      p.zotero_status = f.zotero_link_target.pdf_key ? "in_zotero_pdf" : "in_zotero_no_pdf";
      linked++;
    }
    if (JSON.stringify(p) !== before) {
      p.updated_at = now;
      updated++;
    }
  }
  if (updated) {
    savePapers(papers);
    rebuildSqliteIndex();
  }
  return { updated, linked };
}

const AUDIT_TAG = "audit:published-version-available";

/** Tag Zotero items that need a human to swap in the published version. Never changes item type, title or creators. */
async function writeZoteroFlags(snapshot: ZoteroSnapshot, findings: AuditFinding[]): Promise<number> {
  const headers = { ...getZoteroHeaders(), "Content-Type": "application/json" };
  let tagged = 0;
  for (const f of findings) {
    if (f.origin !== "zotero" || !f.canonical) continue;
    if (!f.issues.includes("preprint_has_published_version") && !f.issues.includes("missing_doi")) continue;
    const z = snapshot.items.find((it) => it.key === f.id);
    if (!z) continue;
    const tags = [...(z.data.tags ?? [])];
    if (tags.some((t) => t.tag === AUDIT_TAG)) continue;
    tags.push({ tag: AUDIT_TAG });
    const line = `Published version DOI: ${f.canonical.doi}`;
    const extra = (z.data.extra ?? "").includes(line) ? z.data.extra : [z.data.extra, line].filter(Boolean).join("\n");
    const res = await fetch(`https://api.zotero.org/users/${snapshot.userId}/items/${z.key}`, {
      method: "PATCH",
      headers: { ...headers, "If-Unmodified-Since-Version": String(z.version) },
      body: JSON.stringify({ tags, extra }),
    });
    if (res.status === 204) tagged++;
    else process.stderr.write(`  Zotero PATCH ${z.key} failed: HTTP ${res.status}\n`);
    await sleep(250);
  }
  return tagged;
}

function esc(s: string | undefined): string {
  return (s ?? "").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

function doiLink(doi?: string): string {
  return doi ? `[${doi}](https://doi.org/${doi})` : "none";
}

function renderReport(findings: AuditFinding[], generatedAt: string, inputs: AuditInput[]): string {
  const lines: string[] = [];
  lines.push("# Metadata audit: DOIs, preprints and shorthand records", "");
  lines.push(
    `Generated ${generatedAt.slice(0, 10)} by \`lit audit-dois\`. Scanned ${inputs.filter((i) => i.origin === "corpus").length} corpus records and ${inputs.filter((i) => i.origin === "zotero").length} Zotero items against Crossref (title in \`query.bibliographic\`, first-author surname in \`query.author\`).`,
    ""
  );
  lines.push(
    "Actions: **fix** = high-confidence correction (`lit audit-dois --apply` updates corpus records); **review** = needs a human look; **info** = nothing found.",
    ""
  );
  const order: IssueCode[] = [
    "in_zotero_not_linked",
    "preprint_has_published_version",
    "wrong_doi",
    "missing_doi",
    "missing_arxiv_id",
    "descriptive_title",
    "preprint_published_no_doi",
    "possible_published_version",
    "placeholder_authors",
    "doi_title_mismatch",
    "doi_differs_from_match",
    "pdf_is_preprint_copy",
    "shortened_title",
    "lookup_failed",
    "no_crossref_match",
    "preprint_only",
  ];
  for (const origin of ["corpus", "zotero"] as const) {
    const ofOrigin = findings.filter((f) => f.origin === origin);
    if (!ofOrigin.length) continue;
    lines.push(`## ${origin === "corpus" ? "Corpus records (data/papers.jsonl)" : "Zotero library items"}`, "");
    for (const code of order) {
      // Each record is listed once, under its most important issue.
      const rows = ofOrigin.filter((f) => order.find((c) => f.issues.includes(c)) === code);
      if (!rows.length) continue;
      lines.push(`### ${ISSUE_LABELS[code]} (${rows.length})`, "");
      lines.push("| Record | Title | Current DOI | Suggested DOI | Match | Other issues |", "|---|---|---|---|---|---|");
      for (const f of rows) {
        const c = f.canonical;
        const v = f.venue_version;
        const pz = f.possible;
        const match = c
          ? `${c.type}, score ${c.score}${c.surname_match ? ", author ✓" : ""}`
          : v
            ? `${v.venue}${v.url ? ` ([link](${v.url}))` : ""}`
            : pz
              ? `${doiLink(pz.doi)} "${esc(pz.title).slice(0, 80)}" (${pz.venue ?? pz.type}, score ${pz.score})`
              : f.preprint_match
                ? `preprint only: ${f.preprint_match.doi}`
                : "";
        const others = f.issues.filter((i) => i !== code).join(", ");
        const extra = f.zotero_link_target ? ` → Zotero ${f.zotero_link_target.item_key}` : f.pdf_note ? ` (${f.pdf_note})` : "";
        lines.push(
          `| \`${f.id}\` | ${esc(f.title).slice(0, 110)}${extra} | ${doiLink(f.current_doi)} | ${c && c.doi !== f.current_doi ? doiLink(c.doi) : ""} | ${esc(match)} | ${others} |`
        );
      }
      lines.push("");
    }
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Ad hoc lookup: "is this author+title published, under which DOI, and do I have it?"
// ---------------------------------------------------------------------------

export async function runLookup(opts: { title: string; author?: string; year?: number }): Promise<unknown> {
  const surname = opts.author ? firstSurname([opts.author]) ?? opts.author : undefined;
  const cands = await crossrefAuthorTitleSearch(opts.title, surname, 10);
  const papers = loadPapers();
  const byDoi = new Map(papers.filter((p) => p.doi).map((p) => [p.doi!.toLowerCase(), p.id]));
  const corpusTitleHits = papers
    .map((p) => ({ id: p.id, title: p.title, doi: p.doi, zotero_status: p.zotero_status, score: titleMatchScore(opts.title, p.title) }))
    .filter((p) => p.score >= 0.6)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);

  let zoteroHits: Array<{ key: string; itemType: string; title?: string; DOI?: string; url?: string }> = [];
  try {
    const { userId } = await resolveZoteroUserId();
    // Zotero quick search ANDs every word, so shorthand words ("LLMs") would hide the item:
    // search on the surname plus the leading title words, then rank locally.
    const words = opts.title.replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter((w) => w.length > 3).slice(0, 3);
    const queries = [[surname, ...words.slice(0, 2)], words].map((ws) => ws.filter(Boolean).join(" "));
    const seen = new Map<string, ZoteroApiItem>();
    for (const q of queries) {
      const res = await fetch(
        `https://api.zotero.org/users/${userId}/items/top?q=${encodeURIComponent(q)}&qmode=titleCreatorYear&limit=25`,
        { headers: getZoteroHeaders() }
      );
      if (res.ok) for (const z of (await res.json()) as ZoteroApiItem[]) seen.set(z.key, z);
    }
    zoteroHits = [...seen.values()]
      .map((z) => ({ z, score: titleMatchScore(opts.title, z.data.title ?? "") }))
      .filter((x) => x.score >= 0.5)
      .sort((a, b) => b.score - a.score)
      .slice(0, 5)
      .map(({ z }) => ({ key: z.key, itemType: z.data.itemType, title: z.data.title, DOI: z.data.DOI, url: z.data.url }));
  } catch {
    // Zotero optional for lookup
  }

  return {
    query: { title: opts.title, author_surname: surname, year: opts.year },
    crossref: cands
      .filter((c) => c.score >= 0.5)
      .map((c) => ({
        doi: c.doi,
        type: c.type,
        published: c.published,
        confident: isConfident(c, surname, opts.year ?? null),
        score: c.score,
        author_match: c.surname_match,
        year: c.year,
        venue: c.venue,
        title: c.title,
        first_authors: c.authors.slice(0, 3),
        in_corpus_as: byDoi.get(c.doi.toLowerCase()),
      })),
    corpus_title_matches: corpusTitleHits,
    zotero_matches: zoteroHits,
  };
}

// ---------------------------------------------------------------------------
// Manual override: "this paper's DOI is X". Pulls the official record from Crossref.
// ---------------------------------------------------------------------------

export async function runSetDoi(id: string, rawDoi: string): Promise<unknown> {
  const doi = normalizeDoi(rawDoi);
  if (!doi) throw new Error(`Not a DOI: ${rawDoi}`);
  const papers = loadPapers();
  const p = papers.find((x) => x.id === id);
  if (!p) throw new Error(`No paper with id ${id}`);
  const rec = await crossrefDoiRecord(doi, p.title, firstSurname(p.authors));
  if (!rec) throw new Error(`Crossref has no record for ${doi}`);
  const before = { title: p.title, authors: p.authors, doi: p.doi, venue: p.venue, year: p.year };
  if (p.doi && /^10\.48550\/arxiv\./i.test(p.doi) && !p.arxiv_id) {
    p.arxiv_id = normalizeArxivId(p.doi.replace(/^10\.48550\/arxiv\./i, "arXiv:"));
  }
  p.doi = rec.doi;
  p.url = `https://doi.org/${rec.doi}`;
  p.title = rec.title;
  if (rec.authors.length) p.authors = rec.authors;
  if (rec.venue) p.venue = rec.venue;
  if (rec.year) p.year = rec.year;
  if (p.version_status === "preprint_only") p.version_status = "preprint_fulltext_published_meta";
  p.updated_at = new Date().toISOString();
  savePapers(papers);
  rebuildSqliteIndex();
  return { id, before, after: { title: p.title, authors: p.authors, doi: p.doi, venue: p.venue, year: p.year } };
}
