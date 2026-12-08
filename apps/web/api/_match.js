// Shared bibliographic matching for the Zotero sync endpoint.
// Mirrors literature-search/src/match.ts so the site and the CLI match papers the same way.
// (Files starting with "_" are not exposed as Vercel routes.)

const ABBREVIATIONS = {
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

export function normalizeTitle(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function stem(w) {
  if (w.length > 4 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

const tokenCache = new Map();

export function titleTokens(title) {
  const cached = tokenCache.get(title);
  if (cached) return cached;
  const out = new Set();
  if (tokenCache.size >= 50_000) tokenCache.clear();
  tokenCache.set(title, out);
  // Join short hyphenated prefixes so "De-Skilling" and "deskilling" agree, but keep "Human-AI" as two words.
  const joined = String(title || "").replace(/\b(de|re|co|pre|non|un|multi|meta|over|under)[-‐‑–](\p{L})/giu, "$1$2");
  for (const raw of normalizeTitle(joined).split(" ")) {
    if (!raw) continue;
    const words = ABBREVIATIONS[raw] ? ABBREVIATIONS[raw].split(" ") : [raw];
    for (const w of words) if (!STOPWORDS.has(w)) out.add(stem(w));
  }
  return out;
}

/** Similarity in [0,1] that tolerates abbreviations, dropped subtitles and plural/singular variation. */
export function tokenScore(ta, tb) {
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const w of ta) if (tb.has(w)) inter++;
  const minSize = Math.min(ta.size, tb.size);
  const containment = inter / minSize;
  const dice = (2 * inter) / (ta.size + tb.size);
  const cw = minSize >= 5 ? 0.6 : minSize >= 3 ? 0.4 : 0.1;
  return cw * containment + (1 - cw) * dice;
}

export function titleMatchScore(a, b) {
  return tokenScore(titleTokens(a), titleTokens(b));
}

const PLACEHOLDER_RE = /et al\.?|\(\d{4}\)|to confirm|not captured|unknown|anonymous|arxiv|\d{4}|^\s*$/i;

export function hasPlaceholderAuthors(authors) {
  if (!Array.isArray(authors) || authors.length === 0) return true;
  if (authors.some((a) => PLACEHOLDER_RE.test(String(a)))) return true;
  return authors.length === 1 && /\sand\s|&/.test(authors[0]) && !authors[0].includes(",");
}

function fold(s) {
  return String(s || "").normalize("NFKD").replace(/[̀-ͯ]/g, "");
}

/** First-author surname from "Kim et al.", "Lee and See", "Buçinca, Z.", "Gaole He"... */
export function firstSurname(authors) {
  const first = Array.isArray(authors) ? String(authors[0] || "").trim() : "";
  if (!first || /\(\d{4}\)|to confirm|not captured|unknown|anonymous|arxiv|\d{4}/i.test(first)) return undefined;
  let s = first.replace(/\bet al\.?/i, "").trim().split(/\s+and\s+|\s*&\s*/i)[0].trim();
  if (s.includes(",")) s = s.split(",")[0].trim();
  else s = s.split(/\s+/).filter(Boolean).pop() || "";
  s = s.replace(/[^\p{L}'-]/gu, "");
  return s.length >= 2 ? s : undefined;
}

/** Whole name parts only ("Ng" must not match "Zhang"); multi-part surnames match trailing parts. */
export function surnameMatches(surname, candidateAuthors) {
  if (!surname) return false;
  const target = fold(surname).toLowerCase().replace(/[^a-z]/g, "");
  if (target.length < 2) return false;
  return (candidateAuthors || []).slice(0, 12).some((a) => {
    const tokens = fold(a).toLowerCase().split(/[^a-z]+/).filter(Boolean);
    if (tokens.includes(target)) return true;
    for (let k = 2; k <= Math.min(4, tokens.length); k++) if (tokens.slice(-k).join("") === target) return true;
    const lead = fold(a).toLowerCase().split(",")[0].replace(/[^a-z]/g, "");
    return String(a).includes(",") && lead === target;
  });
}

/** Dice overlap of title token sets: the bar when there is no author evidence. */
export function titleDice(a, b) {
  const ta = titleTokens(a);
  const tb = titleTokens(b);
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const w of ta) if (tb.has(w)) inter++;
  return (2 * inter) / (ta.size + tb.size);
}

export function isPreprintDoi(doi) {
  return /^10\.(48550\/|2139\/ssrn|31234\/|31219\/|35542\/|1101\/|20944\/preprints|21203\/rs\.|36227\/techrxiv)/i.test(String(doi || ""));
}

export function arxivIdOf(text) {
  const m = String(text || "").match(/arxiv(?:\.org\/(?:abs|pdf)\/|[:.])\s*(\d{4}\.\d{4,5})/i);
  return m ? m[1] : undefined;
}

export function zoteroAuthors(data) {
  return (data?.creators || [])
    .filter((c) => !c.creatorType || c.creatorType === "author")
    .map((c) => (c.name ? c.name : [c.firstName, c.lastName].filter(Boolean).join(" ").trim()))
    .filter(Boolean);
}

export function zoteroArxivId(data) {
  const tags = (data?.tags || []).map((t) => t.tag).join(" ");
  return arxivIdOf(`${data?.url || ""} ${data?.extra || ""} ${data?.archiveID || ""} ${data?.DOI || ""} ${tags}`);
}

/**
 * How well a Zotero item matches a corpus paper: 3 = same DOI, 2.5 = same arXiv ID,
 * otherwise the title score (0..1) when it clears the bar for its author evidence, else 0.
 */
export function matchStrength(paper, data) {
  const pDoi = String(paper.doi || "").toLowerCase();
  const zDoi = String(data.DOI || "").replace(/^https?:\/\/(dx\.)?doi\.org\//i, "").toLowerCase();
  if (pDoi && zDoi && pDoi === zDoi) return 3;
  const pArxiv = paper.arxiv_id || arxivIdOf(pDoi.replace(/^10\.48550\/arxiv\./, "arxiv:"));
  if (pArxiv && zoteroArxivId(data) === pArxiv) return 2.5;
  const score = titleMatchScore(paper.title, data.title || "");
  if (score < 0.8) return 0;
  const year = Number(String(data.date || "").match(/\b(19|20)\d{2}\b/)?.[0] || 0);
  if (year && paper.year && Math.abs(year - paper.year) > 2) return 0;
  const authorOk = surnameMatches(firstSurname(paper.authors), zoteroAuthors(data));
  if (authorOk) return score >= 0.8 ? score : 0;
  return titleDice(paper.title, data.title || "") >= 0.95 ? score : 0;
}
