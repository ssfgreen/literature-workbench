import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PATHS, ensureDir, loadEnv, normalizeArxivId, normalizeDoi, normalizeTitle } from "./config.ts";
import {
  loadPapers,
  loadScreeningLog,
  loadSearchRunHits,
  rebuildSqliteIndex,
  savePapers,
  saveScreeningLog,
  saveSearchRunHits,
} from "./store.ts";
import { runS2Throttled, sleep } from "./apis/http.ts";
import { titleMatchScore } from "@lit-workbench/core/match";
import { preScreenCandidate } from "./prisma.ts";
import { ZOTERO_PICK_RATIONALE, isZoteroPick } from "./zoteroScreening.ts";
import {
  MISSING_ABSTRACT_RATIONALE,
  cleanAbstract,
  hasUsableAbstract,
  extendsAbstract,
  hitStatusFor,
  isPolicyManaged,
  looksTruncated,
  storedAbstract,
} from "@lit-workbench/core/abstractPolicy";
import type { AbstractMatch, AbstractSource, Paper, ScreeningDecision, SearchRunHit } from "@lit-workbench/core/schema";

// ---------------------------------------------------------------------------
// `lit abstracts backfill`: find the abstract of every record that lacks one, then apply the
// abstract policy (abstractPolicy.ts) to the screening log and the search-run hits.
//
// Lookup order per record: by DOI (OpenAlex, Semantic Scholar, Crossref), by OpenAlex / Semantic
// Scholar / ERIC id where a search hit carried one, by arXiv id, then by exact title with a year
// check (OpenAlex, Semantic Scholar, Crossref, ERIC). A source is only asked about records the
// earlier sources could not supply. Requests are batched where the API allows it, rate limited per
// host, and every answer (including "not found") is cached on disk outside the repository, so an
// interrupted run resumes where it stopped and a rerun costs almost nothing.
// ---------------------------------------------------------------------------

const NEGATIVE_TTL_MS = 30 * 24 * 3600 * 1000;

export const ABSTRACT_SOURCES: AbstractSource[] = ["openalex", "semantic-scholar", "crossref", "arxiv", "eric"];

interface LookupHit {
  title: string;
  year: number | null;
  abstract?: string;
  doi?: string;
  arxiv_id?: string;
  openalex_id?: string;
  s2_id?: string;
  eric_id?: string;
  authors?: string[];
  venue?: string;
  citation_count?: number;
}

// ---------- on-disk lookup cache (outside the repository) ----------

export function abstractCacheDir(): string {
  return process.env.LIT_ABSTRACT_CACHE_DIR
    ? path.resolve(process.env.LIT_ABSTRACT_CACHE_DIR)
    : path.join(os.homedir(), ".cache", "lit", "abstract-lookups");
}

class LookupCache {
  private file: string;
  private map = new Map<string, { at: number; hits: LookupHit[] }>();
  hitsServed = 0;
  private refresh: boolean;

  constructor(refresh = false) {
    this.refresh = refresh;
    ensureDir(abstractCacheDir());
    this.file = path.join(abstractCacheDir(), "lookups.jsonl");
    if (fs.existsSync(this.file)) {
      for (const line of fs.readFileSync(this.file, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const row = JSON.parse(line) as { k: string; at: number; hits: LookupHit[] };
          this.map.set(row.k, { at: row.at, hits: row.hits });
        } catch {
          // a half-written last line after an interrupted run: ignore it
        }
      }
    }
  }

  /** Cached answer, or undefined when the source has not been asked (or a negative answer has expired). */
  get(key: string): LookupHit[] | undefined {
    const row = this.map.get(key);
    if (!row) return undefined;
    const positive = row.hits.some((h) => hasUsableAbstract(h.abstract));
    if (!positive && (this.refresh || Date.now() - row.at > NEGATIVE_TTL_MS)) return undefined;
    this.hitsServed++;
    return row.hits;
  }

  put(key: string, hits: LookupHit[]): void {
    const row = { k: key, at: Date.now(), hits };
    this.map.set(key, row);
    fs.appendFileSync(this.file, JSON.stringify(row) + "\n", "utf8");
  }
}

// ---------- polite HTTP ----------

const HOST_INTERVAL_MS: Record<string, number> = {
  "api.openalex.org": 220,
  "api.crossref.org": 150,
  "api.ies.ed.gov": 350,
  "export.arxiv.org": 3100,
};
/** ERIC answers quickly or not at all: do not wait long for it, an unanswered lookup is retried on the next run. */
const HOST_TIMEOUT_MS: Record<string, number> = { "api.ies.ed.gov": 8_000 };
const HOST_ATTEMPTS: Record<string, number> = { "api.ies.ed.gov": 1 };
const lastCallAt = new Map<string, number>();
let requestsMade = 0;
const requestsByHost: Record<string, number> = {};
let openAlexCreditsLeft: string | undefined;

async function politeFetch(url: string, init: { method?: "GET" | "POST"; body?: string } = {}): Promise<{ status: number; text: string }> {
  const host = new URL(url).host;
  const { contactEmail, openAlexApiKey, semanticScholarApiKey } = loadEnv();
  const headers: Record<string, string> = {
    "User-Agent": `offloading-lit-cli/0.2 (mailto:${contactEmail})`,
    Accept: "application/json, application/xml, text/xml, */*",
  };
  if (init.body) headers["Content-Type"] = "application/json";
  // In a Claude cloud session the network proxy injects both keys, so neither variable is needed there.
  if (host === "api.openalex.org" && openAlexApiKey && openAlexApiKey !== "proxy-injected") headers.Authorization = `Bearer ${openAlexApiKey}`;
  if (host === "api.semanticscholar.org" && semanticScholarApiKey && semanticScholarApiKey !== "proxy-injected") headers["x-api-key"] = semanticScholarApiKey;

  const once = async (): Promise<{ status: number; text: string; retryAfter?: number }> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HOST_TIMEOUT_MS[host] ?? 30_000);
    try {
      const res = await fetch(url, { method: init.method ?? "GET", headers, body: init.body, signal: controller.signal });
      const text = await res.text();
      const credits = res.headers.get("x-ratelimit-remaining");
      if (host === "api.openalex.org" && credits) openAlexCreditsLeft = credits;
      const ra = Number(res.headers.get("retry-after"));
      return { status: res.status, text, retryAfter: Number.isFinite(ra) && ra > 0 ? ra : undefined };
    } catch (err) {
      return { status: 0, text: String(err) };
    } finally {
      clearTimeout(timer);
    }
  };

  const attempt = async () => {
    let last: { status: number; text: string; retryAfter?: number } = { status: 0, text: "" };
    for (let i = 0; i < (HOST_ATTEMPTS[host] ?? 4); i++) {
      if (i > 0) await sleep(Math.min(60_000, (last.retryAfter ?? 2 ** i) * 1000));
      const interval = HOST_INTERVAL_MS[host] ?? 250;
      const wait = (lastCallAt.get(host) ?? 0) + interval - Date.now();
      if (wait > 0) await sleep(wait);
      last = await once();
      lastCallAt.set(host, Date.now());
      requestsMade++;
      requestsByHost[host] = (requestsByHost[host] ?? 0) + 1;
      if (last.status !== 0 && last.status !== 429 && last.status < 500) break;
    }
    return { status: last.status, text: last.text };
  };
  // Semantic Scholar shares one strict queue with the rest of the CLI.
  return host === "api.semanticscholar.org" ? runS2Throttled(attempt) : attempt();
}

