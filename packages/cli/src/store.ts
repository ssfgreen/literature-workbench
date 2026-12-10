import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parse as parseYaml } from "yaml";
import { PATHS, ensureDir } from "./config.ts";
import { reclassifyDisciplines } from "./discipline.ts";
import type { Edge, Idea, LensConfig, Lineage, Paper, PaperCard } from "@lit-workbench/core/schema";

export function readJsonl<T>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) return [];
  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  const items: T[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    items.push(JSON.parse(trimmed) as T);
  }
  return items;
}

export function writeJsonl<T>(filePath: string, items: T[]): void {
  ensureDir(path.dirname(filePath));
  const content = items.map((item) => JSON.stringify(item)).join("\n") + (items.length ? "\n" : "");
  fs.writeFileSync(filePath, content, "utf8");
}

export function appendJsonl<T>(filePath: string, item: T): void {
  ensureDir(path.dirname(filePath));
  fs.appendFileSync(filePath, JSON.stringify(item) + "\n", "utf8");
}

export function loadPapers(): Paper[] {
  // Read through the same venue rule as savePapers, so exports and reports show the corrected
  // discipline even before the corpus is next written.
  const papers = readJsonl<Paper>(PATHS.papersJsonl);
  reclassifyDisciplines(papers);
  return papers;
}

export function savePapers(papers: Paper[]): void {
  // A work's discipline follows its venue where the venue says (see discipline.ts), so a label set
  // at intake from the search lens or source list is corrected on every write, by every command.
  reclassifyDisciplines(papers);
  const sorted = [...papers].sort((a, b) => a.id.localeCompare(b.id));
  writeJsonl(PATHS.papersJsonl, sorted);
}

export function loadEdges(): Edge[] {
  return readJsonl<Edge>(PATHS.citationsJsonl);
}

export function saveEdges(edges: Edge[]): void {
  const seen = new Map<string, Edge>();
  for (const e of edges) {
    const key = `${e.source_id}::${e.target_id}::${e.edge_type}`;
    const existing = seen.get(key);
    if (!existing) {
      seen.set(key, e);
    } else if (!existing.context_sentence && e.context_sentence) {
      seen.set(key, { ...existing, context_sentence: e.context_sentence });
    }
  }
  const sorted = [...seen.values()].sort((a, b) =>
    `${a.source_id}:${a.target_id}:${a.edge_type}`.localeCompare(`${b.source_id}:${b.target_id}:${b.edge_type}`)
  );
  writeJsonl(PATHS.citationsJsonl, sorted);
}

export function loadIdeas(): Idea[] {
  return readJsonl<Idea>(PATHS.ideasJsonl);
}

export function saveIdeas(ideas: Idea[]): void {
  writeJsonl(PATHS.ideasJsonl, ideas);
}

export function loadLineages(): Lineage[] {
  if (!fs.existsSync(PATHS.lineagesJson)) return [];
  return JSON.parse(fs.readFileSync(PATHS.lineagesJson, "utf8")) as Lineage[];
}

export function saveLineages(lineages: Lineage[]): void {
  ensureDir(path.dirname(PATHS.lineagesJson));
  fs.writeFileSync(PATHS.lineagesJson, JSON.stringify(lineages, null, 2) + "\n", "utf8");
}

export function loadCard(paperId: string): PaperCard | null {
  const p = path.join(PATHS.cardsDir, `${paperId}.json`);
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, "utf8")) as PaperCard;
}

export function loadAllCards(): Map<string, PaperCard> {
  const map = new Map<string, PaperCard>();
  if (!fs.existsSync(PATHS.cardsDir)) return map;
  for (const f of fs.readdirSync(PATHS.cardsDir)) {
    if (!f.endsWith(".json")) continue;
    const card = JSON.parse(fs.readFileSync(path.join(PATHS.cardsDir, f), "utf8")) as PaperCard;
    map.set(card.paper_id, card);
  }
  return map;
}

