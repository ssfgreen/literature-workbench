import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { validateLitConfig, type LitConfig } from "@lit-workbench/core/litConfig";

export * from "@lit-workbench/core/litConfig";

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
      label: "the problem and gap; in a full text, a section heading"
    yellow:
      hex: "#ffd400"
      label: "what the authors found or contribute"
    green:
      hex: "#5fb236"
      label: "for my own writing: to build on or argue against"
    red:
      hex: "#ff6666"
      label: "the claim outruns the evidence, or I disagree"
    blue:
      hex: "#2ea8e5"
      label: "others' work: a citation, another paper, or the same idea in another field"
    magenta:
      hex: "#e56eee"
      label: "not understood yet, or to look up"
    orange:
      hex: "#f19837"
      label: "a term, construct, framework or named artefact"
    grey:
      hex: "#aaaaaa"
      label: "how they know: design and sample, system and test, or the theory relied on"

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
      label: "the problem and gap; in a full text, a section heading"
    yellow:
      hex: "#ffd400"
      label: "what the authors found or contribute"
    green:
      hex: "#5fb236"
      label: "for my own writing: to build on or argue against"
    red:
      hex: "#ff6666"
      label: "the claim outruns the evidence, or I disagree"
    blue:
      hex: "#2ea8e5"
      label: "others' work: a citation, another paper, or the same idea in another field"
    magenta:
      hex: "#e56eee"
      label: "not understood yet, or to look up"
    orange:
      hex: "#f19837"
      label: "a term, construct, framework or named artefact"
    grey:
      hex: "#aaaaaa"
      label: "how they know: design and sample, system and test, or the theory relied on"

pdf:
  converter: pymupdf4llm
`;
}
