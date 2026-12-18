import type { ExclusionReason, ScreeningDecision, SearchRunHit } from "./schema.ts";
import { decodeTextMarkup } from "./textMarkup.ts";

// ---------------------------------------------------------------------------
// The abstract policy: relevance is only ever judged with an abstract in hand.
//
// A record whose abstract is missing (or is not really an abstract) is neither auto-rejected nor
// offered as a screening candidate. It gets a third outcome, "needs_abstract", and goes on the
// owner's fetch list. This module holds the pure rules; `abstracts.ts` does the lookups.
// ---------------------------------------------------------------------------

/** A usable abstract has at least this many characters and words after cleaning. */
export const MIN_ABSTRACT_CHARS = 150;
export const MIN_ABSTRACT_WORDS = 20;

/**
 * Abstracts are stored whole. This bound only guards against a source that puts a full text or a
 * chapter in the abstract field; no real abstract comes near it.
 */
export const MAX_STORED_ABSTRACT_CHARS = 10_000;

/**
 * Lengths at which earlier versions of the pipeline cut abstracts: 600 for the screening log, 900 for
 * search-run hits and 1800 for abstracts read from Markdown. (The 4000 kept for abstracts read from a
 * PDF is deliberate, and those have no other source.) An abstract of exactly one of these lengths was almost certainly cut, and `lit abstracts untruncate`
 * looks it up again.
 */
export const LEGACY_ABSTRACT_CUTS: readonly number[] = [600, 900, 1800];

/** The abstract as it is stored: cleaned, and whole up to the safety bound. */
export function storedAbstract(raw?: string | null): string | undefined {
  return cleanAbstract(raw)?.slice(0, MAX_STORED_ABSTRACT_CHARS);
}

/** True when the abstract has exactly the length of one of the old cuts, so it was probably cut there. */
export function looksTruncated(abstract?: string | null): boolean {
  return Boolean(abstract) && LEGACY_ABSTRACT_CUTS.includes(abstract!.length);
}

/**
 * True when `candidate` is a fuller version of `stored`: longer, and opening the same way (compared
 * on letters and digits only, since sources differ in punctuation, markup and whitespace).
 */
export function extendsAbstract(stored: string | undefined | null, candidate: string | undefined | null): boolean {
  const a = cleanAbstract(stored);
  const b = cleanAbstract(candidate);
  if (!b) return false;
  if (!a) return true;
  if (b.length <= a.length) return false;
  const key = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const ka = key(a);
  const kb = key(b);
  // The stored text minus its last (possibly cut) word, or its first 200 characters, whichever is shorter.
  const probe = ka.slice(0, Math.min(200, Math.max(0, ka.length - 20)));
  return probe.length > 0 && kb.startsWith(probe);
}

/** Text some APIs put in the abstract field that is not an abstract: citation strings, thesis catalogue notes. */
const NOT_AN_ABSTRACT_RE = [
  /^\(\d{4}\)\.\s/, // "(1988). Rationality and epistemic dependence. Educational Philosophy and Theory: Vol. 20 ..."
  /^\[TL;DR\]/i, // Semantic Scholar one-line machine summary
  /\bVol\.\s*\d+,\s*(No\.\s*\d+|[^,]{0,60}),\s*pp\.\s*\d+/,
  /^(Thesis|Dissertation)\s*\(/i,
  /\b(Ph\.?\s?D\.?|doctoral)\s+dissertation\.\s/i,
  /^click on the article title/i,
];

/** Strip markup and boilerplate from an abstract as an API returned it. */
export function cleanAbstract(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const text = decodeTextMarkup(
    String(raw)
      .replace(/<[^>]+>/g, " ")
      .replace(/&lt;[^&]*?&gt;/g, " ")
  )
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(abstract|summary)\s*[:.]?\s+(?=[A-Z"'(])/i, "")
    .trim();
  return text || undefined;
}

/** True when the text is long enough, and of the right kind, to judge relevance on. */
export function hasUsableAbstract(abstract?: string | null): boolean {
  const text = cleanAbstract(abstract);
  if (!text || text.length < MIN_ABSTRACT_CHARS) return false;
  if (text.split(/\s+/).length < MIN_ABSTRACT_WORDS) return false;
  return !NOT_AN_ABSTRACT_RE.some((re) => re.test(text));
}

/** Exclusion reasons that are not judgements of relevance, so they stand without an abstract. */
export const NON_RELEVANCE_REASONS: ReadonlySet<ExclusionReason> = new Set<ExclusionReason>([
  "duplicate",
  "not_retrievable",
  "superseded_by_published",
]);

export const isMissingAbstract = (s: Pick<ScreeningDecision, "decision">): boolean => s.decision === "needs_abstract";

/**
 * Whether the abstract policy governs this screening record. Human decisions, records that are
 * already included, full-text decisions and non-relevance exclusions are never re-evaluated.
 */
export function isPolicyManaged(s: ScreeningDecision): boolean {
  if (s.decided_by === "human_verified") return false;
  if (s.stage !== "title_abstract") return false;
  if (s.decision === "include" || s.paper_id) return false;
  if (s.decision === "exclude" && s.reason && NON_RELEVANCE_REASONS.has(s.reason)) return false;
  return true;
}

/** The search-run hit status that mirrors a screening decision. */
export function hitStatusFor(decision: ScreeningDecision["decision"]): SearchRunHit["status"] {
  if (decision === "exclude") return "rejected";
  if (decision === "needs_abstract") return "needs_abstract";
  if (decision === "include") return "in_corpus";
  return "candidate";
}

export const MISSING_ABSTRACT_RATIONALE =
  "Missing abstract: no relevance decision made. On the fetch list until an abstract or the full text is found.";
