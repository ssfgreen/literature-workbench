// lit.config.yaml: the corpus's domain configuration (disciplines, pre-screen terms, screening rubric,
// Zotero highlight palette, PDF converter, viewer settings). This module holds the schema and its
// validation, which are pure; reading the file from disk lives in the CLI (packages/cli/src/litConfig.ts).

import { evidenceFacetConfigs, evidenceFacetsProblem, type EvidenceFacetConfig } from "./evidence.ts";

export interface LitConfigProject {
  name?: string;
  owner_label?: string;
  contact_email?: string;
  ezproxy_prefix?: string;
  library_discovery_url?: string;
  default_project_tags?: string[];
}

export interface LitConfigDiscipline {
  id: string;
  color?: string;
  venue_patterns?: string[];
  doi_prefixes?: string[];
  split_from?: string;
  split_patterns?: string[];
}

export interface LitConfigPreScreen {
  context_terms?: string[];
  mechanism_terms?: string[];
  exclusion_reason?: string;
}

export interface LitConfigRubricCriterion {
  id: string;
  label?: string;
  short?: string;
  required?: boolean;
  range?: [number, number];
}

export interface LitConfigRubricFloor {
  criterion: string;
  min_value: number;
  min_proximity: number;
}

export interface LitConfigRubric {
  proximity_range?: [number, number];
  criterion_range?: [number, number];
  criteria?: LitConfigRubricCriterion[];
  floors?: LitConfigRubricFloor[];
}

export interface LitConfigScreening {
  pre_screen?: LitConfigPreScreen;
  rubric?: LitConfigRubric;
}

export interface LitConfigHighlightColour {
  hex?: string;
  label?: string;
  deep?: boolean;
}

export interface LitConfigZotero {
  highlight_palette?: Record<string, LitConfigHighlightColour>;
}

export type PdfConverterKind = "builtin-ts" | "pymupdf4llm" | "command";

export interface LitConfigPdf {
  converter?: PdfConverterKind;
  command?: string;
}

/** One Evidence Table column, as written in lit.config.yaml (see ./evidence.ts). */
export type LitConfigEvidenceFacet = EvidenceFacetConfig;

export interface LitConfigExtraction {
  facets?: LitConfigEvidenceFacet[];
}

