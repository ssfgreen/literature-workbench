import fs from "node:fs";
import path from "node:path";
import { PATHS, normalizeArxivId, normalizeDoi } from "./config.ts";
import { loadEdges, loadPapers, rebuildSqliteIndex, saveEdges, savePapers } from "./store.ts";
import type { Edge, Paper, WorkType } from "@lit-workbench/core/schema";

/**
 * Citation edges from the reference list in a work's own Markdown.
 *
 * Every other edge source (OpenAlex referenced_works, Semantic Scholar, Crossref, OpenCitations)
 * starts from a DOI or an index ID, and the indexes hold no reference list for most doctoral
 * theses, books and reports: a repository deposits the thesis PDF and its metadata, not its
 * bibliography. Those works therefore had no `cites` edges at all, so the graph showed them
 * unconnected and the PRISMA 1 to 2 hop citation trace could neither reach them nor pass
 * through them. The converted Markdown does hold the bibliography, so we read it here and link
 * each reference to the catalogue work it names (by DOI, arXiv ID, or title + year + first
 * author), as `pdf_extracted` edges.
 */

export interface LocalRefsOptions {
  /** Only these work types. Default: every work with Markdown and no outgoing `cites` edge. */
  types?: WorkType[];
  /** Also re-read works that already have outgoing `cites` edges. */
  all?: boolean;
  /** Only this paper. */
  paperId?: string;
  dryRun?: boolean;
  /** Work on these papers and edges in memory and save nothing: the caller writes what changed. */
  state?: { papers: Paper[]; edges: Edge[] };
}

export interface LocalRefsWorkResult {
  id: string;
  work_type: WorkType;
  markdown_path: string;
  reference_section_found: boolean;
  references_parsed: number;
  matched: Array<{ target_id: string; by: "doi" | "arxiv" | "title"; reference: string }>;
  unmatched_with_doi: string[];
}

export interface LocalRefsResult {
  works_read: number;
  works_without_reference_list: string[];
  references_parsed: number;
  references_matched: number;
  edges_added: number;
  works: LocalRefsWorkResult[];
}

const REF_HEADING = /^(\d+(\.\d+)*\.?\s*)?(references|reference list|bibliography|works cited|literature cited|references and notes)$/i;

const cleanInline = (s: string) =>
  s
    .replace(/<\/?(mark|sup|sub|u|i|b|em|strong)>/gi, "")
    .replace(/\*\*|__/g, "")
    .replace(/(?<!\w)_|_(?!\w)/g, "")
    .replace(/\s+/g, " ")
    .trim();

const squash = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");

const words = (s: string) =>
  ` ${s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()} `;

/** Every reference-list section in the document (a thesis may have one per chapter). */
export function findReferenceSections(md: string): string[][] {
  const lines = md.split(/\r?\n/);
  const sections: string[][] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^#{1,6}\s+(.*)$/);
    if (!m || !REF_HEADING.test(cleanInline(m[1]).replace(/[^\w\s.]/g, "").trim())) continue;
    let j = i + 1;
    while (j < lines.length && !/^#{1,6}\s+/.test(lines[j])) j++;
    sections.push(lines.slice(i + 1, j));
    i = j - 1;
  }
  return sections;
}

/** Split a reference section into entries. Entries start with a bullet, "[n]" or "n."; other lines continue the entry. */
export function parseReferenceEntries(section: string[]): string[] {
  const entries: string[] = [];
  let cur: string[] = [];
  const flush = () => {
    if (cur.length) entries.push(cleanInline(cur.join(" ")));
    cur = [];
  };
  for (const raw of section) {
    if (/^\s*<!--.*-->\s*$/.test(raw)) continue;
    if (!raw.trim()) continue;
    const startsEntry = /^(- (?!\s)|\[\d+\]\s|\d{1,4}\.\s)/.test(raw);
    if (startsEntry) flush();
    cur.push(raw.replace(/^\s*-\s+/, "").replace(/^\[\d+\]\s*/, "").replace(/^\d{1,4}\.\s+/, ""));
  }
  flush();
  return entries.filter((e) => e.length > 25 && /\b(19|20)\d\d(?!\d)/.test(e));
}

interface Target {
  paper: Paper;
  doi?: string;
  arxiv?: string;
  titleKey: string;
  year?: number;
  surname?: string;
}

function surnameOf(author?: string): string | undefined {
  if (!author || /et al|unknown|anonymous|\d/i.test(author)) return undefined;
  const a = author.includes(",") ? author.split(",")[0] : author.trim().split(/\s+/).pop() ?? "";
  const w = words(a).trim().split(" ").pop() ?? "";
  return w.length >= 2 ? w : undefined;
}

function buildTargets(papers: Paper[]): Target[] {
  return papers.map((p) => {
    const t = squash(p.title ?? "");
    return {
      paper: p,
      doi: normalizeDoi(p.doi),
      arxiv: normalizeArxivId(p.arxiv_id ?? undefined),
      // A prefix tolerates subtitles cut or punctuated differently in the citation.
      titleKey: t.slice(0, 40),
      year: p.year ?? undefined,
      surname: surnameOf(p.authors?.[0]),
    };
  });
}

/** The title appears as a title: after a sentence break or the year, and followed by punctuation. */
function standsAsTitle(ref: string, title: string): boolean {
  const fold = (x: string) => x.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const toks = fold(title).match(/[a-z0-9]+/g);
  if (!toks?.length) return false;
  const re = new RegExp(`(^|[.)]\\s*)${toks.join("[^a-z0-9]+")}\\s*([.?!:,]|$)`);
  return re.test(fold(cleanInline(ref)));
}

