// A work known only from another paper's reference list: what its highlights are kept under, and the id of
// the screening record it gets if the owner adds it to the library. Both are the same id, made from the
// work itself, so the same work always has the same one and its highlights can be found again.
import { normalizeDoi } from "./normalize.ts";

const DOI_PREFIX = "scr-doi:";
const TITLE_PREFIX = "scr-cited:";
/** The longest id the viewer's tables take. */
const MAX_ID = 120;

/** The search runs that hold works added from a reference list: one for each day. */
export const CITED_RUN_PREFIX = "run-cited-";

/** FNV-1a, for titles that differ only in what the readable part leaves out. */
function hash(s: string): string {
  let h = 0x811c9dc5;
  for (const c of s) h = Math.imul(h ^ c.codePointAt(0)!, 0x01000193) >>> 0;
  return h.toString(36);
}

/** The id of a cited work: its DOI, written so that it can be read back, or else its title and year. */
export function citedWorkId(work: { title: string; year?: number | null; doi?: string | null }): string {
  const doi = normalizeDoi(work.doi ?? undefined)?.toLowerCase();
  if (doi && /^10\.\d+\/[\x21-\x7e]+$/.test(doi)) {
    const at = doi.indexOf("/");
    const rest = doi.slice(at + 1).replace(/[^a-z0-9.:-]/g, (c) => `_${c.charCodeAt(0).toString(16)}`);
    const id = `${DOI_PREFIX}${doi.slice(0, at)}:${rest}`;
    if (id.length <= MAX_ID) return id;
  }
  const title = work.title.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const words = title.match(/[\p{L}\p{N}]+/gu) ?? [];
  const slug = words.join("-").replace(/[^a-z0-9-]/g, "").slice(0, 60);
  return `${TITLE_PREFIX}${slug}-${work.year ?? "nd"}-${hash(words.join(" "))}`;
}

export const isCitedWorkId = (id: string): boolean => id.startsWith(DOI_PREFIX) || id.startsWith(TITLE_PREFIX);

/** The DOI an id was made from; null for any other id. */
export function doiOfCitedWork(id: string): string | null {
  const m = id.startsWith(DOI_PREFIX) ? /^(10\.\d+):(.+)$/.exec(id.slice(DOI_PREFIX.length)) : null;
  return m ? `${m[1]}/${m[2].replace(/_([0-9a-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))}` : null;
}
