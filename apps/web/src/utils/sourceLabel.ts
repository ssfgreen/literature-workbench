/** Display name for a search source. Older runs recorded Semantic Scholar as "S2". */
export function sourceLabel(source?: string | null): string {
  if (!source) return "";
  return source
    .replace(/\bS2\b/g, "SEMANTIC SCHOLAR")
    .replace(/\bs2\b/g, "Semantic Scholar")
    .replace(/\bSEMANTIC-SCHOLAR\b/g, "SEMANTIC SCHOLAR");
}
