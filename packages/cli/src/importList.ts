import fs from "node:fs";
import path from "node:path";
import { cachedFetchJson } from "./apis/http.ts";
import { PATHS, loadEnv, normalizeArxivId, normalizeDoi, normalizeTitle, slugifyCitekey } from "./config.ts";
import { disciplineFromVenue } from "./discipline.ts";
import { loadPapers, loadSearchRuns, writeSearchRuns, loadSearchRunHits, rebuildSqliteIndex, savePapers, saveSearchRunHits } from "./store.ts";
import {
  arxivTitleSearch,
  crossrefAuthorTitleSearch,
  crossrefDoiRecord,
  fetchArxivMeta,
  fetchJsonRetry,
  COMPANION_RE,
  isConfident,
  openAlexVenueVersion,
  pickBest,
  runPool,
  type ArxivMeta,
  type CrossrefCandidate,
} from "./audit.ts";
import { parseOpenAlexWork, type ApiWork, type OpenAlexWorkRaw } from "./apis/clients.ts";
import { NO_AUTHOR_DICE, firstSurname, isPreprintDoi, surnameMatches, titleDice, titleMatchScore } from "@lit-workbench/core/match";
import type { Discipline, Paper, ReadingTier, SearchRun, SearchRunHit, WorkType } from "@lit-workbench/core/schema";
import { storedAbstract } from "@lit-workbench/core/abstractPolicy";

// ---------------------------------------------------------------------------
// PRISMA known-item import of a curated citation list (CSV).
//
// Each row is resolved to its official record through open APIs, in this order:
//   identifiers in the row (DOI, arXiv, PMC, PubMed, publisher URLs)  ->  Crossref / arXiv / Semantic Scholar
//   otherwise author + title                                          ->  Crossref, OpenAlex, Semantic Scholar, arXiv
// Preprints are upgraded to the published version where one exists. Every row is then matched against the
// corpus (DOI, arXiv ID, Semantic Scholar ID, title + first author). The whole pass is logged as one
// PRISMA run (channel hand_import), with a hit per row recording how it was resolved, so the list's
// contribution shows in the PRISMA flow and report.
// ---------------------------------------------------------------------------

export interface ListRow {
  row: number;
  priority?: string;
  tier?: string;
  authors: string[];
  year: number | null;
  title: string;
  venue?: string;
  idText: string;
  studyType?: string;
  framing?: string;
  keyConcept?: string;
  keywords?: string;
  notes?: string;
  /** Title is a description in [brackets], not the paper's real title. */
  placeholderTitle: boolean;
}

export interface Resolution {
  status: "resolved" | "probable" | "unresolved" | "skipped";
  via: string;
  title: string;
  authors: string[];
  year: number | null;
  venue?: string;
  doi?: string;
  arxiv_id?: string;
  s2_id?: string;
  openalex_id?: string;
  isbn?: string;
  abstract?: string;
  oa_pdf_url?: string;
  url?: string;
  citation_count?: number;
  work_type: WorkType;
  published_upgrade?: string;
  warning?: string;
}

// ---------- CSV ----------

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((f) => f.trim()));
}