export function saveCard(card: PaperCard): void {
  ensureDir(PATHS.cardsDir);
  const p = path.join(PATHS.cardsDir, `${card.paper_id}.json`);
  fs.writeFileSync(p, JSON.stringify(card, null, 2) + "\n", "utf8");
}

export function loadLenses(): LensConfig[] {
  if (!fs.existsSync(PATHS.lensesDir)) return [];
  const files = fs.readdirSync(PATHS.lensesDir).filter((f) => f.endsWith(".yaml") || f.endsWith(".yml")).sort();
  return files.map((f) => parseYaml(fs.readFileSync(path.join(PATHS.lensesDir, f), "utf8")) as LensConfig);
}

export function loadSearchRuns(): import("@lit-workbench/core/schema").SearchRun[] {
  return readJsonl<import("@lit-workbench/core/schema").SearchRun>(PATHS.searchRunsJsonl);
}

export function saveSearchRuns(runs: import("@lit-workbench/core/schema").SearchRun[]): void {
  writeJsonl(PATHS.searchRunsJsonl, runs);
}

export function appendSearchRun(run: import("@lit-workbench/core/schema").SearchRun): void {
  appendJsonl(PATHS.searchRunsJsonl, run);
}

export function writeSearchRuns(runs: import("@lit-workbench/core/schema").SearchRun[]): void {
  writeJsonl(PATHS.searchRunsJsonl, runs);
}

export function loadSearchRunHits(): Record<string, import("@lit-workbench/core/schema").SearchRunHit[]> {
  if (!fs.existsSync(PATHS.searchRunHitsJson)) return {};
  try {
    return JSON.parse(fs.readFileSync(PATHS.searchRunHitsJson, "utf8")) as Record<
      string,
      import("@lit-workbench/core/schema").SearchRunHit[]
    >;
  } catch {
    return {};
  }
}

export function saveSearchRunHits(map: Record<string, import("@lit-workbench/core/schema").SearchRunHit[]>): void {
  ensureDir(path.dirname(PATHS.searchRunHitsJson));
  fs.writeFileSync(PATHS.searchRunHitsJson, JSON.stringify(map, null, 2) + "\n", "utf8");
}

export function loadScreeningLog(): import("@lit-workbench/core/schema").ScreeningDecision[] {
  return readJsonl<import("@lit-workbench/core/schema").ScreeningDecision>(PATHS.screeningLogJsonl);
}

export function saveScreeningLog(rows: import("@lit-workbench/core/schema").ScreeningDecision[]): void {
  writeJsonl(PATHS.screeningLogJsonl, rows);
}

export function appendScreeningDecision(row: import("@lit-workbench/core/schema").ScreeningDecision): void {
  appendJsonl(PATHS.screeningLogJsonl, row);
}

