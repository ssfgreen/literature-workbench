import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getLitConfigVersion, loadLitConfig } from "./litConfig.ts";

function resolveRepoRoot(): string {
  const args = process.argv.slice(2);
  const idx = args.indexOf("--repo");
  if (idx !== -1 && args[idx + 1]) {
    return path.resolve(args[idx + 1]);
  }
  if (process.env.LIT_REPO_DIR) {
    return path.resolve(process.env.LIT_REPO_DIR);
  }
  return process.cwd();
}

export const REPO_ROOT = resolveRepoRoot();

function resolveViewerGraphPath(repoRoot: string): string {
  if (process.env.LIT_VIEWER_GRAPH) return path.resolve(process.env.LIT_VIEWER_GRAPH);
  const siblingReview = path.resolve(repoRoot, "../literature-review/public/graph.json");
  if (fs.existsSync(path.dirname(siblingReview))) return siblingReview;
  return path.join(repoRoot, "viewer/public/graph.json");
}

export const PATHS = {
  repoRoot: REPO_ROOT,
  dataDir: path.join(REPO_ROOT, "data"),
  papersJsonl: path.join(REPO_ROOT, "data/papers.jsonl"),
  citationsJsonl: path.join(REPO_ROOT, "data/citations.jsonl"),
  ideasJsonl: path.join(REPO_ROOT, "data/ideas.jsonl"),
  lineagesJson: path.join(REPO_ROOT, "data/lineages.json"),
  ledgerJsonl: path.join(REPO_ROOT, "data/ledger.jsonl"),
  costPriorsJson: path.join(REPO_ROOT, "data/cost_priors.json"),
  searchRunsJsonl: path.join(REPO_ROOT, "data/search_runs.jsonl"),
  searchRunHitsJson: path.join(REPO_ROOT, "data/search_run_hits.json"),
  screeningLogJsonl: path.join(REPO_ROOT, "data/screening_log.jsonl"),
  candidateLinksJson: path.join(REPO_ROOT, "data/candidate_links.json"),
  screeningDecisionsJsonl: path.join(REPO_ROOT, "data/screening_decisions.jsonl"),
  overridesJson: path.join(REPO_ROOT, "data/overrides.json"),
  sqliteDb: path.join(REPO_ROOT, "data/lit.db"),
  apiCacheDir: path.join(REPO_ROOT, "data/.api_cache"),
  // Local record of what `lit db pull` / `lit db push` last saw in the database (inside the gitignored cache).
  dbSyncStateDir: path.join(REPO_ROOT, "data/.api_cache/db_sync"),
  auditReviewedJson: path.join(REPO_ROOT, "data/audit_reviewed.json"),
  graphJson: path.join(REPO_ROOT, "data/graph.json"),
  cardsDir: path.join(REPO_ROOT, "library/cards"),
  /** Unsealed agent artifacts, written once by `lit export` (sealed ones live only in the database). */
  extractionsDir: path.join(REPO_ROOT, "library/extractions"),
  /** The owner's Zotero annotations and child notes, and the read depth derived from them (zoteroReading.ts). */
  zoteroAnnotationsJsonl: path.join(REPO_ROOT, "data/zotero_annotations.jsonl"),
  zoteroNotesJsonl: path.join(REPO_ROOT, "data/zotero_notes.jsonl"),
  paperReadingStateJsonl: path.join(REPO_ROOT, "data/paper_reading_state.jsonl"),
  /** Per-paper reading notes generated from Zotero by `lit notes render` (never edited by hand). */
  notesPapersDir: path.join(REPO_ROOT, "notes/papers"),
  bibFile: path.join(REPO_ROOT, "bibliography/library.bib"),
  researchDir: path.join(REPO_ROOT, "research"),
  lensesDir: path.join(REPO_ROOT, "research/lenses"),
  readingListMd: path.join(REPO_ROOT, "research/reading_list.md"),
  fetchQueueMd: path.join(REPO_ROOT, "research/fetch_queue.md"),
  prismaReportMd: path.join(REPO_ROOT, "research/prisma_report.md"),
  viewerGraphJson: resolveViewerGraphPath(REPO_ROOT),
  legacyMarkdownDir: path.join(REPO_ROOT, "_markdown"),
  legacyThesisMarkdownDir: path.join(REPO_ROOT, "thesis/_markdown"),
  legacyRelatedWorkDir: path.join(REPO_ROOT, "_related_work"),
  legacySourcesDir: path.join(REPO_ROOT, "_literature_sources"),
  legacyLitMapMd: path.join(REPO_ROOT, "literature_map.md"),
  envLocal: path.join(REPO_ROOT, ".env.local"),
};

