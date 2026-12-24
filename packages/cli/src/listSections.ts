// The sections of a reading list whose tags do not carry them, for the Zotero collections
// (zoteroCollections.ts). Two sources, the first that places a work wins:
//   1. the list's project seed (documents `project_seed:<id>`): its themes, as the viewer's project page
//      shows them. Works set aside are left out;
//   2. the list's manifest (research/*reading_list*.json in the corpus): the section that opens an item's
//      note, as in "[Method · Skim] ..." or "[T3 Checking #47] ...".
import fs from "node:fs";
import path from "node:path";
import { normalizeArxivId, normalizeDoi, normalizeTitle } from "./config.ts";
import { findReadingListManifests } from "./readingListSync.ts";

export interface ListSection {
  /** Stable id inside its list, lower case. */
  code: string;
  name: string;
  /** Paper or screening record ids. */
  items: string[];
}

export interface WorkRef {
  id: string;
  title: string;
  year?: number;
  doi?: string;
  arxiv_id?: string;
}

interface Citation {
  item_id?: string;
  title?: string;
  year?: number;
  doi?: string;
  arxiv?: string;
}

interface Seed {
  reading_list_tag?: string;
  themes?: Array<{ id: string; code: string; title: string }>;
  entries?: Array<Citation & { theme: string; priority?: string; match?: { catalogue_id: string } }>;
}

/** The section named by the bracket that opens a manifest note, or null. */
export function noteSection(note: string | undefined): string | null {
  let rest = (note ?? "").trimStart();
  // A note may open with other marks first: "[SCREENING CANDIDATE] [T4 Differentiation #78] ...".
  for (let m; (m = /^\[([^\]]+)\]\s*/.exec(rest)); rest = rest.slice(m[0].length)) {
    const s = /^(.+?)(?: · .+| #\d+)$/.exec(m[1].trim());
    if (s) return s[1].trim();
  }
  return null;
}

/** Finds a cited work: by id, then DOI, then arXiv id, then the same title within a year. Earlier works win. */
export function workFinder(works: readonly WorkRef[]): (c: Citation) => string | null {
  const ids = new Set(works.map((w) => w.id));
  const byDoi = new Map<string, string>();
  const byArxiv = new Map<string, string>();
  const byTitle = new Map<string, WorkRef[]>();
  const first = (m: Map<string, string>, k: string | undefined, id: string) => {
    if (k && !m.has(k)) m.set(k, id);
  };
  for (const w of works) {
    first(byDoi, normalizeDoi(w.doi)?.toLowerCase(), w.id);
    first(byArxiv, normalizeArxivId(w.arxiv_id), w.id);
    const t = normalizeTitle(w.title);
    if (t.length >= 12) byTitle.set(t, [...(byTitle.get(t) ?? []), w]);
  }
  return (c) => {
    if (c.item_id && ids.has(c.item_id)) return c.item_id;
    const doi = normalizeDoi(c.doi)?.toLowerCase();
    const arxiv = normalizeArxivId(c.arxiv);
    const titled = byTitle.get(normalizeTitle(c.title ?? "")) ?? [];
    return (
      (doi && byDoi.get(doi)) ||
      (arxiv && byArxiv.get(arxiv)) ||
      titled.find((w) => !c.year || !w.year || Math.abs(w.year - c.year) <= 1)?.id ||
      null
    );
  };
}

/** Sections per reading list tag (lower case). */
export function readListSections(repoRoot: string, seeds: readonly unknown[], works: readonly WorkRef[]): Map<string, ListSection[]> {
  const find = workFinder(works);
  const out = new Map<string, Map<string, ListSection>>();
  const placed = new Map<string, Set<string>>();
  const names = new Map<string, string>();
  const put = (list: string, section: string, id: string) => {
    const done = placed.get(list) ?? new Set<string>();
    placed.set(list, done);
    if (done.has(id)) return;
    done.add(id);
    const code = section.toLowerCase();
    const sections = out.get(list) ?? new Map<string, ListSection>();
    out.set(list, sections);
    if (!sections.has(code)) sections.set(code, { code, name: names.get(`${list}\n${code}`) ?? section, items: [] });
    sections.get(code)!.items.push(id);
  };

  for (const seed of seeds as Seed[]) {
    const list = seed?.reading_list_tag?.trim().toLowerCase();
    if (!list) continue;
    const themes = new Map((seed.themes ?? []).map((t) => [t.id, t]));
    for (const t of themes.values()) {
      // "B1" + "Deciding what to hand over"; a code that only repeats the title's start is left out.
      const repeats = t.title.toLowerCase().startsWith(t.code.toLowerCase());
      names.set(`${list}\n${t.code.toLowerCase()}`, repeats ? t.title : `${t.code} ${t.title}`);
    }
    for (const e of seed.entries ?? []) {
      const theme = themes.get(e.theme);
      const id = find({ ...e, item_id: e.match?.catalogue_id });
      if (!theme || !id) continue;
      if (e.priority === "aside") placed.set(list, (placed.get(list) ?? new Set<string>()).add(id));
      else put(list, theme.code, id);
    }
  }

  for (const rel of findReadingListManifests(repoRoot)) {
    let manifest: { projects?: string[]; items?: Array<Citation & { note?: string }> };
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, rel), "utf8"));
    } catch {
      continue; // `lit reading-list pending` reports a manifest that cannot be read
    }
    const list = manifest.projects?.[0]?.trim().toLowerCase();
    if (!list) continue;
    for (const it of manifest.items ?? []) {
      const section = noteSection(it.note);
      const id = section && find(it);
      if (section && id) put(list, section, id);
    }
  }
  return new Map([...out].map(([list, sections]) => [list, [...sections.values()].sort((a, b) => a.name.localeCompare(b.name))]));
}