export function rebuildSqliteIndex(): { papers: number; edges: number; cards: number } {
  ensureDir(PATHS.dataDir);
  const tmpDb = `${PATHS.sqliteDb}.tmp.${process.pid}`;
  if (fs.existsSync(tmpDb)) fs.unlinkSync(tmpDb);
  const db = new DatabaseSync(tmpDb);
  db.exec(`
    CREATE TABLE papers (
      id TEXT PRIMARY KEY,
      work_type TEXT,
      title TEXT,
      authors TEXT,
      year INTEGER,
      venue TEXT,
      doi TEXT,
      arxiv_id TEXT,
      discipline TEXT,
      version_status TEXT,
      read_depth TEXT,
      reading_tier TEXT,
      citation_count INTEGER,
      local_in_degree INTEGER,
      tags TEXT,
      lenses TEXT,
      markdown_path TEXT,
      abstract TEXT,
      notes TEXT
    );
    CREATE TABLE edges (
      source_id TEXT,
      target_id TEXT,
      edge_type TEXT,
      origin TEXT,
      context_sentence TEXT,
      note TEXT
    );
    CREATE INDEX idx_edges_source ON edges(source_id);
    CREATE INDEX idx_edges_target ON edges(target_id);
    CREATE VIRTUAL TABLE papers_fts USING fts5(
      id UNINDEXED,
      title,
      authors,
      abstract,
      tags,
      notes,
      critique_text
    );
  `);

  const papers = loadPapers();
  const edges = loadEdges();
  const cards = loadAllCards();

  // Recompute local in-degree
  const inDegree = new Map<string, number>();
  for (const e of edges) {
    if (e.edge_type === "cites" || e.edge_type === "extends" || e.edge_type === "critiques" || e.edge_type === "reframes") {
      inDegree.set(e.target_id, (inDegree.get(e.target_id) || 0) + 1);
    }
  }

  const insertPaper = db.prepare(`
    INSERT INTO papers (id, work_type, title, authors, year, venue, doi, arxiv_id, discipline, version_status, read_depth, reading_tier, citation_count, local_in_degree, tags, lenses, markdown_path, abstract, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertFts = db.prepare(`
    INSERT INTO papers_fts (id, title, authors, abstract, tags, notes, critique_text)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  db.exec("BEGIN");
  for (const p of papers) {
    const deg = inDegree.get(p.id) || p.local_in_degree || 0;
    const card = cards.get(p.id);
    const critiqueText = card
      ? [
          card.research_question,
          card.method_and_rigor,
          card.relevance_to_thesis,
          card.critique.methodological_and_measurement_limits,
          card.critique.author_stated_vs_unstated_blind_spots,
          card.critique.transferability_to_teaching_relational_work,
          card.critique.counter_evidence_or_thesis_tension,
        ].join(" ")
      : "";
    insertPaper.run(
      p.id,
      p.work_type,
      p.title,
      p.authors.join("; "),
      p.year,
      p.venue ?? null,
      p.doi ?? null,
      p.arxiv_id ?? null,
      p.discipline,
      p.version_status,
      p.read_depth,
      p.reading_tier,
      p.citation_count ?? null,
      deg,
      p.tags.join(", "),
      p.lenses.map((l) => l.lens_id).join(", "),
      p.markdown_path ?? null,
      p.abstract ?? null,
      p.notes ?? null
    );
    insertFts.run(
      p.id,
      p.title,
      p.authors.join(" "),
      p.abstract ?? "",
      p.tags.join(" "),
      p.notes ?? "",
      critiqueText
    );
  }

  const insertEdge = db.prepare(`
    INSERT INTO edges (source_id, target_id, edge_type, origin, context_sentence, note)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  for (const e of edges) {
    insertEdge.run(e.source_id, e.target_id, e.edge_type, e.origin, e.context_sentence ?? null, e.note ?? null);
  }

  db.exec("COMMIT");
  db.close();
  fs.renameSync(tmpDb, PATHS.sqliteDb);
  return { papers: papers.length, edges: edges.length, cards: cards.size };
}

export function searchLocalFts(query: string, limit = 20): Array<{
  id: string;
  title: string;
  year: number | null;
  discipline: string;
  read_depth: string;
  reading_tier: string;
  local_in_degree: number;
  snippet: string;
}> {
  if (!fs.existsSync(PATHS.sqliteDb)) {
    rebuildSqliteIndex();
  }
  const db = new DatabaseSync(PATHS.sqliteDb, { readOnly: true });
  const safeQuery = query
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((tok) => `"${tok.replace(/"/g, "")}"`)
    .join(" ");
  const rows = db
    .prepare(
      `
      SELECT p.id, p.title, p.year, p.discipline, p.read_depth, p.reading_tier, p.local_in_degree,
             snippet(papers_fts, -1, '[', ']', '...', 18) AS snippet
      FROM papers_fts
      JOIN papers p ON p.id = papers_fts.id
      WHERE papers_fts MATCH ?
      ORDER BY bm25(papers_fts)
      LIMIT ?
      `
    )
    .all(safeQuery, limit) as Array<{
    id: string;
    title: string;
    year: number | null;
    discipline: string;
    read_depth: string;
    reading_tier: string;
    local_in_degree: number;
    snippet: string;
  }>;
  db.close();
  return rows;
}
