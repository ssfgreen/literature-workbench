import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";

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

export interface LitConfig {
  project?: LitConfigProject;
  disciplines?: LitConfigDiscipline[];
  screening?: LitConfigScreening;
  zotero?: LitConfigZotero;
  pdf?: LitConfigPdf;
}

export type StarterConfigPreset = "generic" | "cs-hci-ai";

const configCache = new Map<string, LitConfig>();
let configVersion = 0;

/** Clear the cached lit.config.yaml map (for tests and after `lit config init`). */
export function resetLitConfigCache(): void {
  configCache.clear();
  configVersion++;
}

export function getLitConfigVersion(): number {
  return configVersion;
}

function defaultRepoRoot(): string {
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

/** Resolve `<repoRoot>/lit.config.yaml` or `<repoRoot>/research/lit.config.yaml` if present. */
export function findLitConfigPath(repoRoot?: string): string | null {
  const root = path.resolve(repoRoot ?? defaultRepoRoot());
  const candidates = [
    path.join(root, "lit.config.yaml"),
    path.join(root, "research", "lit.config.yaml"),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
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

function validateLitConfig(raw: unknown, configPath: string): LitConfig {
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

/**
 * Load and validate `<repoRoot>/lit.config.yaml` (or `<repoRoot>/research/lit.config.yaml`).
 * Returns `{}` cleanly when no config file exists so existing corpora behave identically.
 */
export function loadLitConfig(repoRoot?: string): LitConfig {
  const root = path.resolve(repoRoot ?? defaultRepoRoot());
  const cached = configCache.get(root);
  if (cached) return cached;

  const configPath = findLitConfigPath(root);
  if (!configPath) {
    const empty: LitConfig = {};
    configCache.set(root, empty);
    return empty;
  }

  const rawText = fs.readFileSync(configPath, "utf8");
  let parsed: unknown;
  try {
    parsed = YAML.parse(rawText);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Malformed YAML in ${configPath}: ${msg}`);
  }

  const validated = validateLitConfig(parsed, configPath);
  configCache.set(root, validated);
  return validated;
}

export interface ViewerConfigPayload {
  projectName?: string;
  ownerLabel?: string;
  libraryDiscoveryUrl?: string;
  ezproxyPrefix?: string;
  defaultProjectTags?: string[];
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
  return out;
}

/** Generate a starter `lit.config.yaml` for `lit config init`. */
export function generateStarterConfig(preset: StarterConfigPreset = "generic"): string {
  if (preset !== "generic" && preset !== "cs-hci-ai") {
    throw new Error(`Unknown starter config preset: ${String(preset)}. Expected "generic" or "cs-hci-ai".`);
  }

  if (preset === "cs-hci-ai") {
    return String.raw`# lit.config.yaml — CS / HCI / AI / Education literature review configuration
# Run 'lit config show' to inspect the effective resolved configuration.

project:
  name: "Human-AI Metacognition & Cognitive Offloading"
  owner_label: "Researcher"
  contact_email: "you@example.edu"
  # ezproxy_prefix: "https://ezproxy.example.edu/login?url="

disciplines:
  - id: Education
    color: "#5fb236"
    venue_patterns:
      - "teaching and teacher education"
      - "teacher education"
      - "teachers college record"
      - "review of educational research"
      - "cognition and instruction"
      - "learning and instruction"
      - "instructional science"
      - "frontiers in education"
      - "education sciences"
      - "european journal of education"
      - "higher education"
      - "medical education"
  - id: AIEd
    color: "#f19837"
    split_from: Education
    venue_patterns:
      - 'artificial intelligence in education'
      - '\bi?jaied\b'
      - '\baied\b'
      - 'computers (and|&) education'
      - 'british journal of educational technology'
      - '\bbjet\b'
      - 'learning analytics'
      - '\blak\b'
      - 'learning ?@ ?scale'
      - 'educational data mining'
      - 'intelligent tutoring'
      - 'transactions on learning technologies'
    split_patterns:
      - '\bA\.?I\b'
      - '\bAI(Ed|ED)?\b'
      - '\bGen ?AI\b'
      - '\bLLMs?\b'
      - '\bGPT'
      - 'artificial intelligence'
      - 'language models?'
      - 'chatgpt'
      - 'intelligent tutor'
      - 'learning analytics'
  - id: NLP
    color: "#2ea8e5"
    venue_patterns:
      - 'association for computational linguistics'
      - '\bacl\b'
      - '\bemnlp\b'
      - '\bnaacl\b'
      - '\beacl\b'
      - '\bcoling\b'
      - '\btacl\b'
      - '\biclr\b'
      - '\bneurips\b'
      - '\bicml\b'
      - '\baaai\b'
      - '\bijcai\b'
    doi_prefixes:
      - "10.18653/"
      - "10.1162/tacl"
  - id: HCI
    color: "#a28ae5"
    venue_patterns:
      - 'human factors in computing systems'
      - '\bchi\b'
      - '\bcscw\b'
      - 'computer.supported cooperative'
      - '\bpacm ?hci\b'
      - 'designing interactive systems'
      - '\biui\b'
      - '\buist\b'
      - '\btochi\b'
      - '\bfacct\b'
      - '\baies\b'
  - id: Philosophy
    color: "#e56eee"
    venue_patterns:
      - '\bsynthese\b'
      - 'philosoph'
      - '\berkenntnis\b'
      - 'minds and machines'
  - id: CogPsy
    color: "#ffd400"
    venue_patterns:
      - 'psycholog'
      - 'cognitive science'
      - 'trends in cognitive'
      - '^cognition$'
      - 'memory (&|and) cognition'
      - 'metacognition'
      - 'human factors(?! in computing)'

screening:
  pre_screen:
    context_terms:
      - 'ai'
      - 'artificial intelligence'
      - 'llm'
      - 'llms'
      - 'large language model'
      - 'language model'
      - 'chatgpt'
      - 'gpt-?4'
      - 'generative'
      - 'chatbot'
      - 'tutor'
      - 'copilot'
      - 'agent'
      - 'agentic'
      - 'teacher'
      - 'teaching'
      - 'pedagog\w*'
      - 'classroom'
      - 'metacognit\w*'
      - 'cognitive offload\w*'
      - 'human-ai'
    mechanism_terms:
      - 'offload\w*'
      - 'metacognit\w*'
      - 'reliance'
      - 'overreliance'
      - 'trust'
      - 'calibrat\w*'
      - 'deskilling'
      - 'friction'
      - 'critical thinking'
      - 'agency'
      - 'autonomy'
      - 'sycophanc\w*'
      - 'clarif\w*'
      - 'abstain\w*'
      - 'abstention'
      - 'alignment'
      - 'scaffold\w*'
      - 'orchestrat\w*'
      - 'cognitive load'
    exclusion_reason: "no_metacognition_offloading"
  rubric:
    proximity_range: [0, 10]
    criterion_range: [0, 3]
    criteria:
      - id: human_thinking
        label: "Human Thinking & Metacognition"
        short: "HT"
        required: true
      - id: model_behaviour
        label: "Model Behaviour & Interaction"
        short: "MB"
        required: true
      - id: lineage_role
        label: "Lineage / Foundational Role"
        short: "LR"
        required: true
      - id: setting_closeness
        label: "Setting Closeness"
        short: "SC"
        required: true
    floors: []

zotero:
  highlight_palette:
    purple:
      hex: "#a28ae5"
      label: "section heading"
    yellow:
      hex: "#ffd400"
      label: "important author claim"
    green:
      hex: "#5fb236"
      label: "agree / quotable"
    red:
      hex: "#ff6666"
      label: "disagree / sceptical"
    blue:
      hex: "#2ea8e5"
      label: "citation to other work"
    magenta:
      hex: "#e56eee"
      label: "confusion / open question"
    orange:
      hex: "#f19837"
      label: "definition"
    grey:
      hex: "#aaaaaa"
      label: "other"

pdf:
  converter: pymupdf4llm
`;
  }

  return String.raw`# lit.config.yaml — domain configuration for literature-search
# Run 'lit config show' to inspect the effective resolved configuration.

project:
  name: "My Literature Review"
  owner_label: "Researcher"
  contact_email: "researcher@example.edu"
  # ezproxy_prefix: "https://ezproxy.example.edu/login?url="
  # library_discovery_url: "https://library.example.edu/discovery?q="

disciplines:
  - id: Primary
    color: "#2ea8e5"
    venue_patterns:
      - '\bjournal of\b'
    doi_prefixes: []
  - id: Methods
    color: "#5fb236"
    venue_patterns:
      - '\bmethods\b'

screening:
  pre_screen:
    context_terms:
      - 'empirical'
      - 'study'
      - 'experiment\w*'
    mechanism_terms:
      - 'effect\w*'
      - 'evaluat\w*'
      - 'outcome\w*'
    exclusion_reason: "off_topic"
  rubric:
    proximity_range: [0, 10]
    criterion_range: [0, 3]
    criteria:
      - id: domain_fit
        label: "Domain Fit"
        short: "DF"
        required: true
      - id: mechanism_fit
        label: "Mechanism Fit"
        short: "MF"
        required: true
      - id: lineage_role
        label: "Foundational / Lineage Role"
        short: "LR"
        required: true
      - id: setting_closeness
        label: "Setting Closeness"
        short: "SC"
        required: true
    floors: []

zotero:
  highlight_palette:
    purple:
      hex: "#a28ae5"
      label: "section heading"
    yellow:
      hex: "#ffd400"
      label: "important author claim"
    green:
      hex: "#5fb236"
      label: "agree / quotable"
    red:
      hex: "#ff6666"
      label: "disagree / sceptical"
    blue:
      hex: "#2ea8e5"
      label: "citation to other work"
    magenta:
      hex: "#e56eee"
      label: "confusion / open question"
    orange:
      hex: "#f19837"
      label: "definition"
    grey:
      hex: "#aaaaaa"
      label: "other"

pdf:
  converter: pymupdf4llm
`;
}
