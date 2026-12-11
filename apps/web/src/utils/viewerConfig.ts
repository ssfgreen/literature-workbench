import { evidenceFacetConfigs, type EvidenceFacetConfig } from "@lit-workbench/core/evidence";
import type { PaperNode, ReadDepth } from "../types.ts";

export interface ViewerConfig {
  projectName: string;
  ownerLabel: string;
  libraryDiscoveryUrl: string;
  ezproxyPrefix: string;
  defaultProjectTags: string[];
  /** Evidence Table columns from lit.config.yaml `extraction.facets` (empty: the table explains how to add them). */
  evidenceFacets: EvidenceFacetConfig[];
}

export const DEFAULT_VIEWER_CONFIG: ViewerConfig = {
  projectName: "Literature Workbench",
  ownerLabel: "Owner",
  libraryDiscoveryUrl: "",
  ezproxyPrefix: "",
  defaultProjectTags: ["reading", "core"],
  evidenceFacets: [],
};

export function normalizeViewerConfig(raw: unknown, base: ViewerConfig = DEFAULT_VIEWER_CONFIG): ViewerConfig {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const projectName =
    typeof obj.projectName === "string" && obj.projectName.trim() ? obj.projectName.trim() : base.projectName;
  const ownerLabel =
    typeof obj.ownerLabel === "string" && obj.ownerLabel.trim() ? obj.ownerLabel.trim() : base.ownerLabel;

  let libraryDiscoveryUrl = base.libraryDiscoveryUrl;
  if (obj.libraryDiscoveryUrl === null) {
    libraryDiscoveryUrl = "";
  } else if (typeof obj.libraryDiscoveryUrl === "string") {
    libraryDiscoveryUrl = obj.libraryDiscoveryUrl.trim();
  }

  let ezproxyPrefix = base.ezproxyPrefix;
  if (obj.ezproxyPrefix === null) {
    ezproxyPrefix = "";
  } else if (typeof obj.ezproxyPrefix === "string") {
    ezproxyPrefix = obj.ezproxyPrefix.trim();
  }

  let defaultProjectTags = [...base.defaultProjectTags];
  if (Array.isArray(obj.defaultProjectTags)) {
    defaultProjectTags = obj.defaultProjectTags
      .filter((t): t is string => typeof t === "string")
      .map((t) => t.trim())
      .filter(Boolean);
  }

  const evidenceFacets = Array.isArray(obj.evidenceFacets) ? evidenceFacetConfigs(obj.evidenceFacets) : [...base.evidenceFacets];

  return {
    projectName,
    ownerLabel,
    libraryDiscoveryUrl,
    ezproxyPrefix,
    defaultProjectTags,
    evidenceFacets,
  };
}

let currentConfig: ViewerConfig = normalizeViewerConfig(DEFAULT_VIEWER_CONFIG);
const listeners = new Set<() => void>();

export function getViewerConfig(): ViewerConfig {
  return currentConfig;
}

export function setViewerConfig(next: Partial<ViewerConfig> | null): ViewerConfig {
  currentConfig =
    next === null
      ? normalizeViewerConfig(DEFAULT_VIEWER_CONFIG)
      : normalizeViewerConfig({ ...currentConfig, ...next }, DEFAULT_VIEWER_CONFIG);
  for (const listener of listeners) listener();
  return currentConfig;
}

export function subscribeViewerConfig(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export async function loadViewerConfig(fetchImpl: typeof fetch = fetch): Promise<ViewerConfig> {
  try {
    const res = await fetchImpl("/api/config");
    if (!res.ok) return getViewerConfig();
    const ct = res.headers.get("content-type") || "";
    if (!ct.includes("application/json")) return getViewerConfig();
    const data = (await res.json()) as { ok?: boolean; config?: Partial<ViewerConfig> };
    if (data?.ok && data.config) {
      return setViewerConfig(data.config);
    }
  } catch {
    // Static preview or unreachable config endpoint: keep defaults.
  }
  return getViewerConfig();
}

export function formatOwnerReadLabel(
  depth: ReadDepth,
  short = false,
  config: Pick<ViewerConfig, "ownerLabel"> = getViewerConfig()
): string {
  const owner = config.ownerLabel?.trim() || DEFAULT_VIEWER_CONFIG.ownerLabel;
  switch (depth) {
    case "human_read_deep":
      return short ? `${owner}-Deep` : `${owner}-Read (Deep)`;
    case "human_skimmed":
      return short ? `${owner}-Skim` : `${owner}-Skimmed / Highlighted`;
    case "agent_extracted":
      return short ? "Agent-Read" : "Agent-Extracted (Verify!)";
    case "fulltext_unread":
      return short ? "PDF Unread" : "PDF Ingested (Unread)";
    case "abstract_only":
      return short ? "Abstract" : "Abstract / Candidate Only";
    default:
      return String(depth);
  }
}

export function buildLibraryDiscoveryUrl(
  paper: Pick<PaperNode, "authors" | "title">,
  config: Pick<ViewerConfig, "libraryDiscoveryUrl"> = getViewerConfig()
): string {
  const template = (config.libraryDiscoveryUrl ?? "").trim();
  if (!template) return "";
  const firstAuthor = (paper.authors?.[0] || "").trim();
  const surname = firstAuthor
    ? firstAuthor.includes(",")
      ? firstAuthor.split(",")[0].trim()
      : firstAuthor.split(/\s+/).pop() || ""
    : "";
  // Primo treats commas as field delimiters in query=any,contains,<value>, so strip commas
  const q = [paper.title, surname]
    .filter(Boolean)
    .join(" ")
    .replace(/,/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const encoded = encodeURIComponent(q);
  if (template.includes("{query}")) {
    return template.replace(/\{query\}/g, encoded);
  }
  return `${template}${encoded}`;
}

export function buildEzproxyUrl(
  paper: Pick<PaperNode, "doi" | "proxy_url">,
  config: Pick<ViewerConfig, "ezproxyPrefix"> = getViewerConfig()
): string {
  const prefix = (config.ezproxyPrefix ?? "").trim();
  if (!prefix) return "";
  if (paper.doi) return `${prefix}${encodeURIComponent(`https://doi.org/${paper.doi}`)}`;
  if (prefix === DEFAULT_VIEWER_CONFIG.ezproxyPrefix) return paper.proxy_url ?? "";
  return "";
}