export interface EnvConfig {
  contactEmail: string;
  openAlexApiKey?: string;
  semanticScholarApiKey?: string;
  uoeProxyPrefix: string;
  zoteroApiKey?: string;
  zoteroUserId?: string;
  tursoDatabaseUrl?: string;
  tursoAuthToken?: string;
  /**
   * Zotero Desktop's data directory (holding `storage/<attachment key>/`): ZOTERO_DATA_DIR, else `~/Zotero`
   * when that folder exists. `lit zotero ingest` copies PDFs from there instead of downloading them.
   */
  zoteroDataDir?: string;
}

let cachedEnv: EnvConfig | null = null;
let cachedEnvConfigVersion = -1;
let cachedEnvRepoRoot = "";

export function resetEnvCache(): void {
  cachedEnv = null;
  cachedEnvConfigVersion = -1;
  cachedEnvRepoRoot = "";
}

export function loadEnv(): EnvConfig {
  const repoRoot = resolveRepoRoot();
  const cfgVersion = getLitConfigVersion();
  if (cachedEnv && cachedEnvConfigVersion === cfgVersion && cachedEnvRepoRoot === repoRoot) {
    return cachedEnv;
  }
  const litCfg = loadLitConfig(repoRoot);
  const envLocalPath = path.join(repoRoot, ".env.local");
  const fileVars: Record<string, string> = {};
  for (const envFile of [envLocalPath, path.resolve(process.cwd(), ".env.local")]) {
    if (!fs.existsSync(envFile)) continue;
    const raw = fs.readFileSync(envFile, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
      if (v && !fileVars[k]) fileVars[k] = v;
    }
  }
  const get = (k: string): string | undefined => process.env[k] || fileVars[k] || undefined;
  cachedEnv = {
    contactEmail: get("CONTACT_EMAIL") ?? litCfg.project?.contact_email ?? "you@example.edu",
    openAlexApiKey: get("OPENALEX_API_KEY"),
    semanticScholarApiKey: get("SEMANTIC_SCHOLAR_API_KEY") ?? get("S2_API_KEY"), // S2_API_KEY: legacy name
    uoeProxyPrefix: get("EZPROXY_PREFIX") ?? get("UOE_PROXY_PREFIX") ?? litCfg.project?.ezproxy_prefix ?? "",
    zoteroApiKey: get("ZOTERO_API_KEY"),
    zoteroUserId: get("ZOTERO_USER_ID"),
    tursoDatabaseUrl: get("TURSO_DATABASE_URL") ?? get("TURSO_DB_URL"),
    tursoAuthToken: get("TURSO_AUTH_TOKEN"),
    zoteroDataDir: resolveZoteroDataDir(get("ZOTERO_DATA_DIR")),
  };
  cachedEnvConfigVersion = cfgVersion;
  cachedEnvRepoRoot = repoRoot;
  return cachedEnv;
}

function resolveZoteroDataDir(raw: string | undefined): string | undefined {
  if (raw) return path.resolve(raw.replace(/^~(?=$|[\\/])/, os.homedir()));
  const home = path.join(os.homedir(), "Zotero");
  return fs.existsSync(path.join(home, "storage")) ? home : undefined;
}

export function makeProxyUrl(targetUrl: string): string {
  const { uoeProxyPrefix } = loadEnv();
  if (!uoeProxyPrefix) return "";
  return `${uoeProxyPrefix}${encodeURIComponent(targetUrl)}`;
}

