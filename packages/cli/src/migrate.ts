import fs from "node:fs";
import path from "node:path";
import {
  PATHS,
  ensureDir,
  normalizeArxivId,
  normalizeDoi,
  normalizeTitle,
  slugifyCitekey,
} from "./config.ts";
import {
  loadEdges,
  loadPapers,
  rebuildSqliteIndex,
  saveEdges,
  saveLineages,
  savePapers,
} from "./store.ts";
import type { Discipline, Edge, Lineage, Paper, ReadingTier, WorkType } from "@lit-workbench/core/schema";

// RFC 4180 CSV parser supporting multiline quotes and escaped ""
function parseCsv(text: string): Record<string, string>[] {
  const clean = text.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (ch !== "\r") {
      field += ch;
    }
  }
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  if (rows.length < 2) return [];
  const header = rows[0].map((h) => h.trim());
  return rows
    .slice(1)
    .filter((r) => r.some((cell) => cell.trim().length > 0))
    .map((r) => {
      const obj: Record<string, string> = {};
      header.forEach((h, idx) => {
        obj[h] = (r[idx] ?? "").trim();
      });
      return obj;
    });
}

function parseStemMetadata(stem: string): { authors: string[]; year: number | null; title: string } {
  const m = stem.match(/^(.+?)\s+-\s+(\d{4})\s+-\s+(.+)$/);
  if (m) {
    return { authors: [m[1].trim()], year: Number(m[2]), title: m[3].trim() };
  }
  if (/flavell1979/i.test(stem)) {
    return {
      authors: ["John H. Flavell"],
      year: 1979,
      title: "Metacognition and Cognitive Monitoring: A New Area of Cognitive-Developmental Inquiry",
    };
  }
  if (/Complacency and Bias/i.test(stem)) {
    return {
      authors: ["Raja Parasuraman", "Dietrich H. Manzey"],
      year: 2010,
      title: "Complacency and Bias in Human Use of Automation: An Attentional Integration",
    };
  }
  return { authors: [], year: null, title: stem };
}