export interface LitConfig {
  project?: LitConfigProject;
  extraction?: LitConfigExtraction;
  disciplines?: LitConfigDiscipline[];
  screening?: LitConfigScreening;
  zotero?: LitConfigZotero;
  pdf?: LitConfigPdf;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function assertOptionalString(obj: Record<string, unknown>, key: string, ctx: string): void {
  const v = obj[key];
  if (v !== undefined && typeof v !== "string") {
    throw new Error(`${ctx}.${key} must be a string`);
  }
}

function assertStringArray(v: unknown, ctx: string): string[] {
  if (!Array.isArray(v)) throw new Error(`${ctx} must be an array of strings`);
  for (let i = 0; i < v.length; i++) {
    if (typeof v[i] !== "string") {
      throw new Error(`${ctx}[${i}] must be a string`);
    }
  }
  return v as string[];
}

function validateRegex(pattern: string, flags: string, ctx: string): void {
  try {
    new RegExp(pattern, flags);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid regex at ${ctx} (${JSON.stringify(pattern)}): ${msg}`);
  }
}

export function compilePreScreenTermsRegex(terms: string[]): RegExp | null {
  if (!terms.length) return null;
  const combined = `\\b(?:${terms.map((t) => `(?:${t})`).join("|")})\\b`;
  return new RegExp(combined, "gi");
}

function assertRange(v: unknown, ctx: string): [number, number] {
  if (!Array.isArray(v) || v.length !== 2 || typeof v[0] !== "number" || typeof v[1] !== "number" || !Number.isFinite(v[0]) || !Number.isFinite(v[1])) {
    throw new Error(`${ctx} must be a [min, max] pair of finite numbers`);
  }
  if (v[0] > v[1]) {
    throw new Error(`${ctx} min (${v[0]}) must be <= max (${v[1]})`);
  }
  return [v[0], v[1]];
}

export function validateLitConfig(raw: unknown, configPath: string): LitConfig {
  if (raw === null || raw === undefined) return {};
  if (!isPlainObject(raw)) {
    throw new Error(`Invalid ${configPath}: expected a YAML mapping object at top level`);
  }

  if (raw.project !== undefined) {
    if (!isPlainObject(raw.project)) throw new Error(`Invalid ${configPath}: project must be an object`);
    for (const k of ["name", "owner_label", "contact_email", "ezproxy_prefix", "library_discovery_url"]) {
      assertOptionalString(raw.project, k, `${configPath}: project`);
    }
    if (raw.project.default_project_tags !== undefined) {
      assertStringArray(raw.project.default_project_tags, `${configPath}: project.default_project_tags`);
    }
  }

  if (raw.disciplines !== undefined) {
    if (!Array.isArray(raw.disciplines)) {
      throw new Error(`Invalid ${configPath}: disciplines must be an array`);
    }
    for (let i = 0; i < raw.disciplines.length; i++) {
      const d = raw.disciplines[i];
      const ctx = `${configPath}: disciplines[${i}]`;
      if (!isPlainObject(d)) throw new Error(`Invalid ${ctx}: must be an object`);
      if (typeof d.id !== "string" || !d.id.trim()) {
        throw new Error(`Invalid ${ctx}.id: must be a non-empty string`);
      }
      assertOptionalString(d, "color", ctx);
      assertOptionalString(d, "split_from", ctx);
      if (d.doi_prefixes !== undefined) assertStringArray(d.doi_prefixes, `${ctx}.doi_prefixes`);
      if (d.venue_patterns !== undefined) {
        const pats = assertStringArray(d.venue_patterns, `${ctx}.venue_patterns`);
        for (let j = 0; j < pats.length; j++) {
          validateRegex(pats[j], "i", `${ctx}.venue_patterns[${j}]`);
        }
      }
      if (d.split_patterns !== undefined) {
        const pats = assertStringArray(d.split_patterns, `${ctx}.split_patterns`);
        for (let j = 0; j < pats.length; j++) {
          validateRegex(pats[j], "i", `${ctx}.split_patterns[${j}]`);
        }
      }
    }
  }

  if (raw.screening !== undefined) {
    if (!isPlainObject(raw.screening)) throw new Error(`Invalid ${configPath}: screening must be an object`);
    if (raw.screening.pre_screen !== undefined) {
      const ps = raw.screening.pre_screen;
      const ctx = `${configPath}: screening.pre_screen`;
      if (!isPlainObject(ps)) throw new Error(`Invalid ${ctx}: must be an object`);
      if (ps.exclusion_reason !== undefined && (typeof ps.exclusion_reason !== "string" || !ps.exclusion_reason.trim())) {
        throw new Error(`Invalid ${ctx}.exclusion_reason: must be a non-empty string`);
      }
      if (ps.context_terms !== undefined) {
        const terms = assertStringArray(ps.context_terms, `${ctx}.context_terms`);
        for (let i = 0; i < terms.length; i++) {
          validateRegex(terms[i], "gi", `${ctx}.context_terms[${i}]`);
        }
        try {
          compilePreScreenTermsRegex(terms);
        } catch (err) {
          throw new Error(`Invalid ${ctx}.context_terms regex: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (ps.mechanism_terms !== undefined) {
        const terms = assertStringArray(ps.mechanism_terms, `${ctx}.mechanism_terms`);
        for (let i = 0; i < terms.length; i++) {
          validateRegex(terms[i], "gi", `${ctx}.mechanism_terms[${i}]`);
        }
        try {
          compilePreScreenTermsRegex(terms);
        } catch (err) {
          throw new Error(`Invalid ${ctx}.mechanism_terms regex: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    if (raw.screening.rubric !== undefined) {
      const rub = raw.screening.rubric;
      const ctx = `${configPath}: screening.rubric`;
      if (!isPlainObject(rub)) throw new Error(`Invalid ${ctx}: must be an object`);
      if (rub.proximity_range !== undefined) assertRange(rub.proximity_range, `${ctx}.proximity_range`);
      if (rub.criterion_range !== undefined) assertRange(rub.criterion_range, `${ctx}.criterion_range`);
      if (rub.criteria !== undefined) {
        if (!Array.isArray(rub.criteria)) throw new Error(`Invalid ${ctx}.criteria: must be an array`);
        for (let i = 0; i < rub.criteria.length; i++) {
          const c = rub.criteria[i];
          const cCtx = `${ctx}.criteria[${i}]`;
          if (!isPlainObject(c)) throw new Error(`Invalid ${cCtx}: must be an object`);
          if (typeof c.id !== "string" || !c.id.trim()) {
            throw new Error(`Invalid ${cCtx}.id: must be a non-empty string`);
          }
          assertOptionalString(c, "label", cCtx);
          assertOptionalString(c, "short", cCtx);
          if (c.required !== undefined && typeof c.required !== "boolean") {
            throw new Error(`Invalid ${cCtx}.required: must be a boolean`);
          }
          if (c.range !== undefined) assertRange(c.range, `${cCtx}.range`);
        }
      }
      if (rub.floors !== undefined) {
        if (!Array.isArray(rub.floors)) throw new Error(`Invalid ${ctx}.floors: must be an array`);
        for (let i = 0; i < rub.floors.length; i++) {
          const f = rub.floors[i];
          const fCtx = `${ctx}.floors[${i}]`;
          if (!isPlainObject(f)) throw new Error(`Invalid ${fCtx}: must be an object`);
          if (typeof f.criterion !== "string" || !f.criterion.trim()) {
            throw new Error(`Invalid ${fCtx}.criterion: must be a non-empty string`);
          }
          if (typeof f.min_value !== "number" || !Number.isFinite(f.min_value)) {
            throw new Error(`Invalid ${fCtx}.min_value: must be a finite number`);
          }
          if (typeof f.min_proximity !== "number" || !Number.isFinite(f.min_proximity)) {
            throw new Error(`Invalid ${fCtx}.min_proximity: must be a finite number`);
          }
        }
      }
    }
  }

  if (raw.zotero !== undefined) {
    if (!isPlainObject(raw.zotero)) throw new Error(`Invalid ${configPath}: zotero must be an object`);
    if (raw.zotero.highlight_palette !== undefined) {
      if (!isPlainObject(raw.zotero.highlight_palette)) {
        throw new Error(`Invalid ${configPath}: zotero.highlight_palette must be an object`);
      }
      for (const [k, val] of Object.entries(raw.zotero.highlight_palette)) {
        const ctx = `${configPath}: zotero.highlight_palette.${k}`;
        if (!isPlainObject(val)) throw new Error(`Invalid ${ctx}: must be an object`);
        assertOptionalString(val, "hex", ctx);
        assertOptionalString(val, "label", ctx);
        if (val.deep !== undefined && typeof val.deep !== "boolean") {
          throw new Error(`Invalid ${ctx}.deep: must be a boolean`);
        }
      }
    }
  }

  if (raw.extraction !== undefined) {
    if (!isPlainObject(raw.extraction)) throw new Error(`Invalid ${configPath}: extraction must be an object`);
    if (raw.extraction.facets !== undefined) {
      const problem = evidenceFacetsProblem(raw.extraction.facets);
      if (problem) throw new Error(`Invalid ${configPath}: ${problem}`);
    }
  }

  if (raw.pdf !== undefined) {
    if (!isPlainObject(raw.pdf)) throw new Error(`Invalid ${configPath}: pdf must be an object`);
    if (raw.pdf.converter !== undefined) {
      if (raw.pdf.converter !== "builtin-ts" && raw.pdf.converter !== "pymupdf4llm" && raw.pdf.converter !== "command") {
        throw new Error(`Invalid ${configPath}: pdf.converter must be "builtin-ts", "pymupdf4llm", or "command"`);
      }
    }
    assertOptionalString(raw.pdf, "command", `${configPath}: pdf`);
  }

  return raw as LitConfig;
}

export interface ViewerConfigPayload {
  projectName?: string;
  ownerLabel?: string;
  libraryDiscoveryUrl?: string;
  ezproxyPrefix?: string;
  defaultProjectTags?: string[];
  /** Evidence Table columns (extraction.facets): labels and allowed values only, nothing sensitive. */
  evidenceFacets?: LitConfigEvidenceFacet[];
}

/**
 * Extract only non-sensitive viewer-facing fields from `LitConfig` for `documents.lit_config`
 * (never `contact_email` or API keys).
 */
export function extractViewerConfig(cfg: LitConfig): ViewerConfigPayload {
  const project = cfg.project;
  const out: ViewerConfigPayload = {};
  if (typeof project?.name === "string" && project.name.trim()) {
    out.projectName = project.name.trim();
  }
  if (typeof project?.owner_label === "string" && project.owner_label.trim()) {
    out.ownerLabel = project.owner_label.trim();
  }
  if (typeof project?.library_discovery_url === "string") {
    out.libraryDiscoveryUrl = project.library_discovery_url.trim();
  }
  if (typeof project?.ezproxy_prefix === "string") {
    out.ezproxyPrefix = project.ezproxy_prefix.trim();
  }
  if (Array.isArray(project?.default_project_tags)) {
    out.defaultProjectTags = project.default_project_tags.map((t) => t.trim()).filter(Boolean);
  }
  if (Array.isArray(cfg.extraction?.facets)) {
    out.evidenceFacets = evidenceFacetConfigs(cfg.extraction.facets);
  }
  return out;
}