function splitAuthors(raw: string): string[] {
  const s = raw.trim();
  if (!s || /^\[?authors not given\]?$|^to source$/i.test(s)) return [];
  // "Bastani H; Bastani O" or "Greenhalgh T, Robert G, Macfarlane F" (Vancouver style: surname + initials).
  // A comma-separated list where every piece is "Surname Initials" (or "et al.") is split on the commas.
  const commaParts = s.split(/,\s*/);
  const vancouver = commaParts.every((t) => /^et al\.?$/i.test(t) || /^[\p{L}'’ -]+\s+[A-Za-z][A-Za-z.-]{0,5}(\s+Jr)?$/u.test(t));
  const parts = s.includes(";") ? s.split(";") : vancouver ? commaParts : [s];
  return parts
    .map((a) => a.replace(/\(.*?\)/g, "").trim())
    .filter((a) => a && !/^et al\.?$/i.test(a))
    .map((a) => {
      // "Bastani H" -> "H Bastani"? Keep "Surname Initials" but make it parseable as "Surname, Initials".
      const m = a.match(/^([\p{L}'’ -]+?)\s+([A-Za-z][A-Za-z.-]{0,5}(?:\s+Jr)?)$/u);
      if (m && m[2].length > 2 && /[a-z]{3}/.test(m[2])) return a; // "Gaole He"-style full names stay as they are
      return m ? `${m[1]}, ${m[2]}` : a;
    });
}

export function readCitationCsv(file: string): ListRow[] {
  const [header, ...rows] = parseCsv(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
  const col = (name: string) => header.findIndex((h) => h.trim().toLowerCase() === name.toLowerCase());
  const get = (r: string[], name: string) => {
    const i = col(name);
    return i >= 0 ? (r[i] ?? "").trim() : "";
  };
  if (col("Title") < 0) throw new Error(`${file}: no Title column`);
  return rows.map((r, idx) => {
    const title = get(r, "Title");
    const yearMatch = get(r, "Year").match(/\b(19|20)\d{2}\b/);
    return {
      row: idx + 2,
      priority: get(r, "Priority") || undefined,
      tier: get(r, "Tier") || undefined,
      authors: splitAuthors(get(r, "Authors")),
      year: yearMatch ? Number(yearMatch[0]) : null,
      title: title.replace(/^\[|\]$/g, "").trim(),
      venue: get(r, "Venue") || undefined,
      idText: `${get(r, "DOI_or_URL")} ${get(r, "Venue")}`,
      studyType: get(r, "Study_type") || undefined,
      framing: get(r, "Framing_camp") || undefined,
      keyConcept: get(r, "Key_concept") || undefined,
      keywords: get(r, "Keywords") || undefined,
      notes: get(r, "Notes") || undefined,
      placeholderTitle: /^\[.*\]$/.test(title),
    };
  });
}

// ---------- identifiers ----------

interface RowIds {
  doi?: string;
  arxiv?: string;
  pmcid?: string;
  pmid?: string;
  isbn?: string;
}

export function extractIds(text: string): RowIds {
  const ids: RowIds = {};
  const t = text.replace(/%2F/gi, "/");
  const doiM = t.match(/\b(10\.\d{4,9}\/[^\s"<>|]+)/);
  if (doiM) ids.doi = normalizeDoi(doiM[1].replace(/\/(abstract|full|pdf|epdf)$/i, ""));
  const nature = t.match(/nature\.com\/articles\/(s\d{5}-\d{3}-\d{5}-\w)/i);
  if (!ids.doi && nature) ids.doi = `10.1038/${nature[1].toLowerCase()}`;
  const acl = t.match(/aclanthology\.org\/([\w.-]+?)\/?(?:\s|$|\.pdf)/i);
  if (!ids.doi && acl) ids.doi = `10.18653/v1/${acl[1].toLowerCase()}`;
  const ax = t.match(/(?:arxiv\.org\/(?:abs|pdf)\/|alphaxiv\.org\/(?:overview|abs)\/|arxiv[:\s]+)(\d{4}\.\d{4,5})/i);
  if (ax) ids.arxiv = normalizeArxivId(`arXiv:${ax[1]}`);
  if (ids.doi && /^10\.48550\/arxiv\./i.test(ids.doi)) {
    ids.arxiv = ids.arxiv ?? normalizeArxivId(ids.doi.replace(/^10\.48550\/arxiv\./i, "arXiv:"));
    delete ids.doi;
  }
  const pmc = t.match(/\bPMC(\d{5,9})\b/);
  if (pmc) ids.pmcid = `PMC${pmc[1]}`;
  const pmid = t.match(/pubmed\.ncbi\.nlm\.nih\.gov\/(\d{6,9})/i);
  if (pmid) ids.pmid = pmid[1];
  const isbn = t.match(/ISBN[:\s]*((?:97[89])?[\d-]{9,16}[\dX])/i);
  if (isbn) ids.isbn = isbn[1].replace(/-/g, "");
  return ids;
}

// ---------- resolvers ----------

function fromCrossref(c: CrossrefCandidate, via: string): Resolution {
  return {
    status: "resolved",
    via,
    title: c.title.replace(/([a-z])1$/, "$1"), // Crossref sometimes keeps a footnote marker ("...Dissent1")
    authors: c.authors,
    year: c.year,
    venue: c.venue,
    doi: c.doi,
    url: `https://doi.org/${c.doi}`,
    work_type: workTypeFromCrossref(c.type),
  };
}

function workTypeFromCrossref(type?: string): WorkType {
  if (type === "book" || type === "monograph" || type === "edited-book" || type === "reference-book") return "book";
  if (type === "book-chapter" || type === "reference-entry") return "chapter";
  if (type === "report" || type === "report-component") return "tech_report";
  if (type === "dissertation") return "thesis";
  return "paper";
}

function fromApiWork(w: ApiWork, via: string): Resolution {
  return {
    status: "resolved",
    via,
    title: w.title,
    authors: w.authors,
    year: w.year,
    venue: w.venue,
    doi: w.doi && !isPreprintDoi(w.doi) ? w.doi : undefined,
    arxiv_id: w.arxiv_id ?? (w.doi && /^10\.48550\/arxiv\./i.test(w.doi) ? normalizeArxivId(w.doi.replace(/^10\.48550\/arxiv\./i, "arXiv:")) : undefined),
    s2_id: w.s2_id,
    openalex_id: w.openalex_id,
    abstract: w.abstract,
    oa_pdf_url: w.oa_pdf_url,
    url: w.url,
    citation_count: w.citation_count,
    work_type: "paper",
  };
}

function fromArxiv(a: ArxivMeta, via: string): Resolution {
  return {
    status: "resolved",
    via,
    title: a.title,
    authors: a.authors,
    year: a.year,
    venue: "arXiv",
    arxiv_id: a.id,
    url: `https://arxiv.org/abs/${a.id}`,
    oa_pdf_url: `https://arxiv.org/pdf/${a.id}`,
    abstract: a.abstract,
    work_type: "paper",
  };
}

interface S2Paper {
  paperId?: string;
  title?: string;
  authors?: Array<{ name?: string }>;
  year?: number;
  venue?: string;
  abstract?: string;
  citationCount?: number;
  externalIds?: { DOI?: string; ArXiv?: string; PubMed?: string; PubMedCentral?: string };
  openAccessPdf?: { url?: string };
  url?: string;
  matchScore?: number;
}

/** One Semantic Scholar call (http.ts already throttles and backs off); no second retry layer on top. */
async function s2Json<T>(url: string): Promise<T | null> {
  const res = await cachedFetchJson<T>(url, { timeoutMs: 30000, headers: { "x-api-key": loadEnv().semanticScholarApiKey ?? "" } });
  return res.ok ? res.data : null;
}

const S2_FIELDS = "paperId,title,authors,year,venue,abstract,citationCount,externalIds,openAccessPdf,url";

function s2ToApiWork(p: S2Paper): ApiWork | null {
  if (!p.title) return null;
  return {
    source: "semantic-scholar",
    title: p.title,
    authors: (p.authors ?? []).map((a) => a.name ?? "").filter(Boolean),
    year: p.year ?? null,
    venue: p.venue || undefined,
    doi: normalizeDoi(p.externalIds?.DOI),
    s2_id: p.paperId,
    arxiv_id: normalizeArxivId(p.externalIds?.ArXiv),
    abstract: p.abstract,
    citation_count: p.citationCount,
    oa_pdf_url: p.openAccessPdf?.url,
    url: p.url,
  };
}

async function s2Get(id: string): Promise<ApiWork | null> {
  if (!loadEnv().semanticScholarApiKey) return null;
  try {
    const p = await s2Json<S2Paper>(
      `https://api.semanticscholar.org/graph/v1/paper/${encodeURIComponent(id)}?fields=${S2_FIELDS}`
    );
    return p ? s2ToApiWork(p) : null;
  } catch {
    return null;
  }
}

/** Semantic Scholar's title matcher: one best match with a score. */
async function s2TitleMatch(title: string): Promise<ApiWork | null> {
  if (!loadEnv().semanticScholarApiKey) return null;
  try {
    const res = await s2Json<{ data?: S2Paper[] }>(
      `https://api.semanticscholar.org/graph/v1/paper/search/match?query=${encodeURIComponent(title.slice(0, 250))}&fields=${S2_FIELDS}`
    );
    const p = res?.data?.[0];
    return p ? s2ToApiWork(p) : null;
  } catch {
    return null;
  }
}

async function s2Search(query: string, limit = 5): Promise<ApiWork[]> {
  if (!loadEnv().semanticScholarApiKey) return [];
  try {
    const res = await s2Json<{ data?: S2Paper[] }>(
      `https://api.semanticscholar.org/graph/v1/paper/search?query=${encodeURIComponent(query.slice(0, 250))}&limit=${limit}&fields=${S2_FIELDS}`
    );
    return (res?.data ?? []).map(s2ToApiWork).filter((w): w is ApiWork => Boolean(w));
  } catch {
    return [];
  }
}

async function openAlexGet(id: string): Promise<ApiWork | null> {
  const { contactEmail } = loadEnv();
  try {
    const w = await fetchJsonRetry<OpenAlexWorkRaw>(
      `https://api.openalex.org/works/${id}?mailto=${encodeURIComponent(contactEmail)}`
    );
    return w ? parseOpenAlexWork(w) : null;
  } catch {
    return null;
  }
}

/** Free-text OpenAlex search (title, abstract and full text), for description-style rows. */
async function openAlexSearchText(text: string): Promise<ApiWork[]> {
  const { contactEmail } = loadEnv();
  try {
    const res = await fetchJsonRetry<{ results?: OpenAlexWorkRaw[] }>(
      `https://api.openalex.org/works?search=${encodeURIComponent(text.replace(/[,:;|!?[\]]/g, " ").slice(0, 200))}&per-page=10&mailto=${encodeURIComponent(contactEmail)}`
    );
    return (res?.results ?? []).map(parseOpenAlexWork).filter((w): w is ApiWork => Boolean(w));
  } catch {
    return [];
  }
}

async function openAlexTitleSearch(title: string): Promise<ApiWork[]> {
  const { contactEmail } = loadEnv();
  const q = title.replace(/[,:;|!?]/g, " ").slice(0, 200);
  try {
    const res = await fetchJsonRetry<{ results?: OpenAlexWorkRaw[] }>(
      `https://api.openalex.org/works?filter=title.search:${encodeURIComponent(q)}&per-page=8&mailto=${encodeURIComponent(contactEmail)}`
    );
    return (res?.results ?? []).map(parseOpenAlexWork).filter((w): w is ApiWork => Boolean(w));
  } catch {
    return [];
  }
}

/** Accept a title-search hit only when the title is close and the first author agrees (or the title is near-identical). */
function acceptable(row: ListRow, w: { title: string; authors: string[]; year: number | null }): boolean {
  // A review of, reply to or erratum for a work is not the work itself.
  if (COMPANION_RE.test(row.title.trim()) !== COMPANION_RE.test(w.title.trim())) return false;
  const score = titleMatchScore(row.title, w.title);
  const surname = firstSurname(row.authors);
  if (row.year && w.year && (w.year < row.year - 3 || w.year > row.year + 3)) return false;
  if (surname && surnameMatches(surname, w.authors)) return score >= 0.8;
  return titleDice(row.title, w.title) >= NO_AUTHOR_DICE;
}

/** Same work? Used to check a DOI from the list really is this paper. */
function sameWork(row: ListRow, w: { title: string; authors: string[] }): boolean {
  if (row.placeholderTitle) return !firstSurname(row.authors) || surnameMatches(firstSurname(row.authors), w.authors);
  const score = titleMatchScore(row.title, w.title);
  return score >= 0.6 || (score >= 0.35 && surnameMatches(firstSurname(row.authors), w.authors));
}

function isBookRow(row: ListRow): boolean {
  return /\bbook\b/i.test(row.studyType ?? "") && !/chapter/i.test(row.studyType ?? "");
}

const BOOK_TYPES = new Set(["book", "monograph", "edited-book", "reference-book", "book-set", "book-series"]);

/** A list row marked as a book must resolve to a book: a journal article with the same title is a review of it. */
function typeFits(row: ListRow, crossrefType?: string): boolean {
  return !isBookRow(row) || BOOK_TYPES.has(crossrefType ?? "");
}

/**
 * OpenAlex and Semantic Scholar sometimes attach a related paper's DOI to a preprint (the DOI the
 * authors listed on arXiv, e.g. the ELEPHANT preprint carrying the Science paper's DOI). Keep a DOI
 * only when Crossref's record for it has the same title.
 */
async function withVerifiedDoi(r: Resolution): Promise<Resolution> {
  if (!r.doi) return r;
  const rec = await crossrefDoiRecord(r.doi, r.title, firstSurname(r.authors));
  if (rec && titleMatchScore(r.title, rec.title) >= 0.6) return r;
  const note = `dropped DOI ${r.doi}: it belongs to "${(rec?.title ?? "an unresolvable record").slice(0, 80)}"`;
  return { ...r, doi: undefined, warning: [r.warning, note].filter(Boolean).join("; ") };
}

/** Upgrade a preprint resolution to the published version when one exists. */
async function upgradeToPublished(res: Resolution, arxivMeta?: ArxivMeta): Promise<Resolution> {
  if (res.doi && !isPreprintDoi(res.doi)) return res;
  const surname = firstSurname(res.authors);
  if (arxivMeta?.doi) {
    const declared = await crossrefDoiRecord(arxivMeta.doi, res.title, surname);
    if (declared?.published && declared.score >= 0.5) {
      return { ...fromCrossref(declared, res.via), arxiv_id: res.arxiv_id, published_upgrade: "author-declared DOI on arXiv", abstract: res.abstract, oa_pdf_url: res.oa_pdf_url, s2_id: res.s2_id };
    }
  }
  const cands = await crossrefAuthorTitleSearch(res.title, surname);
  const pub = pickBest(cands.filter((c) => isConfident(c, surname, res.year, res.title)), true);
  if (pub) {
    return { ...fromCrossref(pub, res.via), arxiv_id: res.arxiv_id, published_upgrade: `Crossref: ${pub.venue ?? pub.type}`, abstract: res.abstract, oa_pdf_url: res.oa_pdf_url, s2_id: res.s2_id };
  }
  const venue = await openAlexVenueVersion(res.title, surname);
  if (venue) {
    if (venue.doi) {
      const viaDoi = await crossrefDoiRecord(venue.doi, res.title, surname);
      if (viaDoi?.published && viaDoi.score >= 0.78) {
        return { ...fromCrossref(viaDoi, res.via), arxiv_id: res.arxiv_id, published_upgrade: `OpenAlex: ${venue.venue}`, abstract: res.abstract, oa_pdf_url: res.oa_pdf_url, s2_id: res.s2_id };
      }
    }
    return { ...res, venue: venue.venue, url: venue.url ?? res.url, published_upgrade: `published at ${venue.venue} (no DOI)` };
  }
  return res;
}

export async function resolveRow(row: ListRow, arxivCache: Map<string, ArxivMeta>): Promise<Resolution> {
  const ids = extractIds(row.idText);
  const surname = firstSurname(row.authors);
  let warning: string | undefined;

  if (!row.title || /^to source$/i.test(row.authors.join(" ")) || /^disability studies source/i.test(row.title)) {
    return { status: "skipped", via: "no citation given", title: row.title, authors: [], year: null, work_type: "paper" };
  }

  // 1. A DOI in the row: take the Crossref record if it is the same work.
  if (ids.doi) {
    const rec = await crossrefDoiRecord(ids.doi, row.title, surname);
    if (rec && sameWork(row, rec) && typeFits(row, rec.type)) {
      const r = fromCrossref(rec, "DOI in list -> Crossref");
      return rec.published ? r : upgradeToPublished(r);
    }
    if (rec && row.placeholderTitle) {
      return { ...fromCrossref(rec, "DOI in list -> Crossref"), status: "probable", warning: "title in list is a description and the first author differs: check this is the paper meant" };
    }
    warning = rec
      ? `DOI ${ids.doi} in the list belongs to "${rec.title.slice(0, 80)}"; matched by author+title instead`
      : `DOI ${ids.doi} in the list did not resolve; matched by author+title instead`;
  }

  // 2. arXiv ID: arXiv's own record, then look for the published version.
  if (ids.arxiv) {
    const meta = arxivCache.get(ids.arxiv) ?? (await fetchArxivMeta([ids.arxiv])).get(ids.arxiv);
    if (meta && sameWork(row, meta)) {
      const r = fromArxiv(meta, "arXiv ID in list -> arXiv");
      return { ...(await upgradeToPublished(r, meta)), warning };
    }
    if (meta) warning = `arXiv ${ids.arxiv} in the list is "${meta.title.slice(0, 80)}"; matched by author+title instead`;
  }

  // 3. PubMed Central / PubMed IDs: Semantic Scholar, then OpenAlex.
  for (const [s2id, oaid] of [
    ids.pmcid ? [`PMCID:${ids.pmcid}`, `pmcid:${ids.pmcid}`] : undefined,
    ids.pmid ? [`PMID:${ids.pmid}`, `pmid:${ids.pmid}`] : undefined,
  ].filter((x): x is string[] => Boolean(x))) {
    // OpenAlex first (generous keyed allowance); Semantic Scholar's key allows one request per second.
    const w = (await openAlexGet(oaid)) ?? (await s2Get(s2id));
    if (w && sameWork(row, w)) {
      if (w.doi && !isPreprintDoi(w.doi)) {
        const rec = await crossrefDoiRecord(w.doi, w.title, firstSurname(w.authors));
        if (rec && titleMatchScore(w.title, rec.title) >= 0.6) return { ...fromCrossref(rec, `${s2id.split(":")[0]} in list -> Crossref`), s2_id: w.s2_id, abstract: w.abstract, warning };
      }
      return { ...fromApiWork(w, `${s2id.split(":")[0]} in list -> ${w.source}`), warning };
    }
  }

  // 4. Placeholder titles ("[Meta-analysis of ...]"): description search, never auto-accepted.
  if (row.placeholderTitle) {
    const query = [row.title, ...row.authors.slice(0, 1).map((a) => firstSurname([a]) ?? "")].join(" ");
    const fits = (w: ApiWork) =>
      surname && surnameMatches(surname, w.authors) && (!row.year || !w.year || Math.abs(w.year - row.year) <= 1);
    let hits = await openAlexSearchText(query);
    if (!hits.some(fits)) hits = [...hits, ...(await s2Search(query, 8))];
    const best = hits.find(
      (w) => surname && surnameMatches(surname, w.authors) && (!row.year || !w.year || Math.abs(w.year - row.year) <= 1)
    );
    if (best) return { ...fromApiWork(best, `description search -> ${best.source}`), status: "probable", warning: "title in list is a description: check this is the paper meant" };
    return { status: "unresolved", via: "title in list is a description; no confident match", title: row.title, authors: row.authors, year: row.year, work_type: "paper", warning };
  }

  // 5. Author + title: Crossref (fielded), then OpenAlex, Semantic Scholar, arXiv.
  const cands = await crossrefAuthorTitleSearch(row.title, surname);
  const confident = cands.filter((c) => isConfident(c, surname, row.year, row.title) && typeFits(row, c.type));
  const pub = pickBest(confident, true);
  if (pub) return { ...fromCrossref(pub, "author+title -> Crossref"), warning };

  for (const w of await openAlexTitleSearch(row.title)) {
    if (acceptable(row, w)) {
      const r = await withVerifiedDoi(fromApiWork(w, "author+title -> OpenAlex"));
      if (r.doi) {
        const rec = await crossrefDoiRecord(r.doi, r.title, firstSurname(r.authors));
        if (rec && !typeFits(row, rec.type)) continue;
        if (rec) return { ...fromCrossref(rec, "author+title -> OpenAlex -> Crossref"), abstract: r.abstract, openalex_id: r.openalex_id, warning };
      }
      if (isBookRow(row)) continue; // no Crossref record to confirm it is the book itself
      return { ...(r.doi ? r : await upgradeToPublished(r)), warning };
    }
  }
  const s2 = isBookRow(row) ? null : await s2TitleMatch(row.title);
  if (s2 && acceptable(row, s2)) {
    const r = await withVerifiedDoi(fromApiWork(s2, "author+title -> Semantic Scholar"));
    return { ...(r.doi ? r : await upgradeToPublished(r)), warning };
  }
  const pre = isBookRow(row) ? undefined : pickBest(confident, false);
  if (pre) return { ...(await upgradeToPublished(fromCrossref(pre, "author+title -> Crossref (preprint)"))), warning };
  const ax = isBookRow(row) ? undefined : await arxivTitleSearch(row.title, surname);
  if (ax) return { ...(await upgradeToPublished(fromArxiv(ax, "author+title -> arXiv"), ax)), warning };

  // 6. Not in any index (books, reports, older work): keep the list's own citation, flagged.
  return {
    status: "unresolved",
    via: "not found in Crossref, OpenAlex, Semantic Scholar or arXiv",
    title: row.title,
    authors: row.authors,
    year: row.year,
    venue: row.venue,
    isbn: ids.isbn,
    work_type: isBookRow(row) ? "book" : /report|survey \(n|industry/i.test(`${row.studyType} ${row.venue}`) ? "tech_report" : "paper",
    warning,
  };
}

// ---------- corpus matching ----------

function corpusMatch(papers: Paper[], r: Resolution): { paper: Paper; via: string } | undefined {
  const doi = r.doi?.toLowerCase();
  for (const p of papers) {
    if (doi && p.doi?.toLowerCase() === doi) return { paper: p, via: "DOI" };
  }
  for (const p of papers) {
    if (r.arxiv_id && (p.arxiv_id === r.arxiv_id || p.doi?.toLowerCase() === `10.48550/arxiv.${r.arxiv_id}`)) return { paper: p, via: "arXiv ID" };
    if (r.s2_id && p.s2_id === r.s2_id) return { paper: p, via: "Semantic Scholar ID" };
    if (r.openalex_id && p.openalex_id === r.openalex_id) return { paper: p, via: "OpenAlex ID" };
  }
  const surname = firstSurname(r.authors);
  let best: { paper: Paper; score: number } | undefined;
  for (const p of papers) {
    if (r.year && p.year && Math.abs(r.year - p.year) > 2) continue;
    const score = titleMatchScore(r.title, p.title);
    const authorOk = surnameMatches(surname, p.authors) || surnameMatches(firstSurname(p.authors), r.authors);
    const passes = authorOk ? score >= 0.85 : titleDice(r.title, p.title) >= NO_AUTHOR_DICE;
    if (passes && (!best || score > best.score)) best = { paper: p, score };
  }
  if (best) return { paper: best.paper, via: `title + first author (${best.score.toFixed(2)})` };
  // Same main title (before a colon or bracket), same first author, same year: "Labor and Monopoly Capital"
  // vs "Labor and Monopoly Capital: The Degradation of Work...".
  const main = (t: string) => normalizeTitle(t.split(/[:(]/)[0]);
  const rMain = main(r.title);
  if (rMain.split(" ").length >= 2) {
    for (const p of papers) {
      if (main(p.title) !== rMain) continue;
      if (r.year && p.year && Math.abs(r.year - p.year) > 1) continue;
      if (surnameMatches(surname, p.authors) || surnameMatches(firstSurname(p.authors), r.authors) || fold(p.authors[0]) === fold(r.authors[0])) {
        return { paper: p, via: "main title + first author" };
      }
    }
  }
  return undefined;
}

function fold(s?: string): string {
  return (s ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z]/g, "");
}

// ---------- mapping list metadata onto corpus fields ----------

function tierFor(row: ListRow): ReadingTier {
  const t = `${row.tier ?? ""}`;
  const m = t.match(/^\s*([123])\b/);
  if (m) return `tier${m[1]}` as ReadingTier;
  const p = Number(row.priority);
  return p === 1 ? "tier1" : p === 2 ? "tier2" : p === 3 ? "tier3" : "unscreened";
}

function disciplineFor(row: ListRow, r: Resolution): Discipline {
  const fromVenue = disciplineFromVenue({ venue: r.venue ?? row.venue, doi: r.doi, work_type: r.work_type });
  if (fromVenue) return fromVenue;
  const hay = `${row.framing} ${row.tier} ${row.venue} ${r.venue}`.toLowerCase();
  if (/philosoph|epistem|extended mind|virtue|synthese|analysis 58/.test(hay)) return "Philosophy";
  if (/\bnlp\b|acl|emnlp|naacl|alignment|language model eval/.test(hay)) return "NLP";
  if (/hci|chi\b|cscw|interaction|tools for thought|design/.test(hay)) return "HCI";
  if (/teacher|education|learning sciences|tutor|aied|school|pedagog/.test(hay)) return "AIEd";
  if (/psycholinguist|pragmatics|conversational grounding/.test(hay)) return "NLP";
  if (/psycholog|cognit|memory|metacogn|decision|advice|human factors|automation|organi[sz]ational behaviou?r|persuasion|credibility|risk and uncertainty|\bjdm\b/.test(hay)) return "CogPsy";
  if (/\bcasa\b|machine heuristic|usage analytics|software engineering|library and information/.test(hay)) return "HCI";
  return "Multi";
}

function slug(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);
}

// ---------- main ----------

export interface ImportOptions {
  file: string;
  label?: string;
  dryRun?: boolean;
  concurrency?: number;
}

export async function runImportList(opts: ImportOptions): Promise<unknown> {
  const rows = readCitationCsv(opts.file);
  const base = path.basename(opts.file).replace(/^[0-9a-f]{8}-/, "");
  const label = opts.label ?? base.replace(/\.csv$/i, "");
  const listTag = `list:${slug(label)}`;
  const today = new Date().toISOString().slice(0, 10);
  const now = new Date().toISOString();
  const runId = `L-${slug(label).slice(0, 24)}-${today.replace(/-/g, "")}`;

  // Batch-fetch arXiv records for rows that carry an arXiv ID (arXiv asks for few, slow requests).
  const arxivIds = rows.map((r) => extractIds(r.idText).arxiv).filter((x): x is string => Boolean(x));
  const arxivCache = arxivIds.length ? await fetchArxivMeta(arxivIds) : new Map<string, ArxivMeta>();

  process.stderr.write(`Resolving ${rows.length} citations from ${base}...\n`);
  const resolutions = await runPool(rows, Math.max(1, Math.min(4, opts.concurrency ?? 3)), async (row) => {
    try {
      return await resolveRow(row, arxivCache);
    } catch (err) {
      return { status: "unresolved", via: `lookup failed: ${String(err).slice(0, 120)}`, title: row.title, authors: row.authors, year: row.year, work_type: "paper" } as Resolution;
    }
  });

  const papers = loadPapers();
  const existingIds = new Set(papers.map((p) => p.id));
  const hits: SearchRunHit[] = [];
  const added: string[] = [];
  const matched: string[] = [];
  const listOnly: Array<{ row: number; title: string; status: string; via: string; warning?: string; candidate?: string }> = [];

  rows.forEach((row, i) => {
    const r = resolutions[i];
    const baseHit = {
      rank: row.row,
      source: r.via.split("->").pop()!.trim().toUpperCase(),
      title: r.title,
      authors: r.authors.slice(0, 8),
      year: r.year,
      venue: r.venue,
      doi: r.doi,
      openalex_id: r.openalex_id,
      s2_id: r.s2_id,
      arxiv_id: r.arxiv_id,
      oa_pdf_url: r.oa_pdf_url,
      url: r.url,
      citation_count: r.citation_count,
      abstract: storedAbstract(r.abstract),
      work_type: r.work_type,
    };
    const event = {
      run_id: runId,
      date: today,
      method: "hand_search" as const,
      source: `Curated list: ${label}`,
      query: `row ${row.row}: ${row.title.slice(0, 120)}`,
      note: [r.via, r.published_upgrade && `upgraded to published version (${r.published_upgrade})`, r.warning].filter(Boolean).join("; "),
    };

    if (r.status === "skipped") {
      hits.push({ ...baseHit, status: "rejected", reason: "not_retrievable", notes: "No citation given in the list.", source: "LIST" });
      listOnly.push({ row: row.row, title: row.title, status: r.status, via: r.via });
      return;
    }
    if (r.status === "probable" || (r.status === "unresolved" && row.placeholderTitle)) {
      hits.push({ ...baseHit, status: "candidate", notes: `Needs identification. ${r.warning ?? ""}`.trim() });
      listOnly.push({
        row: row.row,
        title: row.title,
        status: r.status,
        via: r.via,
        warning: r.warning,
        candidate: r.status === "probable" ? `${r.title} (${r.authors[0] ?? "?"}, ${r.year ?? "n.d."}) ${r.doi ?? r.arxiv_id ?? r.s2_id ?? ""}` : undefined,
      });
      return;
    }

    const hit = corpusMatch(papers, r);
    if (hit) {
      const p = hit.paper;
      if (!p.discovery_events?.some((e) => e.run_id === runId)) p.discovery_events = [...(p.discovery_events ?? []), event];
      if (!p.tags.includes(listTag)) p.tags.push(listTag);
      // Fill gaps only: never overwrite curated fields.
      if (!p.doi && r.doi) p.doi = r.doi;
      if (!p.arxiv_id && r.arxiv_id) p.arxiv_id = r.arxiv_id;
      if (!p.s2_id && r.s2_id) p.s2_id = r.s2_id;
      if (!p.abstract && r.abstract) p.abstract = r.abstract;
      if (p.reading_tier === "unscreened") p.reading_tier = tierFor(row);
      p.updated_at = now;
      matched.push(p.id);
      hits.push({ ...baseHit, status: "in_corpus", paper_id: p.id, match_via: hit.via, notes: event.note });
      return;
    }
    if (opts.dryRun) {
      hits.push({ ...baseHit, status: "in_corpus", match_via: "Would be ingested", notes: event.note });
      added.push(`(new) ${r.title}`);
      return;
    }

    let id = slugifyCitekey(r.authors, r.year, r.title);
    for (let n = 2; existingIds.has(id); n++) id = `${slugifyCitekey(r.authors, r.year, r.title)}_${n}`;
    existingIds.add(id);
    const unverified = r.status === "unresolved";
    const newPaper: Paper = {
      id,
      work_type: r.work_type,
      title: r.title,
      authors: r.authors,
      year: r.year,
      venue: r.venue,
      doi: r.doi ?? (r.arxiv_id ? `10.48550/arxiv.${r.arxiv_id}` : undefined),
      arxiv_id: r.arxiv_id,
      s2_id: r.s2_id,
      openalex_id: r.openalex_id,
      isbn: r.isbn,
      discipline: disciplineFor(row, r),
      version_status:
        r.work_type === "book" ? "book_ref" : r.doi && !isPreprintDoi(r.doi) ? (r.arxiv_id ? "preprint_fulltext_published_meta" : "paywalled") : r.arxiv_id ? "preprint_only" : "abstract_only",
      read_depth: "abstract_only",
      reading_tier: tierFor(row),
      lenses: [],
      groupings: row.framing ? [row.framing] : [],
      tags: [
        listTag,
        ...(row.framing ? [slug(row.framing)] : []),
        ...(row.studyType ? [`study:${slug(row.studyType)}`] : []),
        ...(unverified ? ["unverified-metadata"] : []),
      ],
      abstract: r.abstract,
      check_note: unverified ? `Citation taken from the list as given (${r.via}). Verify title, authors and venue.` : r.warning,
      oa_pdf_url: r.oa_pdf_url,
      url: r.url,
      citation_count: r.citation_count,
      sources: [`list:${base}`],
      discovery_events: [event],
      created_at: now,
      updated_at: now,
    };
    papers.push(newPaper);
    added.push(id);
    hits.push({ ...baseHit, status: "in_corpus", paper_id: id, match_via: "Newly Ingested", notes: event.note });
  });

  const run: SearchRun = {
    id: runId,
    date: today,
    channel: "hand_import",
    source: `Curated list: ${label}`,
    query: `Known-item lookup of ${rows.length} citations from ${base} (Crossref, OpenAlex, Semantic Scholar, arXiv)`,
    records_returned: rows.length,
    duplicates_removed: matched.length,
    new_records_added: added.length,
    notes: `${matched.length} already in corpus; ${added.length} ingested; ${listOnly.length} need identification or had no citation.`,
    hit_counts: {
      in_corpus: hits.filter((h) => h.status === "in_corpus").length,
      candidate: hits.filter((h) => h.status === "candidate").length,
      rejected: hits.filter((h) => h.status === "rejected").length,
    },
  };

  if (!opts.dryRun) {
    savePapers(papers);
    // Re-running the same list on the same day replaces that run instead of double-counting it.
    const runs = loadSearchRuns().filter((r) => r.id !== runId);
    writeSearchRuns([...runs, run]);
    const allHits = loadSearchRunHits();
    allHits[runId] = hits;
    saveSearchRunHits(allHits);
    rebuildSqliteIndex();
  }

  const byVia: Record<string, number> = {};
  for (const r of resolutions) {
    const k = `${r.status}: ${r.via.split(";")[0]}`;
    byVia[k] = (byVia[k] ?? 0) + 1;
  }
  return {
    dry_run: Boolean(opts.dryRun),
    run_id: runId,
    rows: rows.length,
    already_in_corpus: matched.length,
    ingested: added.length,
    needs_identification: listOnly.length,
    upgraded_to_published: resolutions.filter((r) => r.published_upgrade).length,
    list_doi_or_arxiv_corrected: resolutions.filter((r) => r.warning && /belongs to|did not resolve|in the list is/.test(r.warning)).length,
    resolution_routes: byVia,
    needs_identification_rows: listOnly,
    warnings: resolutions
      .map((r, i) => (r.warning ? { row: rows[i].row, title: rows[i].title.slice(0, 80), warning: r.warning } : null))
      .filter(Boolean),
    added: added.slice(0, 400),
    rows_detail: rows.map((row, i) => ({
      row: row.row,
      list_title: row.title,
      status: resolutions[i].status,
      via: resolutions[i].via,
      title: resolutions[i].title,
      first_author: resolutions[i].authors[0],
      year: resolutions[i].year,
      venue: resolutions[i].venue,
      doi: resolutions[i].doi,
      arxiv_id: resolutions[i].arxiv_id,
      published_upgrade: resolutions[i].published_upgrade,
      corpus: hits.find((h) => h.rank === row.row)?.paper_id ?? hits.find((h) => h.rank === row.row)?.match_via,
      match_via: hits.find((h) => h.rank === row.row)?.match_via,
    })),
  };
}

export { normalizeTitle };