export function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function normalizeDoi(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  let d = raw.trim();
  d = d.replace(/<[^>]*$/g, "").replace(/<\/?[a-z][^>]*>/gi, "");
  d = d.replace(/^https?:\/\/(dx\.)?doi\.org\//i, "");
  d = d.replace(/^doi:\s*/i, "");
  d = d.replace(/[.,;\]'"]+$/, "");
  const openCount = (d.match(/\(/g) || []).length;
  const closeCount = (d.match(/\)/g) || []).length;
  if (closeCount > openCount) d = d.replace(/\)+$/, "");
  if ((d.match(/\(/g) || []).length !== (d.match(/\)/g) || []).length) return undefined;
  if (!/^10\.\d{4,9}\/\S+$/i.test(d)) return undefined;
  if (/^10\.48550\/arxiv/i.test(d) && !/^10\.48550\/arxiv\.\d{4}\.\d{4,5}(v\d+)?$/i.test(d)) {
    return undefined;
  }
  const suffix = d.slice(d.indexOf("/") + 1);
  if (!/\d/.test(suffix)) return undefined;
  return d.toLowerCase();
}

export function normalizeArxivId(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  if (/^10\.\d{4,9}\//i.test(raw.trim()) && !/10\.48550\/arxiv/i.test(raw)) return undefined;
  const m = raw.match(
    /(?:arxiv(?:\.org\/(?:abs|pdf))?[:.\s/]+|(?:^|\s))((?:0[7-9]|1\d|2\d)(?:0[1-9]|1[0-2])\.\d{4,5})(?:v\d+)?(?=$|\s|[^0-9])/i
  );
  return m ? m[1] : undefined;
}

export function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function slugifyCitekey(authors: string[], year: number | null, title: string): string {
  const firstAuthor = (authors[0] || "unknown")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/\s+and\s+|\s*&\s*|;/i)[0]
    .replace(/\bet\s+al\.?/i, "")
    .trim();
  const surnamePart = firstAuthor.includes(",")
    ? firstAuthor.split(",")[0]
    : firstAuthor.split(/\s+/).filter(Boolean).pop() || "unknown";
  const surname = surnamePart.toLowerCase().replace(/[^a-z0-9]/g, "") || "unknown";
  const yr = year ? String(year) : "nd";
  const stop = new Set(["the", "a", "an", "of", "in", "on", "to", "for", "and", "with", "from", "how", "is", "are", "as", "by", "at", "do", "can", "what", "when", "why", "its"]);
  const words = normalizeTitle(title)
    .split(" ")
    .filter((w) => w.length > 2 && !stop.has(w));
  const kw = (words[0] || "work").slice(0, 14);
  return `${surname}${yr}${kw}`;
}

const AUTHOR_SUFFIX_RE = /^(jr\.?|sr\.?|ii|iii|iv|v|phd|ph\.d\.?|md|m\.d\.?|ed\.?|eds\.?|editor|editors|inc\.?|llc|ltd\.?|corp\.?)$/i;
const TRAILING_AUTHOR_SUFFIX_RE = /^(.*?)(\s+(?:jr\.?|sr\.?|ii|iii|iv|v))$/i;
const AUTHOR_ORG_RE =
  /\b(university|institute|foundation|center|centre|association|committee|department|ministry|council|society|organization|organisation|commission|consortium|laboratory|labs?|group|team|press|publishing|reports?|faculty|school)\b/i;

/**
 * Convert inverted "Last, First" / "Last, F." author strings into "First Last" / "F. Last",
 * leaving already-normalised names, suffixes ("John Smith, Jr.", "Name, Editor"), multi-comma
 * lists, unmatched parentheses, and organisation strings untouched.
 */
export function normalizeAuthorName(raw: string): string {
  const trimmed = raw.replace(/\s+/g, " ").trim();
  if (!trimmed.includes(",")) return trimmed;

  // Preserve a balanced trailing parenthetical such as "(Anthropic)" or "(Eds.)".
  let paren = "";
  let core = trimmed;
  const parenMatch = core.match(/\s*(\([^()]*\))$/);
  if (parenMatch) {
    paren = ` ${parenMatch[1]}`;
    core = core.slice(0, parenMatch.index).trim();
  }
  // Skip strings with remaining or unmatched parentheses (e.g. broken CSV splits like "UNESCO (Miao, F.").
  if (core.includes("(") || core.includes(")")) return trimmed;

  const parts = core.split(",").map((p) => p.trim());
  if (parts.length === 2) {
    const [left, right] = parts;
    if (!left || !right) return trimmed;
    if (AUTHOR_SUFFIX_RE.test(right) || AUTHOR_ORG_RE.test(left) || AUTHOR_ORG_RE.test(right)) return trimmed;
    if (left.split(/\s+/).length > 3) return trimmed;
    const sufMatch = right.match(TRAILING_AUTHOR_SUFFIX_RE);
    if (sufMatch && sufMatch[1].trim()) {
      return `${sufMatch[1].trim()} ${left}${sufMatch[2]}${paren}`;
    }
    return `${right} ${left}${paren}`;
  }
  if (parts.length === 3 && AUTHOR_SUFFIX_RE.test(parts[2])) {
    const [left, mid, suf] = parts;
    if (left && mid && !AUTHOR_ORG_RE.test(left) && left.split(/\s+/).length <= 3) {
      return `${mid} ${left}, ${suf}${paren}`;
    }
  }
  return trimmed;
}

export function normalizeAuthors(authors?: string[]): string[] {
  if (!authors) return [];
  return authors.map(normalizeAuthorName).filter(Boolean);
}