async function getJson<T>(url: string, init?: { method?: "GET" | "POST"; body?: string }): Promise<{ ok: boolean; status: number; data: T | null }> {
  const res = await politeFetch(url, init);
  if (res.status < 200 || res.status >= 300) return { ok: false, status: res.status, data: null };
  try {
    return { ok: true, status: res.status, data: JSON.parse(res.text) as T };
  } catch {
    return { ok: false, status: res.status, data: null };
  }
}

/** A request that failed for a transient reason must not be cached as "not found". */
const isDefinitive = (status: number) => (status >= 200 && status < 300) || status === 404;

// ---------- source clients (lookups only; the search clients live in apis/clients.ts) ----------

interface OaWork {
  id?: string;
  doi?: string;
  title?: string;
  publication_year?: number;
  cited_by_count?: number;
  authorships?: Array<{ author?: { display_name?: string } }>;
  primary_location?: { source?: { display_name?: string } };
  abstract_inverted_index?: Record<string, number[]>;
}
const OA_SELECT = "id,doi,title,publication_year,cited_by_count,authorships,primary_location,abstract_inverted_index";

function oaAbstract(idx?: Record<string, number[]>): string | undefined {
  if (!idx) return undefined;
  const words: string[] = [];
  for (const [w, positions] of Object.entries(idx)) for (const pos of positions) words[pos] = w;
  return words.filter(Boolean).join(" ").trim() || undefined;
}

function oaHit(w: OaWork): LookupHit | null {
  if (!w.title) return null;
  const doi = normalizeDoi(w.doi);
  return {
    title: w.title,
    year: w.publication_year ?? null,
    abstract: cleanAbstract(oaAbstract(w.abstract_inverted_index)),
    doi,
    arxiv_id: doi?.startsWith("10.48550/arxiv.") ? normalizeArxivId(doi) : undefined,
    openalex_id: w.id?.replace("https://openalex.org/", ""),
    authors: (w.authorships ?? []).map((a) => a.author?.display_name ?? "").filter(Boolean).slice(0, 8),
    venue: w.primary_location?.source?.display_name,
    citation_count: w.cited_by_count,
  };
}

async function openAlexFilter(filter: string, perPage: number): Promise<{ ok: boolean; hits: LookupHit[]; count: number }> {
  const { contactEmail } = loadEnv();
  const url = `https://api.openalex.org/works?filter=${filter}&per-page=${perPage}&select=${OA_SELECT}&mailto=${encodeURIComponent(contactEmail)}`;
  const res = await getJson<{ meta?: { count?: number }; results?: OaWork[] }>(url);
  if (!res.ok || !res.data) return { ok: isDefinitive(res.status), hits: [], count: 0 };
  return {
    ok: true,
    hits: (res.data.results ?? []).map(oaHit).filter((h): h is LookupHit => Boolean(h)),
    count: res.data.meta?.count ?? 0,
  };
}

interface S2Paper {
  paperId?: string;
  title?: string;
  year?: number;
  venue?: string;
  abstract?: string | null;
  citationCount?: number;
  authors?: Array<{ name?: string }>;
  externalIds?: { DOI?: string; ArXiv?: string };
}
const S2_FIELDS = "paperId,title,year,venue,abstract,citationCount,authors,externalIds";

function s2Hit(p: S2Paper | null | undefined): LookupHit | null {
  if (!p?.title) return null;
  return {
    title: p.title,
    year: p.year ?? null,
    abstract: cleanAbstract(p.abstract),
    doi: normalizeDoi(p.externalIds?.DOI),
    arxiv_id: normalizeArxivId(p.externalIds?.ArXiv),
    s2_id: p.paperId,
    authors: (p.authors ?? []).map((a) => a.name ?? "").filter(Boolean).slice(0, 8),
    venue: p.venue || undefined,
    citation_count: p.citationCount,
  };
}

interface CrossrefWork {
  DOI?: string;
  title?: string[];
  subtitle?: string[];
  author?: Array<{ given?: string; family?: string; name?: string }>;
  "container-title"?: string[];
  issued?: { "date-parts"?: number[][] };
  abstract?: string;
  "is-referenced-by-count"?: number;
}

function crossrefHit(m?: CrossrefWork): LookupHit | null {
  let title = m?.title?.[0]?.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  if (!m || !title) return null;
  const sub = m.subtitle?.[0]?.trim();
  if (sub && !title.toLowerCase().includes(sub.toLowerCase())) title = `${title}: ${sub}`;
  return {
    title,
    year: m.issued?.["date-parts"]?.[0]?.[0] ?? null,
    abstract: cleanAbstract(m.abstract),
    doi: normalizeDoi(m.DOI),
    authors: (m.author ?? []).map((a) => a.name ?? [a.given, a.family].filter(Boolean).join(" ")).filter(Boolean).slice(0, 8),
    venue: m["container-title"]?.[0],
    citation_count: m["is-referenced-by-count"],
  };
}

interface EricDoc {
  id?: string;
  title?: string;
  author?: string[];
  publicationdateyear?: number;
  source?: string;
  description?: string;
}

function ericHit(d: EricDoc): LookupHit | null {
  if (!d.title) return null;
  return {
    title: d.title.replace(/\.$/, ""),
    year: d.publicationdateyear ?? null,
    abstract: cleanAbstract(d.description),
    eric_id: d.id,
    authors: (d.author ?? []).slice(0, 8),
    venue: d.source,
  };
}

// ---------- targets ----------

interface Target {
  key: string;
  title: string;
  year: number | null;
  doi?: string;
  arxiv_id?: string;
  openalex_id?: string;
  s2_id?: string;
  eric_id?: string;
  screening: ScreeningDecision[];
  papers: Paper[];
  /** Legacy related-work rows only: the normalised reference string the row was extracted from. */
  legacyRef?: string;
  /** The work's real title, when the row's own title is not one (see `offer`). */
  titleFix?: string;
  found?: { hit: LookupHit; source: AbstractSource; match: AbstractMatch };
  /** Untruncate mode: the stored (cut) abstract. Only a longer abstract that opens the same way is taken. */
  storedText?: string;
  /** First validated record of this work from any source, kept for its metadata even without an abstract. */
  meta?: LookupHit;
}