const DOI_IN_TEXT = /10\.\d{4,9}\/[^\s<>"\])]+(?:\([^\s<>"()]*\)[^\s<>"\])]*)?/gi;

/** The catalogue work a reference names, if any. */
export function matchReference(
  ref: string,
  targets: Target[],
  byDoi: Map<string, Target>,
  byArxiv: Map<string, Target>
): { target: Target; by: "doi" | "arxiv" | "title" } | undefined {
  const dois = [...ref.matchAll(DOI_IN_TEXT)].map((m) => normalizeDoi(m[0])).filter((d): d is string => Boolean(d));
  for (const d of dois) {
    const t = byDoi.get(d);
    if (t) return { target: t, by: "doi" };
  }
  const ax = normalizeArxivId(ref);
  if (ax && byArxiv.has(ax)) return { target: byArxiv.get(ax)!, by: "arxiv" };

  const s = squash(ref);
  const w = words(ref);
  const years = [...ref.matchAll(/\b(19|20)\d\d(?!\d)/g)].map((m) => Number(m[0]));
  let best: Target | undefined;
  for (const t of targets) {
    // Short or generic titles ("Introduction", "Trust") would match everywhere.
    if (t.titleKey.length < 18 || !s.includes(t.titleKey)) continue;
    // A short title ("Cognitive Offloading") must stand as the whole title, not a phrase inside a longer one.
    if (t.titleKey.length < 30 && !standsAsTitle(ref, t.paper.title)) continue;
    // Within three years: preprint versus published version.
    if (t.year && !years.some((y) => Math.abs(y - t.year!) <= 3)) continue;
    if (t.surname) {
      if (!w.includes(` ${t.surname} `)) continue;
    } else if (t.titleKey.length < 35) {
      continue;
    }
    if (!best || t.titleKey.length > best.titleKey.length) best = t;
  }
  return best ? { target: best, by: "title" } : undefined;
}

export function extractMarkdownCitations(opts: LocalRefsOptions = {}): LocalRefsResult {
  const papers = opts.state?.papers ?? loadPapers();
  const edges: Edge[] = opts.state?.edges ?? loadEdges();
  const hasOutgoing = new Set(edges.filter((e) => e.edge_type === "cites").map((e) => e.source_id));
  const edgeKeys = new Set(edges.map((e) => `${e.source_id}->${e.target_id}:${e.edge_type}`));

  const targets = buildTargets(papers);
  const byDoi = new Map(targets.filter((t) => t.doi).map((t) => [t.doi!, t]));
  const byArxiv = new Map(targets.filter((t) => t.arxiv).map((t) => [t.arxiv!, t]));

  const sources = papers.filter((p) => {
    if (!p.markdown_path) return false;
    if (opts.paperId) return p.id === opts.paperId;
    if (opts.types?.length && !opts.types.includes(p.work_type)) return false;
    return opts.all || !hasOutgoing.has(p.id);
  });

  const result: LocalRefsResult = {
    works_read: 0,
    works_without_reference_list: [],
    references_parsed: 0,
    references_matched: 0,
    edges_added: 0,
    works: [],
  };

  for (const p of sources) {
    const mdPath = path.join(PATHS.repoRoot, p.markdown_path!);
    if (!fs.existsSync(mdPath)) continue;
    result.works_read++;
    const md = fs.readFileSync(mdPath, "utf8");
    const sections = findReferenceSections(md);
    const refs = [...new Set(sections.flatMap(parseReferenceEntries))];
    const work: LocalRefsWorkResult = {
      id: p.id,
      work_type: p.work_type,
      markdown_path: p.markdown_path!,
      reference_section_found: sections.length > 0,
      references_parsed: refs.length,
      matched: [],
      unmatched_with_doi: [],
    };
    if (!sections.length) result.works_without_reference_list.push(p.id);

    const linked = new Set<string>();
    for (const ref of refs) {
      const hit = matchReference(ref, targets, byDoi, byArxiv);
      if (!hit || hit.target.paper.id === p.id) {
        if (!hit && /10\.\d{4,9}\//.test(ref)) work.unmatched_with_doi.push(ref);
        continue;
      }
      const targetId = hit.target.paper.id;
      if (linked.has(targetId)) continue;
      linked.add(targetId);
      work.matched.push({ target_id: targetId, by: hit.by, reference: ref.slice(0, 300) });
      const key = `${p.id}->${targetId}:cites`;
      if (!edgeKeys.has(key)) {
        edgeKeys.add(key);
        edges.push({
          source_id: p.id,
          target_id: targetId,
          edge_type: "cites",
          origin: "pdf_extracted",
          note: `Reference list of ${p.markdown_path} (matched by ${hit.by}).`,
          context_sentence: ref.slice(0, 300),
        });
        result.edges_added++;
      }
    }
    result.references_parsed += refs.length;
    result.references_matched += work.matched.length;
    result.works.push(work);
  }

  if (!opts.dryRun && result.edges_added > 0) {
    const inDeg = new Map<string, number>();
    for (const e of edges) if (e.edge_type === "cites") inDeg.set(e.target_id, (inDeg.get(e.target_id) ?? 0) + 1);
    for (const p of papers) {
      const n = inDeg.get(p.id) ?? 0;
      if (n > (p.local_in_degree ?? 0)) p.local_in_degree = n;
    }
    if (!opts.state) {
      saveEdges(edges);
      savePapers(papers);
      rebuildSqliteIndex();
    }
  }
  return result;
}