function extractMarkdownSignals(mdPath: string): {
  frontTitle?: string;
  doi?: string;
  arxiv_id?: string;
  abstract?: string;
  hasHighlights: boolean;
} {
  const raw = fs.readFileSync(mdPath, "utf8");
  const head = raw.slice(0, 12_000);
  const titleMatch = head.match(/^title:\s*['"]?(.+?)['"]?\s*$/m);
  let frontTitle = titleMatch ? titleMatch[1].replace(/\\'/g, "'").trim() : undefined;
  if (frontTitle && /^.+?\s+-\s+\d{4}\s+-\s+/.test(frontTitle)) {
    frontTitle = frontTitle.replace(/^.+?\s+-\s+\d{4}\s+-\s+/, "").trim();
  }

  // Look for DOI / arXiv in header/first pages (stop before HTML tags or whitespace)
  const doiMatch = head.match(/(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)(10\.\d{4,9}\/[^\s\]<>"]+)/i);
  const arxivMatch = head.match(/arXiv:\s*(\d{4}\.\d{4,5})/i);
  const hasHighlights = raw.includes("<mark>");

  // Extract abstract text if present
  let abstract: string | undefined;
  const absMatch = head.match(/#+\s*\*{0,2}abstract\*{0,2}\s*\n+([\s\S]{80,2200}?)(?=\n#+\s|\n\*\*Keywords|\nKeywords|\nCCS CONCEPTS|\n<!-- page 2)/i);
  if (absMatch) {
    abstract = absMatch[1]
      .replace(/<\/?mark>/g, "")
      .replace(/<sup>.*?<\/sup>/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 1800);
  }

  return {
    frontTitle,
    doi: normalizeDoi(doiMatch?.[1]),
    arxiv_id: normalizeArxivId(arxivMatch?.[1]),
    abstract,
    hasHighlights,
  };
}

function inferDiscipline(tags: string[], title: string, fallback: Discipline = "HCI"): Discipline {
  const blob = `${tags.join(" ")} ${title}`.toLowerCase();
  if (blob.includes("philosophy-of-mind") || blob.includes("extended mind") || blob.includes("phenomenology")) {
    return "Philosophy";
  }
  if (
    blob.includes("sycophancy") ||
    blob.includes("abstention") ||
    blob.includes("underspec") ||
    blob.includes("clarif") ||
    blob.includes("rlhf") ||
    blob.includes("steering") ||
    blob.includes("pragmatic")
  ) {
    return "NLP";
  }
  if (
    blob.includes("education") ||
    blob.includes("teacher") ||
    blob.includes("classroom") ||
    blob.includes("student") ||
    blob.includes("pedagog") ||
    blob.includes("self-regulated-learning")
  ) {
    return "AIEd";
  }
  if (
    blob.includes("metamemory") ||
    blob.includes("judgments-of-learning") ||
    blob.includes("cognitive-offloading") ||
    blob.includes("metacognitive-monitoring") ||
    blob.includes("google effects") ||
    blob.includes("dual-process")
  ) {
    return "CogPsy";
  }
  return fallback;
}

function inferLenses(discipline: Discipline, tags: string[]): Paper["lenses"] {
  const lenses = new Set<string>();
  const t = tags.join(" ").toLowerCase();
  if (discipline === "HCI" || t.includes("overreliance") || t.includes("cognitive-forcing") || t.includes("design-interventions") || t.includes("knowledge-work")) {
    lenses.add("hci-offloading-reliance");
  }
  if (discipline === "NLP" || t.includes("ai-uncertainty") || t.includes("ai-agents")) {
    lenses.add("nlp-behavior-alignment");
  }
  if (discipline === "CogPsy" || discipline === "Philosophy" || t.includes("metacognition") || t.includes("cognitive-offloading") || t.includes("deskilling") || t.includes("illusions-of-competence")) {
    lenses.add("cogpsy-metacognition");
  }
  if (discipline === "AIEd" || t.includes("education") || t.includes("learning-outcomes")) {
    lenses.add("aied-teaching-relational");
  }
  if (!lenses.size) lenses.add("hci-offloading-reliance");
  return [...lenses].map((lens_id) => ({ lens_id }));
}

function parseTier(raw?: string): ReadingTier {
  const s = (raw ?? "").toLowerCase();
  if (s.includes("tier 1") || s.includes("p1") || s === "high") return "tier1";
  if (s.includes("tier 2") || s.includes("p2") || s === "medium") return "tier2";
  if (s.includes("tier 3") || s.includes("p3") || s === "low") return "tier3";
  return "unscreened";
}

function findExistingPaper(
  papers: Map<string, Paper>,
  candidate: { doi?: string; arxiv_id?: string; title: string; year: number | null; authors: string[] }
): Paper | undefined {
  if (candidate.doi) {
    for (const p of papers.values()) {
      if (p.doi && p.doi === candidate.doi) return p;
    }
  }
  if (candidate.arxiv_id) {
    for (const p of papers.values()) {
      if (p.arxiv_id && p.arxiv_id === candidate.arxiv_id) return p;
    }
  }
  const norm = normalizeTitle(candidate.title);
  if (norm.length < 10) return undefined;
  const candWords = new Set(norm.split(" ").filter((w) => w.length > 2));
  for (const p of papers.values()) {
    const pNorm = normalizeTitle(p.title);
    if (pNorm === norm) return p;
    if (pNorm.length > 18 && (pNorm.startsWith(norm.slice(0, 32)) || norm.startsWith(pNorm.slice(0, 32)))) {
      if (!candidate.year || !p.year || Math.abs(candidate.year - p.year) <= 1) return p;
    }
    const pWords = new Set(pNorm.split(" ").filter((w) => w.length > 2));
    if (candWords.size >= 4 && pWords.size >= 4) {
      let inter = 0;
      for (const w of candWords) if (pWords.has(w)) inter++;
      const jaccard = inter / (candWords.size + pWords.size - inter);
      if (jaccard >= 0.75 && (!candidate.year || !p.year || Math.abs(candidate.year - p.year) <= 1)) {
        return p;
      }
    }
  }
  return undefined;
}

function uniqueId(base: string, papers: Map<string, Paper>): string {
  if (!papers.has(base)) return base;
  let i = 2;
  while (papers.has(`${base}_${i}`)) i++;
  return `${base}_${i}`;
}

const FOUNDATIONAL_BOOKS: Array<{
  title: string;
  authors: string[];
  year: number;
  venue: string;
  discipline: Discipline;
  work_type: WorkType;
  lens: string;
  notes: string;
}> = [
  {
    title: "The Reflective Practitioner: How Professionals Think in Action",
    authors: ["Donald A. Schön"],
    year: 1983,
    venue: "Basic Books",
    discipline: "AIEd",
    work_type: "book",
    lens: "aied-teaching-relational",
    notes: "Foundational account of reflection-in-action and reflection-on-action in professional practice.",
  },
  {
    title: "Caring: A Feminine Approach to Ethics and Moral Education",
    authors: ["Nel Noddings"],
    year: 1984,
    venue: "University of California Press",
    discipline: "AIEd",
    work_type: "book",
    lens: "aied-teaching-relational",
    notes: "Teaching as a caring relation; normative core for why relational work resists frictionless delegation.",
  },
  {
    title: "The Last Human Job: The Work of Connecting in a Disconnected World",
    authors: ["Allison J. Pugh"],
    year: 2024,
    venue: "Princeton University Press",
    discipline: "AIEd",
    work_type: "book",
    lens: "aied-teaching-relational",
    notes: "Connective labour and the risks of automating relational work in teaching and care.",
  },
  {
    title: "Teachers and Texts: A Political Economy of Class and Gender Relations in Education",
    authors: ["Michael W. Apple"],
    year: 1986,
    venue: "Routledge",
    discipline: "AIEd",
    work_type: "book",
    lens: "aied-teaching-relational",
    notes: "Deskilling and intensification of teaching via prepackaged curricula; historical precursor to GenAI lesson planning.",
  },
  {
    title: "Disappearing Acts: Gender, Power, and Relational Practice at Work",
    authors: ["Joyce K. Fletcher"],
    year: 1999,
    venue: "MIT Press",
    discipline: "HCI",
    work_type: "book",
    lens: "aied-teaching-relational",
    notes: "How relational work is rendered invisible by productivity metrics.",
  },
  {
    title: "Cognition in the Wild",
    authors: ["Edwin Hutchins"],
    year: 1995,
    venue: "MIT Press",
    discipline: "CogPsy",
    work_type: "book",
    lens: "cogpsy-metacognition",
    notes: "Distributed cognition across people, artefacts, and institutional routines.",
  },
  {
    title: "The Managed Heart: Commercialization of Human Feeling",
    authors: ["Arlie Russell Hochschild"],
    year: 1983,
    venue: "University of California Press",
    discipline: "AIEd",
    work_type: "book",
    lens: "aied-teaching-relational",
    notes: "Emotional labour in service and teaching professions.",
  },
  {
    title: "Those Who Understand: Knowledge Growth in Teaching",
    authors: ["Lee S. Shulman"],
    year: 1986,
    venue: "Educational Researcher",
    discipline: "AIEd",
    work_type: "paper",
    lens: "aied-teaching-relational",
    notes: "Pedagogical Content Knowledge (PCK) — domain-specific teacher judgement.",
  },
];

export function runMigration(): {
  papersTotal: number;
  markdownImported: number;
  thesesImported: number;
  coreMapImported: number;
  disImported: number;
  combinedMapImported: number;
  combinedMapMatched: number;
  relatedCandidatesImported: number;
  booksImported: number;
  edgesTotal: number;
} {
  const now = new Date().toISOString();
  const papers = new Map<string, Paper>(loadPapers().map((p) => [p.id, p]));
  const stemToId = new Map<string, string>();
  const edges: Edge[] = loadEdges();

  let markdownImported = 0;
  let thesesImported = 0;
  let coreMapImported = 0;
  let disImported = 0;
  let combinedMapImported = 0;
  let combinedMapMatched = 0;
  let relatedCandidatesImported = 0;
  let booksImported = 0;

  // Copy legacy overrides if not yet in data/
  const legacyOverrides = path.join(PATHS.legacyRelatedWorkDir, "overrides.json");
  if (fs.existsSync(legacyOverrides) && !fs.existsSync(PATHS.overridesJson)) {
    ensureDir(PATHS.dataDir);
    fs.copyFileSync(legacyOverrides, PATHS.overridesJson);
  }

  // 1. Import _markdown/ papers + tags.json
  const tagsPath = path.join(PATHS.legacyMarkdownDir, "tags.json");
  const mdTags: Record<string, string[]> = fs.existsSync(tagsPath)
    ? (JSON.parse(fs.readFileSync(tagsPath, "utf8")) as Record<string, string[]>)
    : {};

  if (fs.existsSync(PATHS.legacyMarkdownDir)) {
    for (const file of fs.readdirSync(PATHS.legacyMarkdownDir).sort()) {
      if (!file.endsWith(".md") || ["index.md", "tags.md", "ALL_PAPERS.md"].includes(file)) continue;
      const stem = file.replace(/\.md$/, "");
      const relMd = `_markdown/${file}`;
      const fullPath = path.join(PATHS.legacyMarkdownDir, file);
      const parsed = parseStemMetadata(stem);
      const sig = extractMarkdownSignals(fullPath);
      const title = sig.frontTitle && sig.frontTitle.length > parsed.title.length ? sig.frontTitle : parsed.title;
      const tags = mdTags[stem] ?? [];
      const discipline = inferDiscipline(tags, title);

      const existing = findExistingPaper(papers, {
        doi: sig.doi,
        arxiv_id: sig.arxiv_id,
        title,
        year: parsed.year,
        authors: parsed.authors,
      });

      if (existing) {
        existing.markdown_path = relMd;
        existing.pdf_filename = `${stem}.pdf`;
        existing.doi = existing.doi ?? sig.doi;
        existing.arxiv_id = existing.arxiv_id ?? sig.arxiv_id;
        existing.abstract = existing.abstract ?? sig.abstract;
        existing.has_human_highlights = existing.has_human_highlights || sig.hasHighlights;
        existing.tags = [...new Set([...existing.tags, ...tags])];
        if (existing.read_depth === "abstract_only") {
          existing.read_depth = sig.hasHighlights ? "human_skimmed" : "fulltext_unread";
        }
        if (!existing.sources.includes("_markdown")) existing.sources.push("_markdown");
        existing.updated_at = now;
        stemToId.set(stem, existing.id);
      } else {
        const id = uniqueId(slugifyCitekey(parsed.authors, parsed.year, title), papers);
        const paper: Paper = {
          id,
          work_type: "paper",
          title,
          authors: parsed.authors,
          year: parsed.year,
          doi: sig.doi,
          arxiv_id: sig.arxiv_id,
          discipline,
          version_status: sig.doi && !sig.doi.startsWith("10.48550/") ? "published_fulltext" : sig.arxiv_id ? "preprint_only" : "published_fulltext",
          read_depth: sig.hasHighlights ? "human_skimmed" : "fulltext_unread",
          reading_tier: "tier2",
          lenses: inferLenses(discipline, tags),
          tags,
          abstract: sig.abstract,
          markdown_path: relMd,
          pdf_filename: `${stem}.pdf`,
          has_human_highlights: sig.hasHighlights,
          sources: ["_markdown"],
          created_at: now,
          updated_at: now,
        };
        papers.set(id, paper);
        stemToId.set(stem, id);
        markdownImported++;
      }
    }
  }

  // 2. Import thesis/_markdown/ theses
  const thesisTagsPath = path.join(PATHS.legacyThesisMarkdownDir, "tags.json");
  const thesisTags: Record<string, string[]> = fs.existsSync(thesisTagsPath)
    ? (JSON.parse(fs.readFileSync(thesisTagsPath, "utf8")) as Record<string, string[]>)
    : {};

  if (fs.existsSync(PATHS.legacyThesisMarkdownDir)) {
    for (const file of fs.readdirSync(PATHS.legacyThesisMarkdownDir).sort()) {
      if (!file.endsWith(".md") || ["index.md", "tags.md", "ALL_THESES.md"].includes(file)) continue;
      const stem = file.replace(/\.md$/, "");
      const relMd = `thesis/_markdown/${file}`;
      const fullPath = path.join(PATHS.legacyThesisMarkdownDir, file);
      const parsed = parseStemMetadata(stem);
      const sig = extractMarkdownSignals(fullPath);
      const title = sig.frontTitle && sig.frontTitle.length > parsed.title.length ? sig.frontTitle : parsed.title;
      const tags = [...new Set([...(thesisTags[stem] ?? []), "phd-thesis"])];
      const existing = findExistingPaper(papers, { title, year: parsed.year, authors: parsed.authors });
      if (existing) {
        existing.work_type = "thesis";
        existing.markdown_path = relMd;
        existing.reading_tier = "tier1";
        existing.updated_at = now;
        stemToId.set(stem, existing.id);
      } else {
        const id = uniqueId(slugifyCitekey(parsed.authors, parsed.year, title), papers);
        papers.set(id, {
          id,
          work_type: "thesis",
          title,
          authors: parsed.authors,
          year: parsed.year,
          discipline: "Multi",
          version_status: "published_fulltext",
          read_depth: sig.hasHighlights ? "human_skimmed" : "fulltext_unread",
          reading_tier: "tier1",
          lenses: [
            { lens_id: "hci-offloading-reliance", priority: "high" },
            { lens_id: "cogpsy-metacognition", priority: "high" },
          ],
          tags,
          abstract: sig.abstract,
          markdown_path: relMd,
          pdf_filename: `${stem}.pdf`,
          has_human_highlights: sig.hasHighlights,
          sources: ["thesis/_markdown"],
          created_at: now,
          updated_at: now,
        });
        stemToId.set(stem, id);
        thesesImported++;
      }
    }
  }

  // 3. Import _literature_sources/core_literature_map.csv (NLP + Bridge core)
  const coreCsvPath = path.join(PATHS.legacySourcesDir, "core_literature_map.csv");
  if (fs.existsSync(coreCsvPath)) {
    const rows = parseCsv(fs.readFileSync(coreCsvPath, "utf8"));
    for (const r of rows) {
      const ref = r["Reference"] || "";
      const focus = r["Title / Focus & Notes"] || "";
      if (!ref && !focus) continue;
      const discRaw = (r["Discipline"] || "").trim();
      const discipline: Discipline =
        discRaw === "NLP" ? "NLP" : discRaw === "Bridge" ? "Multi" : "HCI";
      const year = r["Year"] && /^\d{4}$/.test(r["Year"]) ? Number(r["Year"]) : null;
      const arxivId = normalizeArxivId(`${ref} ${focus}`);
      const quotedTitle = focus.match(/["“]([^"”]+)["”]/)?.[1];
      const title = quotedTitle || focus.split("—")[0].trim() || ref;
      const authors = [ref.replace(/\s*\([^)]*\)/g, "").trim()].filter(Boolean);
      const tier = parseTier(r["Reading_Diet_Tier"]);
      const lensId = discipline === "NLP" ? "nlp-behavior-alignment" : "hci-offloading-reliance";
      const lensEntry = {
        lens_id: lensId,
        priority: tier === "tier1" ? ("high" as const) : ("medium" as const),
        rationale: focus,
        phd_stage: r["PhD Stage"] || undefined,
        gap_link: r["Gap Link"] || undefined,
        reliance_frame: r["Reliance Frame"] || undefined,
      };

      const existing = findExistingPaper(papers, { arxiv_id: arxivId, title, year, authors });
      if (existing) {
        if (!existing.lenses.some((l) => l.lens_id === lensId)) existing.lenses.push(lensEntry);
        if (tier === "tier1") existing.reading_tier = "tier1";
        existing.notes = [existing.notes, focus].filter(Boolean).join(" | ");
        existing.arxiv_id = existing.arxiv_id ?? arxivId;
        if (!existing.sources.includes("core_literature_map.csv")) existing.sources.push("core_literature_map.csv");
        existing.updated_at = now;
      } else {
        const id = uniqueId(slugifyCitekey(authors, year, title), papers);
        papers.set(id, {
          id,
          work_type: /thesis/i.test(ref + focus) ? "thesis" : /note/i.test(r["Library Status"] || "") ? "tech_report" : "paper",
          title,
          authors,
          year,
          arxiv_id: arxivId,
          discipline,
          version_status: arxivId ? "preprint_only" : "abstract_only",
          read_depth: "abstract_only",
          reading_tier: tier,
          lenses: [lensEntry],
          tags: [
            discipline.toLowerCase(),
            ...(r["Subgroup"] ? [r["Subgroup"].toLowerCase().replace(/[^a-z0-9]+/g, "-")] : []),
            ...(r["Reliance Frame"] ? [`frame-${r["Reliance Frame"].toLowerCase().replace(/[^a-z0-9]+/g, "-")}`] : []),
          ],
          notes: focus,
          sources: ["core_literature_map.csv"],
          created_at: now,
          updated_at: now,
        });
        coreMapImported++;
      }
    }
  }

  // 4. Import _literature_sources/dis_citations.csv (CHI/DIS '24-'26 with DOIs)
  const disCsvPath = path.join(PATHS.legacySourcesDir, "dis_citations.csv");
  if (fs.existsSync(disCsvPath)) {
    const rows = parseCsv(fs.readFileSync(disCsvPath, "utf8"));
    for (const r of rows) {
      const title = r["Title"] || "";
      if (!title) continue;
      const year = r["Year"] && /^\d{4}$/.test(r["Year"]) ? Number(r["Year"]) : null;
      const doi = normalizeDoi(r["DOI / ID"]);
      const arxivId = normalizeArxivId(r["DOI / ID"]);
      const authors = (r["Authors"] || "")
        .split(/,\s*&\s*|&\s*|,\s*/)
        .map((a) => a.trim())
        .filter((a) => a && !/^verify/i.test(a));
      const theme = r["Theme"] || "";
      const discipline: Discipline = /teacher|classroom/i.test(theme) ? "AIEd" : "HCI";
      const tier = parseTier(r["Priority"]);
      const lensId = discipline === "AIEd" ? "aied-teaching-relational" : "hci-offloading-reliance";

      const existing = findExistingPaper(papers, { doi, arxiv_id: arxivId, title, year, authors });
      if (existing) {
        existing.doi = existing.doi ?? doi;
        existing.arxiv_id = existing.arxiv_id ?? arxivId;
        existing.venue = existing.venue ?? (r["Venue"] || undefined);
        if (tier === "tier1") existing.reading_tier = "tier1";
        existing.notes = [existing.notes, r["Notes & Integration Strategy"]].filter(Boolean).join(" | ");
        if (!existing.sources.includes("dis_citations.csv")) existing.sources.push("dis_citations.csv");
        existing.updated_at = now;
      } else {
        const id = uniqueId(slugifyCitekey(authors, year, title), papers);
        papers.set(id, {
          id,
          work_type: /policy/i.test(r["Venue"] || "") ? "policy" : "paper",
          title,
          authors,
          year,
          venue: r["Venue"] || undefined,
          doi,
          arxiv_id: arxivId,
          discipline,
          version_status: doi ? "paywalled" : arxivId ? "preprint_only" : "abstract_only",
          read_depth: "abstract_only",
          reading_tier: tier,
          lenses: [
            {
              lens_id: lensId,
              priority: tier === "tier1" ? "high" : "medium",
              rationale: r["Notes & Integration Strategy"] || undefined,
            },
          ],
          tags: [
            "dis-target",
            ...(theme ? [theme.toLowerCase().replace(/[^a-z0-9]+/g, "-")] : []),
          ],
          notes: r["Notes & Integration Strategy"] || undefined,
          sources: ["dis_citations.csv"],
          created_at: now,
          updated_at: now,
        });
        disImported++;
      }
    }
  }

  // 4.5. Import updated combined_literature_map.xlsx exports (All works + Src Offloading + Src Teacher AI + To get)
  const combinedAllPath = path.join(PATHS.legacySourcesDir, "combined_all_works.csv");
  if (fs.existsSync(combinedAllPath)) {
    // Build rich author/venue lookup from Src Offloading and Src Teacher AI
    const detailByDoi = new Map<string, { authors: string[]; venue?: string; tags: string[]; notes?: string }>();
    const detailByTitle = new Map<string, { authors: string[]; venue?: string; tags: string[]; notes?: string }>();
    for (const auxFile of ["offloading_references.csv", "teacher_ai_offloading_literature.csv"]) {
      const auxPath = path.join(PATHS.legacySourcesDir, auxFile);
      if (!fs.existsSync(auxPath)) continue;
      for (const r of parseCsv(fs.readFileSync(auxPath, "utf8"))) {
        const authors = (r["author(s)"] || "")
          .split(/\s*;\s*/)
          .map((a) => a.trim())
          .filter(Boolean);
        const tags = (r["tags"] || "")
          .split(/\s*;\s*|\s*,\s*/)
          .map((t) => t.trim().toLowerCase().replace(/\s+/g, "-"))
          .filter(Boolean);
        const entry = {
          authors,
          venue: r["venue"] || undefined,
          tags,
          notes: r["notes"] || undefined,
        };
        const d = normalizeDoi(r["DOI"]);
        if (d) detailByDoi.set(d, entry);
        const nt = normalizeTitle(r["title"] || "");
        if (nt) detailByTitle.set(nt, entry);
      }
    }

    // Build To-get priority lookup
    const toGetOrder = new Map<string, string>();
    const toGetPath = path.join(PATHS.legacySourcesDir, "combined_to_get.csv");
    if (fs.existsSync(toGetPath)) {
      for (const r of parseCsv(fs.readFileSync(toGetPath, "utf8"))) {
        const key = normalizeTitle(r["Title"] || r["Work"] || "");
        if (key && r["Get order"]) toGetOrder.set(key, r["Get order"]);
      }
    }

    // Build Repo file lookup on existing papers
    const byMdPath = new Map<string, Paper>();
    for (const p of papers.values()) {
      if (p.markdown_path) byMdPath.set(p.markdown_path, p);
    }

    const rows = parseCsv(fs.readFileSync(combinedAllPath, "utf8"));
    for (const r of rows) {
      const status = (r["Status"] || "").trim();
      const title = (r["Title"] || r["Work"] || "").trim();
      if (!title) continue;
      const year = r["Year"] && /^\d{4}$/.test(r["Year"]) ? Number(r["Year"]) : null;
      const doiRaw = r["DOI / ID"] || "";
      const doi = normalizeDoi(doiRaw);
      const arxivId = normalizeArxivId(doiRaw);
      const repoFile = (r["Repo file"] || "").trim();
      const zoteroKey = (r["Zotero key"] || "").trim() || undefined;
      const inZot = (r["In Zotero?"] || "").trim();
      const zoteroStatus: Paper["zotero_status"] =
        inZot === "Yes, with PDF"
          ? "in_zotero_pdf"
          : inZot === "Yes, no PDF"
            ? "in_zotero_no_pdf"
            : "not_in_zotero";
      const detail = (doi ? detailByDoi.get(doi) : undefined) || detailByTitle.get(normalizeTitle(title));
      const fallbackAuthor = (r["Work"] || "").replace(/\s+\d{4}.*$/, "").trim();
      const authors = detail?.authors.length ? detail.authors : fallbackAuthor ? [fallbackAuthor] : [];
      const rowTags = (r["Tags"] || "")
        .split(/\s*;\s*|\s*,\s*/)
        .map((t) => t.trim().toLowerCase().replace(/\s+/g, "-"))
        .filter(Boolean);
      const allTags = [...new Set([...rowTags, ...(detail?.tags ?? [])])];
      const groupings = (r["Groupings"] || "")
        .split(/\s*;\s*|\s*\|\s*/)
        .map((g) => g.trim())
        .filter(Boolean);
      const checkNote = (r["Check"] || "").trim() || undefined;

      // Determine discipline cleanly from spreadsheet signals
      const sourcesStr = r["Sources"] || "";
      const isTeacherAi = r["In teacher-AI lit?"] === "Yes" || /teacher/i.test(sourcesStr + " " + groupings.join(" "));
      const isOffloading = r["In offloading refs?"] === "Yes";
      const isCoreNlp = /^NLP-/i.test(r["Core ID"] || "");
      const isBridge = /^BRG-/i.test(r["Core ID"] || "");
      let discipline: Discipline;
      if (isCoreNlp) discipline = "NLP";
      else if (isBridge) discipline = "Multi";
      else if (isTeacherAi) discipline = inferDiscipline(allTags, title, "AIEd");
      else if (isOffloading) discipline = inferDiscipline(allTags, title, "CogPsy");
      else discipline = inferDiscipline(allTags, title, "HCI");

      // Determine reading tier
      const getOrd = toGetOrder.get(normalizeTitle(title)) || "";
      const tierRaw = [r["Core reading tier"], r["DIS priority"], getOrd].filter(Boolean).join(" ");
      let tier = parseTier(tierRaw);
      if (tier === "unscreened") {
        if (getOrd.startsWith("1")) tier = "tier1";
        else if (getOrd.startsWith("2")) tier = "tier2";
        else if (getOrd.startsWith("3")) tier = "tier3";
        else if (status === "In Zotero (PDF)" || status === "In repo") tier = "tier2";
        else tier = "tier2";
      }

      const existing =
        (repoFile ? byMdPath.get(repoFile) : undefined) ||
        findExistingPaper(papers, { doi, arxiv_id: arxivId, title, year, authors });

      if (existing) {
        existing.doi = existing.doi ?? doi;
        existing.arxiv_id = existing.arxiv_id ?? arxivId;
        existing.venue = existing.venue ?? detail?.venue;
        if (detail?.authors.length && (!existing.authors.length || existing.authors.some((a) => /et al/i.test(a)))) {
          existing.authors = detail.authors;
        }
        existing.zotero_key = zoteroKey ?? existing.zotero_key;
        existing.zotero_status = zoteroStatus;
        existing.check_note = checkNote ?? existing.check_note;
        existing.groupings = [...new Set([...(existing.groupings ?? []), ...groupings])];
        existing.tags = [...new Set([...existing.tags, ...allTags])];
        if (tier === "tier1") existing.reading_tier = "tier1";
        if (r["Notes"] && (!existing.notes || r["Notes"].length > existing.notes.length)) {
          existing.notes = r["Notes"];
        }
        if (isTeacherAi && !existing.lenses.some((l) => l.lens_id === "aied-teaching-relational")) {
          existing.lenses.push({ lens_id: "aied-teaching-relational", priority: tier === "tier1" ? "high" : "medium" });
        }
        if (isOffloading && !existing.lenses.some((l) => l.lens_id === "cogpsy-metacognition")) {
          existing.lenses.push({ lens_id: "cogpsy-metacognition", priority: tier === "tier1" ? "high" : "medium" });
        }
        if (!existing.sources.includes("combined_literature_map.xlsx")) {
          existing.sources.push("combined_literature_map.xlsx");
        }
        existing.updated_at = now;
        combinedMapMatched++;
      } else {
        const id = uniqueId(slugifyCitekey(authors, year, title), papers);
        const workType: WorkType =
          status === "Not a paper"
            ? "tech_report"
            : /book|press|routledge|basic books/i.test(`${detail?.venue ?? ""} ${r["Notes"] ?? ""}`)
              ? "book"
              : /thesis|dissertation/i.test(`${title} ${r["Notes"] ?? ""}`)
                ? "thesis"
                : "paper";
        const lenses = inferLenses(discipline, allTags);
        if (isTeacherAi && !lenses.some((l) => l.lens_id === "aied-teaching-relational")) {
          lenses.push({ lens_id: "aied-teaching-relational" });
        }
        if (isOffloading && !lenses.some((l) => l.lens_id === "cogpsy-metacognition")) {
          lenses.push({ lens_id: "cogpsy-metacognition" });
        }
        papers.set(id, {
          id,
          work_type: workType,
          title,
          authors,
          year,
          venue: detail?.venue,
          doi,
          arxiv_id: arxivId,
          zotero_key: zoteroKey,
          zotero_status: zoteroStatus,
          discipline,
          version_status:
            workType === "book"
              ? "book_ref"
              : doi && !doi.startsWith("10.48550/")
                ? "paywalled"
                : arxivId
                  ? "preprint_only"
                  : "abstract_only",
          read_depth: "abstract_only",
          reading_tier: tier,
          lenses,
          groupings,
          tags: allTags,
          notes: r["Notes"] || detail?.notes || undefined,
          check_note: checkNote,
          sources: ["combined_literature_map.xlsx"],
          created_at: now,
          updated_at: now,
        });
        combinedMapImported++;
      }
    }
  }

  // 5. Import foundational books/classics from literature_map.md
  for (const b of FOUNDATIONAL_BOOKS) {
    const existing = findExistingPaper(papers, { title: b.title, year: b.year, authors: b.authors });
    if (!existing) {
      const id = uniqueId(slugifyCitekey(b.authors, b.year, b.title), papers);
      papers.set(id, {
        id,
        work_type: b.work_type,
        title: b.title,
        authors: b.authors,
        year: b.year,
        venue: b.venue,
        discipline: b.discipline,
        version_status: b.work_type === "book" ? "book_ref" : "abstract_only",
        read_depth: "abstract_only",
        reading_tier: "tier2",
        lenses: [{ lens_id: b.lens, priority: "medium", rationale: b.notes }],
        tags: ["foundational", b.work_type],
        notes: b.notes,
        sources: ["literature_map.md"],
        created_at: now,
        updated_at: now,
      });
      booksImported++;
    }
  }

  // 6. Import internal citation edges + top high-priority screened candidates from _related_work/
  const rwWorksPath = path.join(PATHS.legacyRelatedWorkDir, "works.json");
  const rwScreenPath = path.join(PATHS.legacyRelatedWorkDir, "screening.json");
  if (fs.existsSync(rwWorksPath)) {
    const works = JSON.parse(fs.readFileSync(rwWorksPath, "utf8")) as Array<{
      key: string;
      ref: string;
      contexts?: Array<{ citing: string; sentence: string }>;
    }>;
    const screening: Record<
      string,
      { short?: string; studies?: string[]; priority?: "high" | "medium"; why?: string } | null
    > = fs.existsSync(rwScreenPath) ? JSON.parse(fs.readFileSync(rwScreenPath, "utf8")) : {};

    for (const w of works) {
      const doi = normalizeDoi(w.ref.match(/10\.\d{4,9}\/[^\s,;"]+/)?.[0]);
      const yearMatch = w.ref.match(/\b(19\d{2}|20\d{2})\b/);
      const year = yearMatch ? Number(yearMatch[1]) : null;
      const scr = screening[w.key];
      const titleCandidate =
        scr?.short?.replace(/^[^.]+\.\s*/, "").trim() ||
        w.ref.replace(/^[^(]+\(\d{4}\)\.\s*/, "").split(".")[0].trim();

      // First try matching an existing library paper so we capture real internal citation edges!
      let target = findExistingPaper(papers, {
        doi,
        title: titleCandidate,
        year,
        authors: [w.ref.split(/[.,(]/)[0]?.trim() || ""],
      });

      // Import high-priority screened candidates cited by >= 2 library papers (keep graph focused, not noisy)
      const citingCount = new Set((w.contexts ?? []).map((c) => c.citing)).size;
      if (!target && scr && scr.priority === "high" && citingCount >= 2) {
        const authors = [scr.short?.split(/\s+\d{4}/)[0]?.trim() || w.ref.split(/[.,(]/)[0]?.trim() || "Unknown"];
        const discMap: Record<string, Discipline> = {
          Offloading: "CogPsy",
          Metacognition: "CogPsy",
          Reliance: "HCI",
          Interventions: "HCI",
        };
        const discipline = discMap[scr.studies?.[0] || ""] || "HCI";
        const id = uniqueId(slugifyCitekey(authors, year, titleCandidate), papers);
        target = {
          id,
          work_type: "paper",
          title: titleCandidate,
          authors,
          year,
          doi,
          discipline,
          version_status: doi ? "paywalled" : "abstract_only",
          read_depth: "abstract_only",
          reading_tier: "tier1",
          lenses: [
            {
              lens_id: discipline === "CogPsy" ? "cogpsy-metacognition" : "hci-offloading-reliance",
              priority: "high",
              rationale: scr.why,
            },
          ],
          tags: ["snowballed-candidate", ...(scr.studies ?? []).map((s) => s.toLowerCase())],
          notes: scr.why,
          local_in_degree: citingCount,
          sources: ["_related_work"],
          created_at: now,
          updated_at: now,
        };
        papers.set(id, target);
        relatedCandidatesImported++;
      }

      // Link citing library papers -> target
      if (target && w.contexts) {
        for (const ctx of w.contexts) {
          const citingId = stemToId.get(ctx.citing);
          if (citingId && citingId !== target.id) {
            edges.push({
              source_id: citingId,
              target_id: target.id,
              edge_type: "cites",
              origin: "pdf_extracted",
              context_sentence: ctx.sentence,
            });
          }
        }
      }
    }
  }

  // Recompute local in-degree on papers
  const inDeg = new Map<string, number>();
  for (const e of edges) {
    if (e.edge_type === "cites") {
      inDeg.set(e.target_id, (inDeg.get(e.target_id) || 0) + 1);
    }
  }
  for (const p of papers.values()) {
    p.local_in_degree = inDeg.get(p.id) || p.local_in_degree || 0;
  }

  savePapers([...papers.values()]);
  saveEdges(edges);

  // Seed initial cross-disciplinary idea lineages if none exist yet (tagged agent_draft!)
  if (!fs.existsSync(PATHS.lineagesJson)) {
    const findByPattern = (re: RegExp): string | undefined =>
      [...papers.values()].find((p) => re.test(`${p.id} ${p.title}`))?.id;

    const rawLineages: Lineage[] = [
      {
        id: "cognitive-offloading-to-metacognitive-scaffolding",
        name: "Cognitive Offloading → Metacognitive Decoupling → Productive Friction",
        provenance: "agent_draft",
        thesis_phase: "Cross-Cutting",
        narrative_summary:
          "Traces how offloading shifted from passive physical tools (Extended Mind, Risko & Gilbert) to conversational GenAI that decouples performance from metacognition (Tankelevitch, Koch, Fernandes) and motivates active metacognitive feedback & productive friction (Maier, Drosos, Kewenig).",
        steps: [
          { paper_id: findByPattern(/clark.*extended/i), role: "Philosophical origin", transformation_note: "Frames external artefacts as constitutive parts of cognition when reliably coupled." },
          { paper_id: findByPattern(/risko.*2016/i), role: "Cognitive psychology anchor", transformation_note: "Operationalizes offloading as a metacognitive choice driven by perceived vs. actual internal capacity." },
          { paper_id: findByPattern(/tankelevitch.*2024/i), role: "GenAI reframing", transformation_note: "Reframes GenAI usability as a metacognitive monitoring & control problem." },
          { paper_id: findByPattern(/fernandes.*2026/i), role: "Empirical decoupling", transformation_note: "Demonstrates performance gains paired with flat/degraded metacognitive calibration." },
          { paper_id: findByPattern(/maier.*2026/i), role: "Metacognitive feedback intervention", transformation_note: "Tests metacognitive feedback directly against cognitive offloading to LLMs." },
        ].filter((s): s is { paper_id: string; role: string; transformation_note: string } => Boolean(s.paper_id)),
      },
      {
        id: "cognitive-forcing-to-nlp-clarification",
        name: "Cognitive Forcing (HCI) ⇢ Missing Bridge ⇢ Clarification & Anti-Sycophancy (NLP)",
        provenance: "agent_draft",
        thesis_phase: "Phase 2",
        narrative_summary:
          "Connects HCI decision-support interventions (cognitive forcing, question-framed explanations, provocations) to NLP post-training/behavioral work on underspecification, proactive clarification, and selective pushback—highlighting the missing bridge between UI friction and model character.",
        steps: [
          { paper_id: findByPattern(/bu[cç]inca.*2021/i), role: "UI friction origin", transformation_note: "Cognitive forcing reduces overreliance in one-shot decisions, but users dislike the friction." },
          { paper_id: findByPattern(/danry.*2023/i), role: "Question-framed AI", transformation_note: "Shifts from static explanations to Socratic question framing." },
          { paper_id: findByPattern(/drosos.*2025/i), role: "GenAI provocations", transformation_note: "Brings reflective provocations into generative knowledge work." },
          { paper_id: findByPattern(/sharma.*sycophancy|sycophancy.*llms/i), role: "NLP root cause", transformation_note: "Shows RLHF preference optimization rewards agreeableness over truth.", bridge_type: "missing_bridge" },
          { paper_id: findByPattern(/knowing but not showing|su.*cardie/i), role: "NLP epistemic gap", transformation_note: "Models internally recognize ambiguity yet ask clarifying questions in <5% of cases.", bridge_type: "missing_bridge" },
          { paper_id: findByPattern(/selective pushback/i), role: "Model-level intervention", transformation_note: "Separates unsupported yielding from rational updating in disagreement." },
        ].filter((s): s is { paper_id: string; role: string; transformation_note: string; bridge_type?: Edge["edge_type"] } => Boolean(s.paper_id)),
      },
      {
        id: "relational-teaching-and-delegation",
        name: "Relational Teaching & Deskilling → Teacher AI Delegation Boundaries",
        provenance: "agent_draft",
        thesis_phase: "Phase 1",
        narrative_summary:
          "Grounds Phase 1 & Phase 3 in classic education/sociology accounts of teaching as caring, reflective, non-routine work (Schön, Noddings, Apple, Pugh), connecting them to emerging 2025–2026 empirical studies of teachers negotiating GenAI boundaries.",
        steps: [
          { paper_id: findByPattern(/sch[oö]n.*1983/i), role: "Reflective practice", transformation_note: "Defines professional judgment as reflection-in-action under messy uncertainty." },
          { paper_id: findByPattern(/noddings.*1984/i), role: "Normative relational core", transformation_note: "Establishes teaching as an irreducible caring relation." },
          { paper_id: findByPattern(/apple.*1986/i), role: "Historical deskilling", transformation_note: "Shows how prepackaged materials deskill and intensify teaching labour." },
          { paper_id: findByPattern(/pugh.*2024/i), role: "Connective labour", transformation_note: "Updates relational work theory for automated/AI systems." },
          { paper_id: findByPattern(/relief or displacement|dangol/i), role: "Contemporary teacher fieldwork", transformation_note: "Empirical CHI '26 study of practicing teachers balancing relief vs. professional displacement." },
        ].filter((s): s is { paper_id: string; role: string; transformation_note: string } => Boolean(s.paper_id)),
      },
      {
        id: "teacher-ai-complementarity-and-governance",
        name: "Teacher-AI Complementarity (AIEd) ⇢ Multi-Stakeholder Governance & Privacy (HCI)",
        provenance: "agent_draft",
        thesis_phase: "Phase 3",
        narrative_summary:
          "Connects AIEd classroom orchestration and human-AI complementarity (Holstein, Alfredo) to HCI/DIS governance questions around agent affiliation, workplace surveillance, and teacher-owned memory in schools (Chang, Roemmich, Dangol, Xu & Li).",
        steps: [
          { paper_id: findByPattern(/holstein.*2019.*complementarity/i), role: "Classroom complementarity origin", transformation_note: "Frames AI in classrooms around complementing teacher strengths rather than replacing teacher judgment." },
          { paper_id: findByPattern(/holstein.*2022/i), role: "K-12 complementarity agenda", transformation_note: "Articulates design principles for K-12 teacher-AI complementarity." },
          { paper_id: findByPattern(/alfredo.*2024/i), role: "Human-centred AIEd review", transformation_note: "Systematically reviews human-centred AI in education and persistent teacher agency gaps." },
          { paper_id: findByPattern(/roemmich.*2023|emotion ai at work/i), role: "Surveillance & emotional privacy", transformation_note: "Shows why workplace coaching/reflection AI risks coercive surveillance under institutional oversight.", bridge_type: "missing_bridge" },
          { paper_id: findByPattern(/chang.*2024|dynamic agent affiliation/i), role: "Multi-stakeholder affiliation", transformation_note: "Raises the governance question: does the school agent work for the teacher, pupil, or leadership?" },
          { paper_id: findByPattern(/xu.*fragmentation|human-as-the-unit/i), role: "Teacher-owned memory boundary", transformation_note: "Anchors write-gated, teacher-controlled memory boundaries for longitudinal classroom deployment." },
        ].filter((s): s is { paper_id: string; role: string; transformation_note: string; bridge_type?: Edge["edge_type"] } => Boolean(s.paper_id)),
      },
    ];
    const lineages = rawLineages.filter((l) => l.steps.length >= 2);

    // Also persist explicit non-citation missing_bridge edges from lineages into citations.jsonl!
    for (const lin of lineages) {
      for (let i = 1; i < lin.steps.length; i++) {
        const prev = lin.steps[i - 1];
        const curr = lin.steps[i];
        if (curr.bridge_type) {
          edges.push({
            source_id: curr.paper_id,
            target_id: prev.paper_id,
            edge_type: curr.bridge_type,
            origin: "agent_draft",
            note: `${lin.name}: ${curr.transformation_note}`,
          });
        }
      }
    }
    saveEdges(edges);
    saveLineages(lineages);
  }

  rebuildSqliteIndex();
  return {
    papersTotal: papers.size,
    markdownImported,
    thesesImported,
    coreMapImported,
    disImported,
    combinedMapImported,
    combinedMapMatched,
    relatedCandidatesImported,
    booksImported,
    edgesTotal: loadEdges().length,
  };
}