/** Legacy related-work rows carry "2021. Title" as their title. */
const lookupTitle = (title: string) => title.replace(/^\s*\d{4}[a-z]?\.\s+/, "").trim();

const titleWords = (t: string) => normalizeTitle(t).split(" ").filter(Boolean);

/** A title specific enough to be searched for on its own. */
function titleSearchable(title: string): boolean {
  const words = titleWords(title);
  return words.filter((w) => w.length >= 3).length >= 4 && words.join(" ").length >= 25 && !/^https?\b/i.test(title);
}

/** An author list ("Vivian Lai and Chenhao Tan", "Sadler, D"), a fragment or nothing at all where a title should be. */
function notATitle(title: string): boolean {
  const words = title.split(/[\s,]+/).filter(Boolean);
  if (words.length < 3 || /^https?\b/i.test(title)) return true;
  return words.every((w) => /^\p{Lu}/u.test(w) || /^(and|et|al\.?|de|van|von|der|den|la|le|di|da)$/i.test(w));
}

function yearsAgree(a: number | null | undefined, b: number | null | undefined, tolerance: number): boolean {
  if (!a || !b) return true;
  return Math.abs(a - b) <= tolerance;
}

/**
 * Title-based acceptance: the normalised titles are identical, or one is the other cut short at a
 * word boundary (a dropped subtitle or a truncated reference), and the years agree.
 */
function titleMatchKind(t: Target, hit: LookupHit): "title" | "title_prefix" | null {
  const a = titleWords(t.title).join(" ");
  const b = titleWords(hit.title).join(" ");
  if (!a || !b) return null;
  const longTitle = a.split(" ").length >= 6;
  if (a === b) return yearsAgree(t.year, hit.year, longTitle ? 2 : 1) && (t.year || longTitle) ? "title" : null;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length >= 40 && short.split(" ").length >= 6 && long.startsWith(`${short} `) && t.year && hit.year && Math.abs(t.year - hit.year) <= 1) {
    return "title_prefix";
  }
  return null;
}

/** Identifier-based acceptance still checks that the source's record is the same work. */
function sameWorkByTitle(t: Target, hit: LookupHit): boolean {
  const a = titleWords(t.title).join(" ");
  const b = titleWords(hit.title).join(" ");
  if (!a || !b) return false;
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length >= 15 && long.startsWith(short)) return true;
  return titleMatchScore(t.title, hit.title) >= 0.75;
}

export interface BackfillMismatch {
  source: AbstractSource;
  match: AbstractMatch;
  record_title: string;
  source_title: string;
  doi?: string;
}

/**
 * Legacy related-work rows ("rw-..."): the reference string each was extracted from, and its DOI when
 * the string holds exactly one. Many of these rows carry an author list or a fragment as their title.
 */
