import { normalizeArxivId, normalizeTitle } from "./normalize.ts";

// Shared bibliographic matching helpers: abbreviation-aware title similarity,
// robust first-author surname extraction and preprint DOI detection.

const ABBREVIATIONS: Record<string, string> = {
  llms: "large language model",
  llm: "large language model",
  genai: "generative artificial intelligence",
  gai: "generative artificial intelligence",
  ai: "artificial intelligence",
  hci: "human computer interaction",
  hai: "human artificial intelligence",
  ml: "machine learning",
  nlp: "natural language processing",
  xai: "explainable artificial intelligence",
  aied: "artificial intelligence education",
};

const STOPWORDS = new Set([
  "a", "an", "and", "the", "of", "on", "in", "for", "to", "with", "by", "at", "from", "as", "is", "are",
  "its", "into", "via", "how", "what", "when", "why", "do", "does", "can", "be", "or", "role", "towards", "toward",
]);

function stem(w: string): string {
  if (w.length > 4 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

const tokenCache = new Map<string, string[]>();

export function titleTokens(title?: string | null): string[] {
  title = String(title ?? "");
  const cached = tokenCache.get(title);
  if (cached) return cached;
  const out: string[] = [];
  if (tokenCache.size > 50_000) tokenCache.clear();
  tokenCache.set(title, out);
  // Join short hyphenated prefixes so "De-Skilling" and "deskilling" agree, but keep "Human-AI" as two words.
  const joined = title.replace(/\b(de|re|co|pre|non|un|multi|meta|over|under)[-‐‑–](\p{L})/giu, "$1$2");
  for (const raw of normalizeTitle(joined).split(" ")) {
    if (!raw) continue;
    const expanded = ABBREVIATIONS[raw];
    const words = expanded ? expanded.split(" ") : [raw];
    for (const w of words) {
      if (STOPWORDS.has(w)) continue;
      out.push(stem(w));
    }
  }
  return out;
}

/**
 * Title similarity in [0,1] that tolerates abbreviations ("LLMs" vs "Large Language Models"),
 * shortened titles (dropped subtitles or clauses) and plural/singular variation.
 * Blends containment (smaller set inside larger) with Dice so a 2-word stub cannot match everything.
 */
export function titleMatchScore(a: string, b: string): number {
  const ta = new Set(titleTokens(a));
  const tb = new Set(titleTokens(b));
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const w of ta) if (tb.has(w)) inter++;
  const containment = inter / Math.min(ta.size, tb.size);
  const dice = (2 * inter) / (ta.size + tb.size);
  const minSize = Math.min(ta.size, tb.size);
  const containmentWeight = minSize >= 5 ? 0.6 : minSize >= 3 ? 0.4 : 0.1;
  return containmentWeight * containment + (1 - containmentWeight) * dice;
}

const PLACEHOLDER_AUTHOR_RE = /et al\.?|\(\d{4}\)|to confirm|not captured|unknown|anonymous|arxiv|\d{4}|^\s*$/i;

/** True when the author list is a citation shorthand rather than real names. */
export function hasPlaceholderAuthors(authors?: string[]): boolean {
  if (!authors || authors.length === 0) return true;
  if (authors.some((a) => PLACEHOLDER_AUTHOR_RE.test(a))) return true;
  // "Lee and See" style shorthand stored as a single author
  if (authors.length === 1 && /\sand\s|&/.test(authors[0]) && !authors[0].includes(",")) return true;
  return false;
}

function asciiFold(s: string): string {
  return s.normalize("NFKD").replace(/[̀-ͯ]/g, "");
}

/** Best-effort first-author surname from "Kim et al.", "Lee and See", "Buçinca, Z.", "Gaole He" etc. */
export function firstSurname(authors?: string[]): string | undefined {
  const first = authors?.[0]?.trim();
  if (!first) return undefined;
  if (/\(\d{4}\)|to confirm|not captured|unknown|anonymous|arxiv|\d{4}/i.test(first)) return undefined;
  let s = first.replace(/\bet al\.?/i, "").trim();
  s = s.split(/\s+and\s+|\s*&\s*/i)[0].trim();
  if (s.includes(",")) {
    s = s.split(",")[0].trim();
  } else {
    const parts = s.split(/\s+/).filter(Boolean);
    s = parts[parts.length - 1] ?? "";
  }
  s = s.replace(/[^\p{L}'-]/gu, "");
  if (s.length < 2 || /\d/.test(s)) return undefined;
  return s;
}

/**
 * Does the surname appear as a whole name part of one of the authors? Whole tokens only ("Ng" must not
 * match "Zhang"); multi-part surnames ("van der Berg", "Grunde-McLaughlin") match the same run of
 * trailing name parts.
 */
export function surnameMatches(surname: string | undefined, candidateAuthors: string[]): boolean {
  if (!surname) return false;
  const target = asciiFold(surname).toLowerCase().replace(/[^a-z]/g, "");
  if (target.length < 2) return false;
  return candidateAuthors.slice(0, 12).some((a) => {
    const tokens = asciiFold(a).toLowerCase().split(/[^a-z]+/).filter(Boolean);
    if (tokens.includes(target)) return true;
    for (let k = 2; k <= Math.min(4, tokens.length); k++) {
      if (tokens.slice(-k).join("") === target) return true;
    }
    // "Surname, Given" order: the surname is the leading run of parts before the comma.
    const lead = asciiFold(a).toLowerCase().split(",")[0].replace(/[^a-z]/g, "");
    return a.includes(",") && lead === target;
  });
}

/**
 * Dice overlap of the two titles' token sets. Used where there is no author evidence: unlike
 * titleMatchScore it does not reward one title merely containing the other ("... in healthcare").
 */
export function titleDice(a: string, b: string): number {
  const ta = new Set(titleTokens(a));
  const tb = new Set(titleTokens(b));
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const w of ta) if (tb.has(w)) inter++;
  return (2 * inter) / (ta.size + tb.size);
}

/** Bar for accepting a title match when the first author is unknown or does not agree. */
export const NO_AUTHOR_DICE = 0.95;

const PREPRINT_DOI_PREFIXES = [
  "10.48550/", // arXiv (DataCite)
  "10.2139/ssrn", // SSRN
  "10.31234/", // PsyArXiv
  "10.31219/", // OSF Preprints
  "10.35542/", // EdArXiv
  "10.1101/", // bioRxiv / medRxiv
  "10.20944/preprints", // Preprints.org
  "10.21203/rs.", // Research Square
  "10.36227/techrxiv", // TechRxiv
  "10.22541/au.", // Authorea
  "10.5281/zenodo", // Zenodo deposits
];

export function isPreprintDoi(doi?: string | null): boolean {
  if (!doi) return false;
  const d = doi.toLowerCase();
  return PREPRINT_DOI_PREFIXES.some((p) => d.startsWith(p));
}

export function isPreprintUrl(url?: string | null): boolean {
  if (!url) return false;
  return /arxiv\.org|biorxiv\.org|medrxiv\.org|psyarxiv|osf\.io\/preprints|ssrn\.com|researchsquare\.com/i.test(
    url
  );
}

/** What `zoteroMatchStrength` needs to know about a catalogue paper or a screening record. */
export interface MatchableRecord {
  title: string;
  authors?: string[];
  year?: number | null;
  doi?: string;
  arxiv_id?: string;
}

/** What it needs from a Zotero item (the caller extracts these from the item's data). */
export interface MatchableZoteroItem {
  title: string;
  authors: string[];
  year: number | null;
  doi?: string;
  arxivId?: string;
}

/**
 * A record's arXiv id without its version ("2301.12345", not "2301.12345v2"), from its arxiv_id or else
 * its 10.48550/arXiv DOI, so it compares equal to the id `normalizeArxivId` reads from a Zotero item.
 */
export function recordArxivId(rec: { arxiv_id?: string | null; doi?: string | null }): string {
  const raw = (rec.arxiv_id ?? "").trim();
  if (raw) return normalizeArxivId(raw) ?? raw.replace(/v\d+$/i, "");
  const doi = (rec.doi ?? "").trim().toLowerCase();
  return doi.startsWith("10.48550/arxiv.") ? normalizeArxivId(doi) ?? "" : "";
}

/**
 * Whether a Zotero item with the record's title is all the same another work: its DOI or arXiv id
 * differs from the record's, and the record's first author is not among its authors. Both must be known
 * on both sides: a record with no usable authors, or an item with none, settles nothing. A preprint
 * and its published version differ in DOI and are one work, so a preprint DOI on either side settles
 * nothing either. `lit zotero sync` (its own title lookups) and `zoteroMatchStrength` both apply this.
 */
export function namesAnotherWork(rec: MatchableRecord, item: MatchableZoteroItem): boolean {
  const rDoi = (rec.doi ?? "").toLowerCase();
  const iDoi = (item.doi ?? "").toLowerCase();
  const rArxiv = recordArxivId(rec);
  const doisDiffer = !!rDoi && !!iDoi && rDoi !== iDoi && !isPreprintDoi(rDoi) && !isPreprintDoi(iDoi);
  const arxivDiffer = !!rArxiv && !!item.arxivId && rArxiv !== item.arxivId;
  if (!doisDiffer && !arxivDiffer) return false;
  const surname = firstSurname(rec.authors);
  return !!surname && item.authors.length > 0 && !surnameMatches(surname, item.authors);
}

/**
 * How well a Zotero item matches a record: 3 = same DOI, 2.5 = same arXiv id, otherwise the title
 * score (0..1) when it clears the bar for its author evidence, else 0. Without the first author in
 * common, an item whose DOI or arXiv id differs from the record's is not a match (`namesAnotherWork`). The viewer's resync endpoint
 * (`matchStrength` in zoteroItem.ts, called by apps/web/api/_zotero.js) applies this same function, so
 * the site and the worker link the same items.
 */
export function zoteroMatchStrength(rec: MatchableRecord, item: MatchableZoteroItem): number {
  const rDoi = (rec.doi ?? "").toLowerCase();
  if (rDoi && item.doi && rDoi === item.doi.toLowerCase()) return 3;
  const rArxiv = recordArxivId(rec);
  if (rArxiv && item.arxivId && rArxiv === item.arxivId) return 2.5;
  const score = titleMatchScore(rec.title, item.title);
  if (score < 0.8) return 0;
  if (item.year && rec.year && Math.abs(item.year - rec.year) > 2) return 0;
  if (surnameMatches(firstSurname(rec.authors), item.authors)) return score;
  if (namesAnotherWork(rec, item)) return 0;
  return titleDice(rec.title, item.title) >= NO_AUTHOR_DICE ? score : 0;
}
