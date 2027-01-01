// A Crossref record as a Zotero item. `lit zotero fix` rewrites preprints with these helpers, and a PDF
// that has no entry in Zotero (zoteroStray.ts) gets a new one from `crossrefItem`.
import { cleanAbstract } from "./abstractPolicy.ts";
import { normalizeDoi } from "./normalize.ts";

export interface CrossrefFull {
  DOI: string;
  type?: string;
  title?: string[];
  subtitle?: string[];
  author?: Array<{ given?: string; family?: string; name?: string }>;
  editor?: Array<{ given?: string; family?: string; name?: string }>;
  "container-title"?: string[];
  "short-container-title"?: string[];
  event?: { name?: string; location?: string };
  publisher?: string;
  "publisher-location"?: string;
  page?: string;
  volume?: string;
  issue?: string;
  abstract?: string;
  ISBN?: string[];
  ISSN?: string[];
  published?: { "date-parts"?: number[][] };
  "published-print"?: { "date-parts"?: number[][] };
  "published-online"?: { "date-parts"?: number[][] };
  issued?: { "date-parts"?: number[][] };
}

export function clean(s?: string): string {
  return (s ?? "").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
}

export function crossrefDate(m: CrossrefFull): string {
  // The earliest of print/online is the publication date readers see on the paper.
  const parts = [m.published, m["published-online"], m["published-print"], m.issued]
    .map((d) => d?.["date-parts"]?.[0])
    .filter((p): p is number[] => Boolean(p && p[0]))
    .sort((a, b) => b.length - a.length)[0];
  if (!parts) return "";
  return parts.map((n, i) => (i === 0 ? String(n) : String(n).padStart(2, "0"))).join("-");
}

export function zoteroTypeFor(m: CrossrefFull): "journalArticle" | "conferencePaper" | "bookSection" | undefined {
  const containers = (m["container-title"] ?? []).join(" | ");
  const conferenceLike = /conference|symposium|workshop|proceedings of the \d|annual meeting/i.test(containers);
  switch (m.type) {
    case "journal-article":
      // Some societies register proceedings as journals (AAAI/AIES); PACM HCI and PNAS stay journals.
      return conferenceLike && !/proceedings of the (acm on|national academy)/i.test(containers)
        ? "conferencePaper"
        : "journalArticle";
    case "proceedings-article":
      return "conferencePaper";
    case "book-chapter":
      return m.event || conferenceLike || /lecture notes|proceedings/i.test(containers) ? "conferencePaper" : "bookSection";
    default:
      return undefined;
  }
}

/** Crossref types that are not the work itself (a dataset or review of it, a figure in it). */
const NOT_A_WORK = new Set(["component", "peer-review", "dataset", "grant", "journal", "journal-issue", "journal-volume", "proceedings", "book-series", "other"]);

/** The Zotero item for a Crossref record, with only fields its type has; null when it is not a work. */
export function crossrefItem(m: CrossrefFull | null | undefined): Record<string, unknown> | null {
  const doi = normalizeDoi(m?.DOI);
  const main = clean(m?.title?.[0]);
  if (!m || !doi || !main || NOT_A_WORK.has(m.type ?? "")) return null;
  const sub = clean(m.subtitle?.[0]);
  const containers = (m["container-title"] ?? []).map(clean).filter(Boolean);
  const publisher = clean(m.publisher);
  const place = clean(m["publisher-location"]);
  const person = (creatorType: string) => (a: { given?: string; family?: string; name?: string }) =>
    a.family ? { creatorType, firstName: clean(a.given), lastName: clean(a.family) } : { creatorType, name: clean(a.name) };
  const named = (list: CrossrefFull["author"]) => (list ?? []).filter((a) => a.family || a.name);
  const item: Record<string, unknown> = {
    itemType: "document",
    title: sub && !main.toLowerCase().includes(sub.toLowerCase()) ? `${main}: ${sub}` : main,
    creators: [...named(m.author).map(person("author")), ...named(m.editor).map(person("editor"))],
    date: crossrefDate(m),
    DOI: doi,
    url: `https://doi.org/${doi}`,
    abstractNote: cleanAbstract(m.abstract) ?? "",
    libraryCatalog: "Crossref",
  };
  const type = zoteroTypeFor(m);
  if (type === "journalArticle") {
    Object.assign(item, { itemType: type, publicationTitle: containers[0], journalAbbreviation: clean(m["short-container-title"]?.[0]), volume: m.volume, issue: m.issue, pages: m.page, ISSN: m.ISSN?.[0] });
  } else if (type) {
    // Springer chapters list the series first, then the volume's own title.
    const inSeries = containers.length > 1 && /lecture notes|communications in|advances in/i.test(containers[0]);
    Object.assign(item, {
      itemType: type,
      [type === "conferencePaper" ? "proceedingsTitle" : "bookTitle"]: inSeries ? containers[containers.length - 1] : containers[0],
      ...(inSeries ? { series: containers[0], seriesNumber: m.volume } : { volume: m.volume }),
      ...(type === "conferencePaper" ? { conferenceName: clean(m.event?.name) } : {}),
      publisher,
      place,
      pages: m.page,
      ISBN: m.ISBN?.[0],
    });
  } else if (/book|monograph/.test(m.type ?? "")) {
    Object.assign(item, { itemType: "book", publisher, place, ISBN: m.ISBN?.[0] });
  } else if (m.type === "posted-content") {
    Object.assign(item, { itemType: "preprint", repository: containers[0] || publisher });
  } else if (/^report/.test(m.type ?? "")) {
    Object.assign(item, { itemType: "report", institution: publisher, place });
  } else if (m.type === "dissertation") {
    Object.assign(item, { itemType: "thesis", university: publisher, place });
  } else {
    Object.assign(item, { publisher });
  }
  return Object.fromEntries(Object.entries(item).filter(([, v]) => v !== undefined && v !== ""));
}
