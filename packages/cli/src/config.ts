import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getLitConfigVersion, loadLitConfig } from "./litConfig.ts";

export {
  normalizeArxivId,
  normalizeAuthorName,
  normalizeAuthors,
  normalizeDoi,
  normalizeTitle,
  slugifyCitekey,
} from "@lit-workbench/core/normalize";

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
  /** The Zotero item and annotation watermarks (zoteroSyncState.ts), kept with the sync state. */
  zoteroSyncStateJson: path.join(REPO_ROOT, "data/.api_cache/zotero_sync_state.json"),
  zoteroAnnotationStateJson: path.join(REPO_ROOT, "data/.api_cache/zotero_annotation_state.json"),
  auditReviewedJson: path.join(REPO_ROOT, "data/audit_reviewed.json"),
  graphJson: path.join(REPO_ROOT, "data/graph.json"),
  cardsDir: path.join(REPO_ROOT, "library/cards"),
  /** Unsealed agent artifacts, written once by `lit export` (sealed ones live only in the database). */
  extractionsDir: path.join(REPO_ROOT, "library/extractions"),
  /**
   * Idea cards for the Desk view, one agent_draft file per project (`lit cards put`; cards.ts). Not
   * cardsDir: that folder holds one paper card per paper id, and `lit db push` and `lit db pull` treat
   * every JSON file in it as one.
   */
  ideaCardsDir: path.join(REPO_ROOT, "library/idea-cards"),
  /** Focus reading highlights, one agent_draft file per paper (`lit focus put`; focus.ts). */
  focusDir: path.join(REPO_ROOT, "library/focus"),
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
