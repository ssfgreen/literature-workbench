// Identifier, title and author-name normalisation shared by the CLI and the viewer API.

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

// The viewer API calls these helpers with values read from the database or a request body, so they
// accept anything and treat a missing or non-string value as empty rather than throwing.

export function normalizeTitle(title?: string | null): string {
  return String(title ?? "")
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
export function normalizeAuthorName(raw: unknown): string {
  if (typeof raw !== "string") return "";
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

export function normalizeAuthors(authors?: unknown): string[] {
  if (!Array.isArray(authors)) return [];
  return authors.map(normalizeAuthorName).filter(Boolean);
}
