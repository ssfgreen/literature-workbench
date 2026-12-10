// The automatic title/abstract pre-screen: a record passes when it matches at least one domain
// context term and one mechanism term. The terms come from lit.config.yaml (screening.pre_screen);
// without them the built-in terms below apply. The CLI wrappers in packages/cli/src/prisma.ts pass the
// loaded config; the viewer API calls these directly.
import { MISSING_ABSTRACT_RATIONALE, hasUsableAbstract } from "./abstractPolicy.ts";
import { compilePreScreenTermsRegex, type LitConfig } from "./litConfig.ts";
import type { ExclusionReason } from "./schema.ts";

export interface PreScreenVerdict {
  decision: "maybe" | "exclude";
  reason?: ExclusionReason;
  rationale: string;
  matched_terms: { context: string[]; mechanism: string[] };
}

export interface ScreenVerdict {
  decision: "maybe" | "exclude" | "needs_abstract";
  reason?: ExclusionReason;
  rationale: string;
  matched_terms: { context: string[]; mechanism: string[] };
}

const DOMAIN_CONTEXT_RE =
  /\b(ai|artificial intelligence|llm|llms|large language model|language model|chatgpt|gpt-?4|gpt-?3|generative|chatbot|algorithm|automation|autonomous|assistant|tutor|copilot|agent|agentic|rlhf|dpo|post-training|teacher|teachers|teaching|pedagog\w*|classroom|school|metacognit\w*|cognitive offload\w*|extended mind|human-ai)\b/gi;

const MECHANISM_RE =
  /\b(offload\w*|metacognit\w*|reliance|overreliance|trust|calibrat\w*|deskilling|skill decay|atrophy|forcing function\w*|friction|critical thinking|agency|autonomy|sycophanc\w*|clarif\w*|abstain\w*|abstention|uncertain\w*|alignment|guardrail\w*|scaffold\w*|pedagog\w*|lesson plan\w*|relational|emotional labo\w*|connective labo\w*|orchestrat\w*|workload|deliberat\w*|authorship|ownership|cognitive load|cognitive debt|complacency|provocat\w*|reflective|competence|learning|self-regulat\w*|human-in-the-loop|decision-making|decision making|underspecif\w*)\b/gi;

function extractDistinctMatches(hay: string, re: RegExp): string[] {
  const out = new Set<string>();
  for (const m of hay.matchAll(re)) {
    if (m[0]) out.add(m[0].toLowerCase());
  }
  return [...out].slice(0, 8);
}

export function preScreenCandidate(title: string, abstract?: string | null, config?: LitConfig): PreScreenVerdict {
  const preCfg = config?.screening?.pre_screen;
  const usable = hasUsableAbstract(abstract);
  const hay = `${title ?? ""} ${usable ? abstract : ""}`;

  const contextRe =
    preCfg?.context_terms !== undefined ? compilePreScreenTermsRegex(preCfg.context_terms) : DOMAIN_CONTEXT_RE;
  const mechRe =
    preCfg?.mechanism_terms !== undefined ? compilePreScreenTermsRegex(preCfg.mechanism_terms) : MECHANISM_RE;

  const contextTerms = contextRe ? extractDistinctMatches(hay, contextRe) : [];
  const mechTerms = mechRe ? extractDistinctMatches(hay, mechRe) : [];
  const hasContext = contextTerms.length > 0;
  const hasMech = mechTerms.length > 0;
  const absNote = usable ? "title + abstract" : "title only (API omitted abstract)";

  if (hasContext && hasMech) {
    return {
      decision: "maybe",
      rationale: `Passed pre-screen on ${absNote}: matched domain [${contextTerms.slice(0, 3).join(", ")}] + mechanism [${mechTerms.slice(0, 3).join(", ")}].`,
      matched_terms: { context: contextTerms, mechanism: mechTerms },
    };
  }
  const missingMechReason: ExclusionReason = preCfg?.exclusion_reason ?? "no_metacognition_offloading";
  const domainLabel = preCfg?.context_terms !== undefined ? "domain" : "domain/AI/teaching";
  return {
    decision: "exclude",
    reason: hasContext ? missingMechReason : "off_topic",
    rationale: hasContext
      ? `Auto-excluded on ${absNote}: matched domain [${contextTerms.slice(0, 3).join(", ")}], but 0 mechanism terms.`
      : `Auto-excluded on ${absNote}: 0 ${domainLabel} context terms matched.`,
    matched_terms: { context: contextTerms, mechanism: mechTerms },
  };
}

/**
 * The screening outcome for a newly identified record. Relevance is only judged with an abstract in
 * hand: without one the record is "needs_abstract" (no decision) until `lit abstracts backfill`
 * finds its abstract or the owner fetches the full text.
 */
export function screenRecord(title: string, abstract?: string | null, config?: LitConfig): ScreenVerdict {
  const verdict = preScreenCandidate(title, abstract, config);
  if (hasUsableAbstract(abstract)) return verdict;
  return { decision: "needs_abstract", rationale: MISSING_ABSTRACT_RATIONALE, matched_terms: verdict.matched_terms };
}