function legacyRelatedWork(): Map<string, { doi?: string; ref?: string }> {
  const out = new Map<string, { doi?: string; ref?: string }>();
  const file = path.join(PATHS.legacyRelatedWorkDir, "works.json");
  if (!fs.existsSync(file)) return out;
  try {
    const works = JSON.parse(fs.readFileSync(file, "utf8")) as Array<{ key: string; ref: string }>;
    for (const w of works) {
      const id = `rw-${w.key.slice(0, 24)}`;
      if (out.has(id)) continue;
      // Only when the string holds a single DOI: some extracted strings run several references together.
      const dois = [...new Set([...w.ref.matchAll(/10\.\d{4,9}\/[^\s"<>]+/g)].map((m) => normalizeDoi(m[0])).filter((d): d is string => Boolean(d)))];
      // The string is only trusted to describe one work when it holds one DOI and one distinct year:
      // some extracted strings run several references together.
      const single = dois.length === 1 && new Set(w.ref.match(/\b(?:19|20)\d{2}(?=[a-z]?\b)/g) ?? []).size <= 1;
      out.set(id, { doi: dois.length === 1 ? dois[0] : undefined, ref: single ? normalizeTitle(w.ref) : undefined });
    }
  } catch {
    // unreadable legacy file: carry on without it
  }
  return out;
}

export interface BackfillOptions {
  limit?: number;
  sources?: AbstractSource[];
  /** Skip the title lookups (identifier lookups only). */
  noTitle?: boolean;
  /** Sources asked by title (default: all enabled ones). Semantic Scholar takes one title every two seconds. */
  titleSources?: AbstractSource[];
  dryRun?: boolean;
  /** Ask again about records a source could not supply last time. */
  refresh?: boolean;
  quiet?: boolean;
  /**
   * Look up only these screening records (and no catalogue papers): the records one search run
   * returned, say. The policy pass at the end still covers the whole log, as it always does.
   */
  onlyScreeningIds?: ReadonlySet<string>;
  /**
   * Untruncate mode (`lit abstracts untruncate`): look up the records whose abstract was cut at one of
   * the old storage limits (LEGACY_ABSTRACT_CUTS) instead of those without one, and take only a longer
   * abstract from a validated match of the same work.
   */
  truncated?: boolean;
}

export interface BackfillResult {
  targets: { works: number; screening_records: number; catalogue_papers: number };
  recovered: {
    works: number;
    screening_records: number;
    catalogue_papers: number;
    by_source: Record<string, number>;
    by_match: Record<string, number>;
  };
  /** `title` counts legacy related-work rows whose author-list or fragment "title" was replaced by the real one. */
  metadata_filled: { doi: number; authors: number; venue: number; title: number };
  rejected_as_wrong_work: number;
  mismatches: BackfillMismatch[];
  requests: { made: number; by_host: Record<string, number>; answered_from_cache: number; openalex_credits_left?: string };
  cache_dir: string;
  policy: PolicyResult;
  /** Untruncate mode only. */
  untruncate?: {
    from_local_copies: { screening_records: number; catalogue_papers: number };
    reopened_by_full_abstract: number;
    hits_lengthened: number;
    still_cut: { screening_records: number; catalogue_papers: number };
  };
  dry_run: boolean;
}

export async function runAbstractBackfill(opts: BackfillOptions = {}): Promise<BackfillResult> {
  const log = (msg: string) => {
    if (!opts.quiet) process.stderr.write(`[abstracts] ${msg}\n`);
  };
  const enabled = new Set<AbstractSource>(opts.sources?.length ? opts.sources : ABSTRACT_SOURCES);
  const byTitle = new Set<AbstractSource>(opts.titleSources?.length ? opts.titleSources.filter((x) => enabled.has(x)) : enabled);
  const cache = new LookupCache(opts.refresh);

  const papers = loadPapers();
  const screening = loadScreeningLog();
  const hitsByRun = loadSearchRunHits();
  const legacy = legacyRelatedWork();

  // Identifiers a search hit carried that the screening record does not.
  const hitIds = new Map<string, { openalex_id?: string; s2_id?: string; arxiv_id?: string }>();
  for (const hits of Object.values(hitsByRun)) {
    for (const h of hits) {
      if (!h.screening_id) continue;
      const cur = hitIds.get(h.screening_id) ?? {};
      cur.openalex_id ??= h.openalex_id;
      cur.s2_id ??= h.s2_id;
      cur.arxiv_id ??= h.arxiv_id;
      hitIds.set(h.screening_id, cur);
    }
  }

  // One target per work, however many records point at it.
  const targets = new Map<string, Target>();
  const targetFor = (rec: { title: string; year?: number | null; doi?: string; arxiv_id?: string; eric_id?: string }, extra: { openalex_id?: string; s2_id?: string; arxiv_id?: string; doi?: string }) => {
    const title = lookupTitle(rec.title);
    const doi = normalizeDoi(rec.doi) ?? extra.doi;
    const arxiv = normalizeArxivId(rec.arxiv_id) ?? normalizeArxivId(extra.arxiv_id) ?? (doi?.startsWith("10.48550/arxiv.") ? normalizeArxivId(doi) : undefined);
    const key = doi ? `doi:${doi}` : arxiv ? `arxiv:${arxiv}` : `title:${normalizeTitle(title)}|${rec.year ?? ""}`;
    let t = targets.get(key);
    if (!t) {
      t = { key, title, year: rec.year ?? null, doi, arxiv_id: arxiv, eric_id: rec.eric_id, screening: [], papers: [] };
      targets.set(key, t);
    }
    t.openalex_id ??= extra.openalex_id;
    t.s2_id ??= extra.s2_id;
    return t;
  };
  // In untruncate mode a record is a target when its abstract is usable but was cut short.
  const wanted = (abstract?: string) => (opts.truncated ? hasUsableAbstract(abstract) && looksTruncated(abstract) : !hasUsableAbstract(abstract));
  const local = opts.truncated ? takeLongerLocalCopies(screening, hitsByRun, papers) : { screening_records: 0, catalogue_papers: 0 };
  const noteLength = (t: Target, abstract?: string) => {
    const text = cleanAbstract(abstract);
    if (opts.truncated && text && text.length > (t.storedText?.length ?? 0)) t.storedText = text;
  };
  for (const s of screening) {
    if (!wanted(s.abstract)) continue;
    if (opts.onlyScreeningIds && !opts.onlyScreeningIds.has(s.id)) continue;
    const t = targetFor(s, { ...hitIds.get(s.id), doi: legacy.get(s.id)?.doi });
    t.screening.push(s);
    noteLength(t, s.abstract);
    t.legacyRef ??= legacy.get(s.id)?.ref;
  }
  for (const p of opts.onlyScreeningIds ? [] : papers) {
    if (!wanted(p.abstract)) continue;
    const t = targetFor(p, { openalex_id: p.openalex_id, s2_id: p.s2_id });
    t.papers.push(p);
    noteLength(t, p.abstract);
  }
  let all = [...targets.values()];
  if (opts.limit) all = all.slice(0, opts.limit);
  log(
    `${all.length} works ${opts.truncated ? "with an abstract cut short" : "without a usable abstract"} (${all.reduce((n, t) => n + t.screening.length, 0)} screening records, ${all.reduce((n, t) => n + t.papers.length, 0)} catalogue papers)`
  );

  const mismatches: BackfillMismatch[] = [];
  let rejected = 0;
  const offer = (t: Target, hits: LookupHit[], source: AbstractSource, via: AbstractMatch | "title_search") => {
    for (const hit of [...hits].sort((a, b) => Number(hasUsableAbstract(b.abstract)) - Number(hasUsableAbstract(a.abstract)) || (b.citation_count ?? 0) - (a.citation_count ?? 0))) {
      let match: AbstractMatch | null;
      if (via === "title_search") {
        match = titleMatchKind(t, hit);
        if (!match) continue;
      } else if (sameWorkByTitle(t, hit)) {
        match = via;
      } else if (
        t.legacyRef &&
        notATitle(t.title) &&
        t.legacyRef.startsWith(titleWords(t.title).join(" ")) &&
        titleWords(hit.title).length >= 4 &&
        t.legacyRef.includes(titleWords(hit.title).join(" "))
      ) {
        // A legacy row whose "title" is the author list that opens its reference string (or is empty): the
        // string holds both this DOI and this title, so it is the same work, and the row gets its real title.
        match = via;
        t.titleFix = hit.title;
      } else {
        rejected++;
        if (mismatches.length < 200) mismatches.push({ source, match: via, record_title: t.title, source_title: hit.title, doi: t.doi });
        continue;
      }
      t.meta ??= hit;
      // Identifiers learnt from a validated match open the batched identifier lookups to this record.
      if (!t.doi && hit.doi) t.doi = hit.doi;
      if (!t.arxiv_id && hit.arxiv_id) t.arxiv_id = hit.arxiv_id;
      if (!t.found && hasUsableAbstract(hit.abstract) && (!opts.truncated || continuesAbstract(t.storedText, hit.abstract))) {
        t.found = { hit, source, match };
        return;
      }
    }
  };
  const open = (pred: (t: Target) => unknown) => all.filter((t) => !t.found && pred(t));
  const chunks = <T>(arr: T[], n: number): T[][] => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));

  // ---- 1. OpenAlex by DOI, then by OpenAlex id (batched: many works per request) ----
  if (enabled.has("openalex")) {
    for (const [kind, field, via] of [
      ["doi", "doi", "doi"],
      ["oaid", "openalex_id", "openalex_id"],
    ] as const) {
      const pending: Target[] = [];
      for (const t of open((x) => x[field] && !/[|,]/.test(x[field]!))) {
        const cached = cache.get(`openalex|${kind}:${t[field]}`);
        if (cached) offer(t, cached, "openalex", via);
        else pending.push(t);
      }
      for (const [i, chunk] of chunks(pending, 50).entries()) {
        const filter = kind === "doi" ? `doi:${encodeURIComponent(chunk.map((t) => `https://doi.org/${t.doi}`).join("|"))}` : `openalex:${chunk.map((t) => t.openalex_id).join("|")}`;
        const res = await openAlexFilter(filter, 200);
        if (!res.ok) continue;
        for (const t of chunk) {
          const mine = res.hits.filter((h) => (kind === "doi" ? h.doi === t.doi : h.openalex_id === t.openalex_id));
          cache.put(`openalex|${kind}:${t[field]}`, mine);
          offer(t, mine, "openalex", via);
        }
        if (i % 5 === 4) log(`OpenAlex by ${kind}: ${Math.min((i + 1) * 50, pending.length)}/${pending.length}`);
      }
    }
  }

  // Steps 2 to 4 run twice: once on the identifiers the records came with, and again after the
  // OpenAlex title lookup, which gives many DOI-less records a DOI.
  const identifierPass = async (): Promise<void> => {
  // ---- 2. Semantic Scholar /paper/batch by DOI, arXiv id or paper id ----
  if (enabled.has("semantic-scholar")) {
    const idOf = (t: Target): { id: string; via: AbstractMatch } | null =>
      t.doi && !t.doi.startsWith("10.48550/") ? { id: `DOI:${t.doi}`, via: "doi" } : t.arxiv_id ? { id: `ARXIV:${t.arxiv_id}`, via: "arxiv" } : t.s2_id ? { id: t.s2_id, via: "s2_id" } : null;
    const pending: Array<{ t: Target; id: string; via: AbstractMatch }> = [];
    for (const t of open(idOf)) {
      const { id, via } = idOf(t)!;
      const cached = cache.get(`s2|${id}`);
      if (cached) offer(t, cached, "semantic-scholar", via);
      else pending.push({ t, id, via });
    }
    for (const [i, chunk] of chunks(pending, 400).entries()) {
      const res = await getJson<Array<S2Paper | null>>(`https://api.semanticscholar.org/graph/v1/paper/batch?fields=${S2_FIELDS}`, {
        method: "POST",
        body: JSON.stringify({ ids: chunk.map((c) => c.id) }),
      });
      if (!res.ok || !Array.isArray(res.data)) continue;
      chunk.forEach((c, j) => {
        const hit = s2Hit(res.data![j]);
        cache.put(`s2|${c.id}`, hit ? [hit] : []);
        if (hit) offer(c.t, [hit], "semantic-scholar", c.via);
      });
      log(`Semantic Scholar batch: ${Math.min((i + 1) * 400, pending.length)}/${pending.length}`);
    }
  }

  // ---- 3. Crossref by DOI (one work per request) ----
  if (enabled.has("crossref")) {
    const { contactEmail } = loadEnv();
    const pending = open((t) => t.doi && !t.doi.startsWith("10.48550/"));
    let asked = 0;
    for (const t of pending) {
      let hits = cache.get(`crossref|doi:${t.doi}`);
      if (!hits) {
        const res = await getJson<{ message?: CrossrefWork }>(`https://api.crossref.org/works/${encodeURIComponent(t.doi!)}?mailto=${encodeURIComponent(contactEmail)}`);
        if (!isDefinitive(res.status)) continue;
        const hit = crossrefHit(res.data?.message);
        hits = hit ? [hit] : [];
        cache.put(`crossref|doi:${t.doi}`, hits);
        if (++asked % 100 === 0) log(`Crossref by DOI: ${asked} asked`);
      }
      offer(t, hits, "crossref", "doi");
    }
  }

  // ---- 4. arXiv by id (batched id_list) ----
  if (enabled.has("arxiv")) {
    const pending: Target[] = [];
    for (const t of open((x) => x.arxiv_id)) {
      const cached = cache.get(`arxiv|${t.arxiv_id}`);
      if (cached) offer(t, cached, "arxiv", "arxiv");
      else pending.push(t);
    }
    for (const chunk of chunks(pending, 40)) {
      const res = await politeFetch(`https://export.arxiv.org/api/query?id_list=${chunk.map((t) => t.arxiv_id).join(",")}&max_results=${chunk.length}`);
      if (res.status !== 200) continue;
      const byId = new Map<string, LookupHit>();
      for (const raw of res.text.split("<entry>").slice(1)) {
        const tag = (name: string) => raw.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)<\\/${name}>`, "i"))?.[1].replace(/\s+/g, " ").trim();
        const id = normalizeArxivId(tag("id"));
        const title = tag("title");
        if (!id || !title) continue;
        byId.set(id, { title, year: Number(tag("published")?.slice(0, 4)) || null, abstract: cleanAbstract(tag("summary")), arxiv_id: id });
      }
      for (const t of chunk) {
        const hit = byId.get(t.arxiv_id!);
        cache.put(`arxiv|${t.arxiv_id}`, hit ? [hit] : []);
        if (hit) offer(t, [hit], "arxiv", "arxiv");
      }
    }
  }

  };
  await identifierPass();

  // ---- 5. Exact title with a year check ----
  if (!opts.noTitle) {
    const titleKey = (t: Target) => `${normalizeTitle(t.title)}|${t.year ?? ""}`;
    const searchable = (t: Target) => titleSearchable(t.title);

    // OpenAlex: several quoted titles ORed into one title.search filter.
    if (byTitle.has("openalex")) {
      const pending: Target[] = [];
      for (const t of open(searchable)) {
        const cached = cache.get(`openalex|title:${titleKey(t)}`);
        if (cached) offer(t, cached, "openalex", "title_search");
        else pending.push(t);
      }
      const phrase = (t: Target) => `"${t.title.replace(/[^\p{L}\p{N}'’-]+/gu, " ").replace(/\s+/g, " ").trim()}"`;
      const ask = async (group: Target[]): Promise<void> => {
        const res = await openAlexFilter(`title.search:${encodeURIComponent(group.map(phrase).join("|"))}`, 200);
        if (!res.ok) return;
        if (res.count > 200 && group.length > 1) {
          // Too many works share one of these phrases for a single page: ask in smaller groups.
          const mid = Math.ceil(group.length / 2);
          await ask(group.slice(0, mid));
          await ask(group.slice(mid));
          return;
        }
        for (const t of group) {
          const mine = res.hits.filter((h) => titleMatchKind(t, h));
          cache.put(`openalex|title:${titleKey(t)}`, mine);
          offer(t, mine, "openalex", "title_search");
        }
      };
      for (const [i, group] of chunks(pending, 10).entries()) {
        await ask(group);
        if (i % 20 === 19) log(`OpenAlex by title: ${Math.min((i + 1) * 10, pending.length)}/${pending.length}`);
      }
    }

    await identifierPass();

    // The remaining three sources take one title per request; each has its own host and pace, so they run
    // side by side. Semantic Scholar and Crossref are only asked by title about records that still have no
    // DOI (those with one were just asked by DOI, in batches).
    const s2Titles = async () => {
      if (!byTitle.has("semantic-scholar")) return;
      let asked = 0;
      for (const t of all.filter(searchable)) {
        if (t.found || t.doi) continue;
        let hits = cache.get(`s2|title:${titleKey(t)}`);
        if (!hits) {
          const res = await getJson<{ data?: S2Paper[] }>(`https://api.semanticscholar.org/graph/v1/paper/search/match?query=${encodeURIComponent(t.title)}&fields=${S2_FIELDS}`);
          if (!isDefinitive(res.status)) continue;
          hits = (res.data?.data ?? []).map(s2Hit).filter((h): h is LookupHit => Boolean(h));
          cache.put(`s2|title:${titleKey(t)}`, hits);
          if (++asked % 100 === 0) log(`Semantic Scholar by title: ${asked} asked`);
        }
        offer(t, hits, "semantic-scholar", "title_search");
      }
    };
    const crossrefTitles = async () => {
      if (!byTitle.has("crossref")) return;
      const { contactEmail } = loadEnv();
      let asked = 0;
      for (const t of all.filter(searchable)) {
        if (t.found || t.doi) continue;
        let hits = cache.get(`crossref|title:${titleKey(t)}`);
        if (!hits) {
          const params = new URLSearchParams({ "query.bibliographic": t.title.slice(0, 250), rows: "4", select: "DOI,title,subtitle,author,container-title,issued,abstract,is-referenced-by-count", mailto: contactEmail });
          const res = await getJson<{ message?: { items?: CrossrefWork[] } }>(`https://api.crossref.org/works?${params.toString()}`);
          if (!isDefinitive(res.status)) continue;
          hits = (res.data?.message?.items ?? []).map(crossrefHit).filter((h): h is LookupHit => Boolean(h));
          cache.put(`crossref|title:${titleKey(t)}`, hits);
          if (++asked % 100 === 0) log(`Crossref by title: ${asked} asked`);
        }
        offer(t, hits, "crossref", "title_search");
      }
    };
    // ERIC indexes education research only, and its API stalls on some queries: ask it about records that look like education.
    const educational = (t: Target) =>
      /educat|teach|learn|school|student|pedagog|classroom|curricul|instruct|tutor|literacy|assessment/i.test(`${t.title} ${t.meta?.venue ?? ""}`) ||
      t.screening.some((x) => x.lens_id === "aied-teaching-relational" || /educat|teach|learn|school/i.test(x.venue ?? ""));
    const ericTitles = async () => {
      if (!byTitle.has("eric")) return;
      let asked = 0;
      for (const t of all.filter((x) => x.eric_id || (searchable(x) && educational(x)))) {
        if (t.found) continue;
        const key = t.eric_id ? `eric|id:${t.eric_id}` : `eric|title:${titleKey(t)}`;
        let hits = cache.get(key);
        if (!hits) {
          const q = t.eric_id ? `id:${t.eric_id}` : `title:"${t.title.replace(/[^\p{L}\p{N}' -]+/gu, " ").replace(/\s+/g, " ").trim()}"`;
          const res = await getJson<{ response?: { docs?: EricDoc[] } }>(`https://api.ies.ed.gov/eric/?search=${encodeURIComponent(q)}&rows=4&format=json&fields=id,title,author,publicationdateyear,source,description`);
          if (!isDefinitive(res.status)) continue;
          hits = (res.data?.response?.docs ?? []).map(ericHit).filter((h): h is LookupHit => Boolean(h));
          cache.put(key, hits);
          if (++asked % 100 === 0) log(`ERIC by title: ${asked} asked`);
        }
        offer(t, hits, "eric", t.eric_id ? "eric_id" : "title_search");
      }
    };
    await Promise.all([s2Titles(), crossrefTitles(), ericTitles()]);
  }

  // ---- apply what was found ----
  const bySource: Record<string, number> = {};
  const byMatch: Record<string, number> = {};
  const filled = { doi: 0, authors: 0, venue: 0, title: 0 };
  const fullAbstracts = new Map<string, string>();
  let recoveredScreening = 0;
  let recoveredPapers = 0;
  let papersChanged = false;
  for (const t of all) {
    // Bibliographic details the record lacks (the fetch list needs them), from a validated match only.
    const meta = t.found?.hit ?? t.meta;
    if (meta) {
      for (const s of t.screening) {
        if (t.titleFix && s.id.startsWith("rw-")) {
          s.title = t.titleFix;
          filled.title++;
        }
        if (!s.doi && meta.doi) {
          s.doi = meta.doi;
          filled.doi++;
        }
        if (!s.authors?.length && meta.authors?.length) {
          s.authors = meta.authors.slice(0, 6);
          filled.authors++;
        }
        if (!s.venue && meta.venue) {
          s.venue = meta.venue;
          filled.venue++;
        }
        if (!s.arxiv_id && meta.arxiv_id) s.arxiv_id = meta.arxiv_id;
        if (s.citation_count === undefined && meta.citation_count !== undefined) s.citation_count = meta.citation_count;
        if (!s.year && meta.year) s.year = meta.year;
      }
    }
    if (!t.found) continue;
    const abstract = storedAbstract(t.found.hit.abstract)!;
    bySource[t.found.source] = (bySource[t.found.source] ?? 0) + 1;
    byMatch[t.found.match] = (byMatch[t.found.match] ?? 0) + 1;
    for (const s of t.screening) {
      s.abstract = abstract;
      s.abstract_source = t.found.source;
      s.abstract_match = t.found.match;
      fullAbstracts.set(s.id, abstract);
      recoveredScreening++;
    }
    for (const p of t.papers) {
      p.abstract = abstract;
      p.abstract_source = t.found.source;
      recoveredPapers++;
      papersChanged = true;
    }
  }

  const policy = applyAbstractPolicy(screening, hitsByRun, papers, fullAbstracts);
  // Untruncate mode: the keyword pre-screen sees the whole abstract now. More text can only add
  // matches, so the only change it can make is to reopen a record it excluded on the cut text.
  const reopened = opts.truncated ? rescreenUntruncated(screening, hitsByRun, new Set(fullAbstracts.keys()), papers) : 0;
  const hitsLengthened = opts.truncated ? lengthenHitAbstracts(screening, hitsByRun, papers) : 0;

  if (!opts.dryRun) {
    saveScreeningLog(screening);
    saveSearchRunHits(hitsByRun);
    if (papersChanged || local.catalogue_papers) {
      savePapers(papers);
      rebuildSqliteIndex();
    }
  }

  return {
    targets: {
      works: all.length,
      screening_records: all.reduce((n, t) => n + t.screening.length, 0),
      catalogue_papers: all.reduce((n, t) => n + t.papers.length, 0),
    },
    recovered: {
      works: all.filter((t) => t.found).length,
      screening_records: recoveredScreening,
      catalogue_papers: recoveredPapers,
      by_source: bySource,
      by_match: byMatch,
    },
    metadata_filled: filled,
    rejected_as_wrong_work: rejected,
    mismatches: mismatches.slice(0, 40),
    requests: { made: requestsMade, by_host: requestsByHost, answered_from_cache: cache.hitsServed, openalex_credits_left: openAlexCreditsLeft },
    cache_dir: abstractCacheDir(),
    policy,
    ...(opts.truncated
      ? {
          untruncate: {
            from_local_copies: local,
            reopened_by_full_abstract: reopened,
            hits_lengthened: hitsLengthened,
            still_cut: {
              screening_records: screening.filter((s) => hasUsableAbstract(s.abstract) && looksTruncated(s.abstract)).length,
              catalogue_papers: papers.filter((p) => hasUsableAbstract(p.abstract) && looksTruncated(p.abstract)).length,
            },
          },
        }
      : {}),
    dry_run: Boolean(opts.dryRun),
  };
}

// ---------- untruncate helpers ----------

/**
 * Untruncate mode: a source's abstract replaces a cut one only when it is longer and opens with the
 * same text (ignoring a leading "Abstract", "Summary" or "Background" label, markup and punctuation).
 * A different version (a translation, the preprint's wording, a publisher's blurb) leaves the cut
 * abstract as it is.
 */
export function continuesAbstract(stored: string | undefined, candidate: string | undefined): boolean {
  const a = cleanAbstract(stored);
  const b = cleanAbstract(candidate);
  if (!b) return false;
  if (!a) return true;
  if (b.length <= a.length) return false;
  const key = (t: string) =>
    t
      .replace(/<[^>]*>|&[a-z]+;/gi, " ")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "")
      .replace(/^(abstract|summary)/, "")
      .replace(/^(background|objectives?|purpose|introduction)/, "");
  const probe = key(a).slice(0, 60);
  return probe.length > 0 && key(b).slice(0, 200).includes(probe);
}

/**
 * Before any lookup: where a record's abstract was cut and another copy of the same text in the store
 * is longer (a search-run hit kept 900 characters where the screening log kept 600, say), take it.
 */
export function takeLongerLocalCopies(
  screening: ScreeningDecision[],
  hitsByRun: Record<string, SearchRunHit[]>,
  papers: Paper[]
): { screening_records: number; catalogue_papers: number } {
  const copies = new Map<string, string[]>();
  const paperById = new Map(papers.map((p) => [p.id, p]));
  const add = (key: string | undefined, text: string | undefined) => {
    if (!key || !text) return;
    (copies.get(key) ?? copies.set(key, []).get(key)!).push(text);
  };
  for (const hits of Object.values(hitsByRun)) {
    for (const h of hits) {
      add(h.screening_id && `s:${h.screening_id}`, h.abstract);
      add(h.paper_id && `p:${h.paper_id}`, h.abstract);
    }
  }
  for (const s of screening) {
    if (s.paper_id && paperById.has(s.paper_id)) {
      add(`p:${s.paper_id}`, s.abstract);
      add(`s:${s.id}`, paperById.get(s.paper_id)!.abstract);
    }
  }
  const longest = (stored: string | undefined, key: string): string | undefined => {
    let best: string | undefined;
    for (const c of copies.get(key) ?? []) {
      if (extendsAbstract(best ?? stored, c)) best = c;
    }
    return best;
  };
  const out = { screening_records: 0, catalogue_papers: 0 };
  for (const s of screening) {
    if (!looksTruncated(s.abstract)) continue;
    const better = longest(s.abstract, `s:${s.id}`);
    if (better) {
      // Verbatim: a copy that was itself cut keeps the length that marks it as cut.
      s.abstract = better;
      out.screening_records++;
    }
  }
  for (const p of papers) {
    if (!looksTruncated(p.abstract)) continue;
    const better = longest(p.abstract, `p:${p.id}`);
    if (better) {
      p.abstract = better;
      out.catalogue_papers++;
    }
  }
  return out;
}

/** Reopen automated keyword exclusions that pass the pre-screen on the whole abstract. */
export function rescreenUntruncated(
  screening: ScreeningDecision[],
  hitsByRun: Record<string, SearchRunHit[]>,
  ids: ReadonlySet<string>,
  papers: Paper[]
): number {
  const today = new Date().toISOString().slice(0, 10);
  const catalogued = new Set(papers.map((p) => p.id));
  const reopened = new Map<string, { rationale: string; matched_terms: SearchRunHit["matched_terms"] }>();
  for (const s of screening) {
    if (!ids.has(s.id) || s.decision !== "exclude" || !isPolicyManaged(s) || isZoteroPick(s)) continue;
    if (s.paper_id && catalogued.has(s.paper_id)) continue;
    const verdict = preScreenCandidate(s.title, s.abstract);
    if (verdict.decision !== "maybe") continue;
    s.decision = "maybe";
    delete s.reason;
    s.rationale = `${verdict.rationale} Reopened: it was excluded earlier on an abstract that had been cut short.`;
    s.date = today;
    reopened.set(s.id, { rationale: s.rationale, matched_terms: verdict.matched_terms });
  }
  for (const hits of Object.values(hitsByRun)) {
    for (const h of hits) {
      const v = h.screening_id ? reopened.get(h.screening_id) : undefined;
      if (!v || h.status === "in_corpus") continue;
      h.status = hitStatusFor("maybe");
      delete h.reason;
      h.rationale = v.rationale;
      h.matched_terms = v.matched_terms;
    }
  }
  return reopened.size;
}

/** Search-run hits take the whole abstract of their screening record or catalogue paper where theirs was cut. */
export function lengthenHitAbstracts(screening: ScreeningDecision[], hitsByRun: Record<string, SearchRunHit[]>, papers: Paper[]): number {
  const screenById = new Map(screening.map((s) => [s.id, s]));
  const paperById = new Map(papers.map((p) => [p.id, p]));
  let n = 0;
  for (const hits of Object.values(hitsByRun)) {
    for (const h of hits) {
      if (!h.abstract) continue;
      const full = (h.paper_id ? paperById.get(h.paper_id)?.abstract : undefined) ?? (h.screening_id ? screenById.get(h.screening_id)?.abstract : undefined);
      if (!full || full.length <= h.abstract.length) continue;
      if (!extendsAbstract(h.abstract, full) && !looksTruncated(h.abstract)) continue;
      h.abstract = storedAbstract(full);
      n++;
    }
  }
  return n;
}

// ---------- the policy pass ----------

/** How a rationale names the source of an abstract. The API names are used as they are. */
function abstractSourceLabel(source: AbstractSource): string {
  if (source === "pdf") return "the PDF in Zotero";
  if (source === "pdf_excerpt") return "the PDF in Zotero (an excerpt of its opening text: no abstract could be picked out)";
  if (source === "zotero") return "the Zotero item";
  return source;
}

export interface PolicyResult {
  /** "exclude->needs_abstract": 1234, and so on. Only records whose outcome changed. */
  transitions: Record<string, number>;
  rescreened_with_abstract: number;
  left_alone: { human: number; included_or_in_catalogue: number; non_relevance_exclusion: number };
  outcomes: Record<string, number>;
  hits_updated: number;
}

/**
 * Apply the abstract policy to every automated title/abstract decision:
 *   no usable abstract            -> "needs_abstract" (no relevance decision)
 *   abstract, but decided without -> re-run the pre-screen on title + abstract
 * and bring the search-run hits into line with their screening record. Idempotent.
 * `fullAbstracts` carries untruncated text for records backfilled in this run.
 */
export function applyAbstractPolicy(
  screening: ScreeningDecision[],
  hitsByRun: Record<string, SearchRunHit[]>,
  papers: Paper[],
  fullAbstracts: Map<string, string> = new Map()
): PolicyResult {
  const today = new Date().toISOString().slice(0, 10);
  const paperDois = new Set(papers.map((p) => p.doi?.toLowerCase()).filter(Boolean));
  const paperTitles = new Set(papers.map((p) => normalizeTitle(p.title)).filter((t) => t.length >= 12));
  const inCatalogue = (s: ScreeningDecision) =>
    Boolean(s.paper_id) || Boolean(s.doi && paperDois.has(s.doi.toLowerCase())) || paperTitles.has(normalizeTitle(lookupTitle(s.title)));

  const transitions: Record<string, number> = {};
  const leftAlone = { human: 0, included_or_in_catalogue: 0, non_relevance_exclusion: 0 };
  const changed = new Map<string, { matched_terms?: SearchRunHit["matched_terms"] }>();
  let rescreened = 0;

  for (const s of screening) {
    if (s.decided_by === "human_verified") {
      leftAlone.human++;
      continue;
    }
    if (s.decision === "include" || inCatalogue(s)) {
      leftAlone.included_or_in_catalogue++;
      continue;
    }
    if (!isPolicyManaged(s)) {
      leftAlone.non_relevance_exclusion++;
      continue;
    }
    const before = s.decision;
    const abstract = fullAbstracts.get(s.id) ?? s.abstract;
    if (!hasUsableAbstract(abstract)) {
      if (s.decision === "needs_abstract") continue;
      const was = s.decision === "exclude" ? `auto-excluded${s.reason ? ` as ${s.reason}` : ""}` : "passed as a candidate";
      s.decision = "needs_abstract";
      delete s.reason;
      s.rationale = `${MISSING_ABSTRACT_RATIONALE} (Previously ${was} on the title alone.)`;
      s.date = today;
      changed.set(s.id, { matched_terms: preScreenCandidate(s.title).matched_terms });
    } else if (isZoteroPick(s)) {
      // In the owner's Zotero library: never auto-excluded, so with an abstract it is the owner's to decide.
      if (s.decision === "maybe") continue;
      const was = before === "needs_abstract" ? "missing abstract" : "excluded by the keyword pre-screen";
      s.decision = "maybe";
      delete s.reason;
      s.rationale = `${ZOTERO_PICK_RATIONALE}${s.abstract_source ? ` Abstract from ${abstractSourceLabel(s.abstract_source)}.` : ""} Previously ${was}.`;
      s.date = today;
      rescreened++;
      changed.set(s.id, { matched_terms: preScreenCandidate(s.title, abstract).matched_terms });
    } else if (s.decision === "needs_abstract" || !/on title \+ abstract/.test(s.rationale ?? "")) {
      // An abstract is in hand but the standing outcome was reached without it.
      const verdict = preScreenCandidate(s.title, abstract);
      const was = before === "needs_abstract" ? "missing abstract" : before === "exclude" ? "excluded on the title alone" : "a candidate on the title alone";
      s.decision = verdict.decision;
      if (verdict.reason) s.reason = verdict.reason;
      else delete s.reason;
      s.rationale = `${verdict.rationale}${s.abstract_source ? ` Abstract from ${abstractSourceLabel(s.abstract_source)} (matched by ${s.abstract_match ?? "id"}).` : ""} Previously ${was}.`;
      s.date = today;
      rescreened++;
      changed.set(s.id, { matched_terms: verdict.matched_terms });
    } else {
      continue;
    }
    const k = `${before}->${s.decision}`;
    transitions[k] = (transitions[k] ?? 0) + 1;
  }

  // Search-run hits mirror their screening record.
  const byId = new Map(screening.map((s) => [s.id, s]));
  let hitsUpdated = 0;
  for (const hits of Object.values(hitsByRun)) {
    for (const h of hits) {
      const s = h.screening_id ? byId.get(h.screening_id) : undefined;
      if (!s || s.decision === "include" || h.status === "in_corpus") continue;
      const status = hitStatusFor(s.decision);
      const delta = changed.get(s.id);
      const abstract = fullAbstracts.get(s.id) ?? s.abstract;
      const needsAbstract = !hasUsableAbstract(h.abstract) && hasUsableAbstract(abstract);
      const statusChanged = h.status !== status;
      if (!statusChanged && !delta && !needsAbstract) continue;
      h.status = status;
      if (s.decision === "exclude" && s.reason) h.reason = s.reason;
      else delete h.reason;
      if (delta || statusChanged) h.rationale = s.rationale;
      if (delta?.matched_terms) h.matched_terms = delta.matched_terms;
      if (needsAbstract) {
        h.abstract = storedAbstract(abstract)!;
        if (s.abstract_source) h.abstract_source = s.abstract_source;
      }
      if (!h.doi && s.doi) h.doi = s.doi;
      hitsUpdated++;
    }
  }

  const outcomes: Record<string, number> = {};
  for (const s of screening) outcomes[s.decision] = (outcomes[s.decision] ?? 0) + 1;
  return { transitions, rescreened_with_abstract: rescreened, left_alone: leftAlone, outcomes, hits_updated: hitsUpdated };
}

/** `lit abstracts rescreen`: the policy pass alone, with no lookups. */
export function runAbstractRescreen(opts: { dryRun?: boolean } = {}): PolicyResult & { dry_run: boolean } {
  const screening = loadScreeningLog();
  const hitsByRun = loadSearchRunHits();
  const result = applyAbstractPolicy(screening, hitsByRun, loadPapers());
  if (!opts.dryRun) {
    saveScreeningLog(screening);
    saveSearchRunHits(hitsByRun);
  }
  return { ...result, dry_run: Boolean(opts.dryRun) };
}

/** `lit abstracts status`: who has an abstract, by outcome. */
export function abstractStatus(): Record<string, unknown> {
  const screening = loadScreeningLog();
  const papers = loadPapers();
  const table: Record<string, { with_abstract: number; without_abstract: number }> = {};
  const sources: Record<string, number> = {};
  for (const s of screening) {
    const row = (table[s.decision] ??= { with_abstract: 0, without_abstract: 0 });
    if (hasUsableAbstract(s.abstract)) row.with_abstract++;
    else row.without_abstract++;
    if (s.abstract_source) sources[s.abstract_source] = (sources[s.abstract_source] ?? 0) + 1;
  }
  return {
    screening_records: screening.length,
    by_outcome: table,
    backfilled_by_source: sources,
    catalogue_papers: { total: papers.length, with_abstract: papers.filter((p) => hasUsableAbstract(p.abstract)).length },
    cache_dir: abstractCacheDir(),
  };
}
