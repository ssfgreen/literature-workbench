// Idea cards (`lit cards put|push|status|rm`): one card per quotable idea of a paper, shown on a
// project's Desk in the viewer (docs/specs/idea-cards.md).
//
// Reading aids under rule 1 of CONTRIBUTING.md, like focus reading highlights: every quote is a verbatim
// span of the paper's reader text or of its catalogue abstract (anchored by @lit-workbench/core/ideaCards),
// labelled agent_draft. The one judgement in a card is its weight, and the viewer shows that only as a
// suggestion. Nothing here writes read_depth, paper_reading_state, sealed_artifacts, Zotero tables or
// idea_card_state (the owner's own rings and arrangement).
//
// File first: `put` writes library/idea-cards/<project_id>.json, and the tables idea_card_sets and
// idea_cards are a projection of those files. (Not library/cards/: that folder holds one paper card per
// paper id, and `lit db push` and `lit db pull` treat every JSON file in it as one.)
import fs from "node:fs";
import path from "node:path";
import { normaliseForQuote } from "@lit-workbench/core/focusReading";
import {
  IDEA_CARD_SCHEMA_VERSION,
  IDEA_WEIGHTS,
  anchorIdeaCards,
  mergeSeqHigh,
  parseIdeaCardsFile,
  parseIdeaCardsInput,
  reanchorIdeaCards,
  type IdeaCard,
  type IdeaCardsFile,
  type IdeaDrop,
  type IdeaPaperText,
  type IdeaSource,
  type IdeaWeight,
} from "@lit-workbench/core/ideaCards";
import { normalizeDoi } from "@lit-workbench/core/normalize";
import type { Paper } from "@lit-workbench/core/schema";
import { PATHS, ensureDir } from "./config.ts";
import { openDb, type DbClient, type Statement } from "./db.ts";
import { fulltextStatement, isText, loadPaperText, maybeDb, type PaperText } from "./focus.ts";
import { isInsideRepo, tableExists } from "./sealed.ts";
import { loadPapers } from "./store.ts";

/** The tables `lit cards` writes. idea_card_state is the owner's and is deliberately not among them. */
export const CARD_TABLES = ["idea_card_sets", "idea_cards"] as const;
/** Flags of `lit cards` that never take a value (so they cannot swallow a project id). */
export const CARDS_BOOLEAN_FLAGS = ["replace", "dry-run", "no-db"] as const;

// A project seed id (PROJECT_SEED_ID_PATTERN in dbSync.ts); it is also a file name here.
const PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

// ---------------------------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------------------------

const relPath = (abs: string): string => path.relative(PATHS.repoRoot, abs).split(path.sep).join("/");

export function cardsFilePath(projectId: string): string {
  if (!PROJECT_ID.test(projectId)) throw new Error(`"${projectId}" is not a usable project id (lower case letters, digits and hyphens, at most 40).`);
  return path.join(PATHS.ideaCardsDir, `${projectId}.json`);
}

/** The project's stored cards, checked for shape; null when there is no file. */
export function readCardsFile(projectId: string): IdeaCardsFile | null {
  const file = cardsFilePath(projectId);
  if (!fs.existsSync(file)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new Error(`${relPath(file)} is not valid JSON.`);
  }
  const parsed = parseIdeaCardsFile(raw);
  if (!parsed.ok) throw new Error(`${relPath(file)}: ${parsed.error}`);
  if (parsed.file.project_id !== projectId) throw new Error(`${relPath(file)} is for project ${parsed.file.project_id}, not ${projectId}.`);
  return parsed.file;
}

/**
 * The card ids the owner's desk state names for a project, as sequence numbers. Read only: after
 * `lit cards rm` the file is gone but the owner's rings remain, and new cards must not land on them.
 */
async function stateSeqs(projectId: string): Promise<Array<{ paper_id: string; seq: number }>> {
  const db = maybeDb();
  if (!db) return [];
  try {
    const rows = await db.execute("SELECT card_id FROM idea_card_state WHERE project_id = ?", [projectId]);
    const out: Array<{ paper_id: string; seq: number }> = [];
    for (const r of rows.rows) {
      const m = /^(.+)\.(\d+)$/.exec(String(r[0]));
      if (m) out.push({ paper_id: m[1], seq: Number(m[2]) });
    }
    return out;
  } catch {
    return []; // no such table yet: nothing of the owner's to protect
  }
}

function writeCardsFile(record: IdeaCardsFile): string {
  const file = cardsFilePath(record.project_id);
  ensureDir(PATHS.ideaCardsDir);
  fs.writeFileSync(file, JSON.stringify(record, null, 2) + "\n", "utf8");
  return file;
}

/** Every project id with a cards file. */
export function cardsFileIds(): string[] {
  if (!fs.existsSync(PATHS.ideaCardsDir)) return [];
  return fs
    .readdirSync(PATHS.ideaCardsDir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.slice(0, -".json".length))
    .sort();
}

// ---------------------------------------------------------------------------------------------
// Papers
// ---------------------------------------------------------------------------------------------

interface CardSources {
  texts: Map<string, IdeaPaperText>;
  abstracts: Map<string, string>;
  /** The loaded reader texts, for the paper_fulltext rows. */
  loaded: Map<string, PaperText>;
  /** Papers a card names that have no reader text or no abstract, and why. */
  missing: Array<{ paper_id: string; source: IdeaSource; reason: string }>;
}

/** The reader text of every paper with a text card and the catalogue abstract of every paper with an abstract card. */
function loadSources(cards: Array<{ paper_id: string; source?: IdeaSource }>, papers: Map<string, Paper>): CardSources {
  const out: CardSources = { texts: new Map(), abstracts: new Map(), loaded: new Map(), missing: [] };
  const seen = new Set<string>();
  for (const c of cards) {
    const source: IdeaSource = c.source ?? "text";
    const key = `${source}\n${c.paper_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const paper = papers.get(c.paper_id);
    if (source === "text") {
      const t = loadPaperText(paper, c.paper_id);
      if (isText(t)) {
        out.texts.set(c.paper_id, { text: t.reader.text, sha256: t.sha256 });
        out.loaded.set(c.paper_id, t);
      } else out.missing.push({ paper_id: c.paper_id, source, reason: t.error });
    } else if (paper?.abstract?.trim()) {
      out.abstracts.set(c.paper_id, paper.abstract);
    } else {
      out.missing.push({ paper_id: c.paper_id, source, reason: paper ? `${c.paper_id} has no abstract in the catalogue.` : `No paper ${c.paper_id} in the catalogue.` });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------------------------

async function requireTables(db: DbClient): Promise<void> {
  for (const t of [...CARD_TABLES, "paper_fulltext"]) {
    if (!(await tableExists(db, t))) throw new Error(`The database has no ${t} table yet. Run \`lit db migrate\` first.`);
  }
}

/** Replace the project's set and card rows. One batch, so the viewer never sees half a set. */
function setStatements(record: IdeaCardsFile, cards: IdeaCard[], now: string): Statement[] {
  const out: Statement[] = [{ sql: "DELETE FROM idea_cards WHERE project_id = ?", args: [record.project_id] }];
  out.push({
    sql: `INSERT INTO idea_card_sets (project_id, provenance, schema_version, model, vocabulary, proposed, kept, created_at, pushed_at)
          VALUES (?, 'agent_draft', ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (project_id) DO UPDATE SET schema_version = excluded.schema_version, model = excluded.model,
            vocabulary = excluded.vocabulary, proposed = excluded.proposed, kept = excluded.kept,
            created_at = excluded.created_at, pushed_at = excluded.pushed_at`,
    args: [record.project_id, record.schema_version, record.model, JSON.stringify(record.vocabulary), record.proposed, cards.length, record.created_at, now],
  });
  for (const c of cards) {
    out.push({
      sql: `INSERT INTO idea_cards (project_id, card_id, paper_id, entry_id, seq, source, start, "end", page, quote, idea, keywords, weight, text_sha256)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [record.project_id, c.id, c.paper_id, c.entry_id, c.seq, c.source, c.start, c.end, c.page, c.quote, c.idea, JSON.stringify(c.keywords), c.weight, c.text_sha256],
    });
  }
  return out;
}

/** The set as one string, to see whether a file differs from the stored rows. */
function setKey(record: Pick<IdeaCardsFile, "schema_version" | "model" | "vocabulary" | "proposed" | "created_at">, cards: IdeaCard[]): string {
  return JSON.stringify([
    record.schema_version,
    record.model ?? null,
    record.vocabulary.map((t) => [t.id, t.label]),
    record.proposed,
    record.created_at,
    [...cards]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((c) => [c.id, c.paper_id, c.entry_id, c.seq, c.source, c.start, c.end, c.page, c.quote, c.idea, c.keywords, c.weight, c.text_sha256]),
  ]);
}

async function storedSetKey(db: DbClient, projectId: string): Promise<string | null> {
  const set = await db.execute("SELECT schema_version, model, vocabulary, proposed, created_at FROM idea_card_sets WHERE project_id = ?", [projectId]);
  if (!set.rows.length) return null;
  const [schema_version, model, vocabulary, proposed, created_at] = set.rows[0];
  const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  const s = (v: unknown) => (v === null || v === undefined ? null : String(v));
  const json = <T>(v: unknown, fallback: T): T => {
    try {
      return JSON.parse(String(v)) as T;
    } catch {
      return fallback;
    }
  };
  const rows = await db.execute(
    'SELECT card_id, paper_id, entry_id, seq, source, start, "end", page, quote, idea, keywords, weight, text_sha256 FROM idea_cards WHERE project_id = ?',
    [projectId]
  );
  const cards = rows.rows.map(
    ([id, paper_id, entry_id, seq, source, start, end, page, quote, idea, keywords, weight, text_sha256]) =>
      ({
        id: String(id),
        paper_id: String(paper_id),
        entry_id: s(entry_id),
        seq: Number(seq),
        source: String(source),
        start: n(start),
        end: n(end),
        page: n(page),
        quote: String(quote),
        idea: String(idea),
        keywords: json<string[]>(keywords, []),
        weight: String(weight),
        text_sha256: s(text_sha256),
      }) as IdeaCard
  );
  return setKey(
    { schema_version: Number(schema_version), model: s(model), vocabulary: json(vocabulary, []), proposed: Number(proposed), created_at: String(created_at) },
    cards
  );
}

/** The paper_fulltext statements for the papers of these text cards whose stored text is missing or old. */
async function fulltextStatements(db: DbClient, cards: IdeaCard[], loaded: Map<string, PaperText>, now: string): Promise<Statement[]> {
  const out: Statement[] = [];
  for (const id of new Set(cards.filter((c) => c.source === "text").map((c) => c.paper_id))) {
    const t = loaded.get(id);
    const stmt = t ? await fulltextStatement(db, t, now) : null;
    if (stmt) out.push(stmt);
  }
  return out;
}

function count<K extends string>(keys: readonly K[], values: string[]): Record<K, number> {
  const out = Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
  for (const v of values) if (v in out) out[v as K]++;
  return out;
}

// ---------------------------------------------------------------------------------------------
// put
// ---------------------------------------------------------------------------------------------

export interface CardsPutReport {
  project_id: string;
  proposed: number;
  kept: number;
  papers: number;
  by_weight: Record<IdeaWeight, number>;
  by_source: Record<IdeaSource, number>;
  dropped: IdeaDrop[];
  /** Papers named by a card that have no reader text or no abstract (their cards are dropped as no_text). */
  without_text: Array<{ paper_id: string; source: IdeaSource; reason: string }>;
  file: string | null;
  db: "written" | "not configured" | "skipped (--no-db)" | "dry run" | "not written";
  replaced: boolean;
  error?: string;
}

export interface CardsPutOptions {
  model?: string;
  replace?: boolean;
  dryRun?: boolean;
  noDb?: boolean;
  now?: string;
}

/** `lit cards put`: anchor a model's cards, then store the file and (unless --no-db) the database rows. Returns the report and whether it stored anything. */
export async function cardsPut(projectId: string, file: string, opts: CardsPutOptions = {}): Promise<{ report: CardsPutReport; ok: boolean }> {
  const target = cardsFilePath(projectId);
  const abs = file === "-" ? "-" : path.resolve(file);
  if (abs !== "-" && isInsideRepo(abs)) {
    throw new Error(`${file} is inside the corpus repository. Keep the model's raw JSON outside it (or pipe it in with "-").`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(abs === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(abs, "utf8"));
  } catch {
    throw new Error(`${file} is not valid JSON.`);
  }
  const parsed = parseIdeaCardsInput(raw);
  if (!parsed.ok) throw new Error(`${file}: ${parsed.error}`);
  const input = parsed.input;
  if (input.project_id !== undefined && input.project_id !== projectId) throw new Error(`${file} is for project ${input.project_id}, not ${projectId}.`);

  const exists = fs.existsSync(target);
  // The cards the project has now: a card on the same passage keeps its id, so the owner's rings and
  // positions (stored against card ids in idea_card_state) stay with the idea they were given to.
  // An unreadable file stops the command: replacing it blind would renumber the cards, and a new card
  // could then take the id, and with it the owner's ring, of a different idea.
  const before = exists ? readCardsFile(projectId) : null;
  const prior: IdeaCard[] = before?.cards ?? [];
  const seqHigh = mergeSeqHigh(before?.seq_high, prior, opts.noDb ? [] : await stateSeqs(projectId));
  const papers = new Map(loadPapers().map((p) => [p.id, p]));
  const sources = loadSources(input.cards, papers);
  const result = anchorIdeaCards(input, sources.texts, sources.abstracts, prior, seqHigh);
  const proposed = input.cards.length;
  const kept = result.cards.length;
  const report: CardsPutReport = {
    project_id: projectId,
    proposed,
    kept,
    papers: new Set(result.cards.map((c) => c.paper_id)).size,
    by_weight: count(IDEA_WEIGHTS, result.cards.map((c) => c.weight)),
    by_source: count(["text", "abstract"] as const, result.cards.map((c) => c.source)),
    dropped: result.dropped,
    without_text: sources.missing,
    file: relPath(target),
    db: "not written",
    replaced: false,
  };
  if (kept === 0) {
    report.file = null;
    report.error = "No card could be anchored; nothing stored.";
    return { report, ok: false };
  }
  if (exists && !opts.replace) {
    report.file = null;
    report.error = `${relPath(target)} exists already; pass --replace to replace it.`;
    return { report, ok: false };
  }
  report.replaced = exists;

  const now = opts.now ?? new Date().toISOString();
  const record: IdeaCardsFile = {
    schema_version: IDEA_CARD_SCHEMA_VERSION,
    project_id: projectId,
    provenance: "agent_draft",
    model: opts.model ?? input.model ?? null,
    created_at: now,
    proposed,
    vocabulary: input.vocabulary,
    cards: result.cards,
    seq_high: mergeSeqHigh(seqHigh, result.cards),
  };
  if (opts.dryRun) {
    report.db = "dry run";
    return { report, ok: true };
  }
  const db = opts.noDb ? null : maybeDb();
  // Check the tables before writing anything, so a missing migration does not leave a file the database lacks.
  if (db) await requireTables(db);
  writeCardsFile(record);
  if (opts.noDb) report.db = "skipped (--no-db)";
  else if (!db) report.db = "not configured";
  else {
    // The reader texts go first, one paper per request (a body can be large); they are safe to repeat.
    for (const stmt of await fulltextStatements(db, record.cards, sources.loaded, now)) await db.transaction([stmt]);
    await db.transaction(setStatements(record, record.cards, now));
    report.db = "written";
  }
  return { report, ok: true };
}

// ---------------------------------------------------------------------------------------------
// push
// ---------------------------------------------------------------------------------------------

export interface CardsPushProject {
  project_id: string;
  cards: number;
  set: "written" | "unchanged";
  text_written: number;
  /** Cards moved to a changed reader text or abstract (the file is rewritten). */
  reanchored: number;
  /** Cards whose quote is no longer in the paper: removed from the file and the database. */
  dropped: IdeaDrop[];
  /** Cards whose paper has no reader text (or abstract) here: kept in the file, not sent to the database. */
  unverified: string[];
}
export interface CardsPushReport {
  projects: CardsPushProject[];
  skipped: Array<{ project_id: string; reason: string }>;
  dry_run?: boolean;
}

/** `lit cards push`: bring the database in step with the card files and the papers' text, one project per batch. */
export async function cardsPush(projectIds: string[], opts: { dryRun?: boolean; now?: string } = {}): Promise<CardsPushReport> {
  const db = openDb();
  await requireTables(db);
  const papers = new Map(loadPapers().map((p) => [p.id, p]));
  const report: CardsPushReport = { projects: [], skipped: [] };
  if (opts.dryRun) report.dry_run = true;
  for (const id of projectIds) {
    const now = opts.now ?? new Date().toISOString();
    let record: IdeaCardsFile | null;
    try {
      record = readCardsFile(id);
    } catch (err) {
      report.skipped.push({ project_id: id, reason: err instanceof Error ? err.message : String(err) });
      continue;
    }
    if (!record) {
      report.skipped.push({ project_id: id, reason: "no cards file" });
      continue;
    }
    // Every card is checked against the paper as it is now (a reconverted paper, a corrected abstract, a
    // hand-edited file), so nothing unverified reaches the database.
    const sources = loadSources(record.cards, papers);
    const r = reanchorIdeaCards(record.cards, sources.texts, sources.abstracts);
    if (r.changed || r.dropped.length) {
      record = { ...record, cards: r.cards, seq_high: mergeSeqHigh(record.seq_high, record.cards) };
      if (!opts.dryRun) writeCardsFile(record);
    }
    const unverified = new Set(r.unverified);
    const verified = record.cards.filter((c) => !unverified.has(c.id));
    const texts = await fulltextStatements(db, verified, sources.loaded, now);
    const differs = (await storedSetKey(db, id)) !== setKey(record, verified);
    if (!opts.dryRun) {
      for (const stmt of texts) await db.transaction([stmt]);
      if (differs) await db.transaction(setStatements(record, verified, now));
    }
    report.projects.push({
      project_id: id,
      cards: verified.length,
      set: differs ? "written" : "unchanged",
      text_written: texts.length,
      reanchored: r.changed,
      dropped: r.dropped,
      unverified: r.unverified,
    });
  }
  return report;
}

// ---------------------------------------------------------------------------------------------
// status and rm
// ---------------------------------------------------------------------------------------------

export interface CardsStatusRow {
  project_id: string;
  has_file: boolean;
  cards: number | null;
  papers_with_cards: number | null;
  by_weight: Record<IdeaWeight, number> | null;
  /** Entries of the project seed (projects/*.json), and those no card is linked to; null without a seed. */
  entries: number | null;
  entries_without: string[] | null;
  /** Ids of cards whose anchor no longer matches the paper (`lit cards push` re-anchors them). */
  stale: string[] | null;
  model: string | null;
  in_db: boolean | null;
  error?: string;
}

interface SeedEntry {
  id: string;
  doi?: string;
  match?: { catalogue_id?: string };
}

/** The entries of the project seed with this id (projects/*.json in the corpus repository), or null. */
function seedEntries(projectId: string): SeedEntry[] | null {
  const dir = path.join(PATHS.repoRoot, "projects");
  if (!fs.existsSync(dir)) return null;
  for (const f of fs.readdirSync(dir).sort()) {
    if (!f.endsWith(".json") || f === "index.json") continue;
    try {
      const seed = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as { id?: unknown; entries?: unknown };
      if (seed?.id !== projectId) continue;
      return Array.isArray(seed.entries) ? (seed.entries as SeedEntry[]).filter((e) => e && typeof e.id === "string") : [];
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * The entries no card is linked to: by the card's entry_id, by the entry's own id or hand link
 * (match.catalogue_id) being the card's paper, or by DOI. The viewer also links by title, so it may
 * place a few more cards than this count says.
 */
function entriesWithout(entries: SeedEntry[], cards: IdeaCard[], papers: Map<string, Paper>): string[] {
  const entryIds = new Set(cards.map((c) => c.entry_id).filter((e): e is string => Boolean(e)));
  const paperIds = new Set(cards.map((c) => c.paper_id));
  const dois = new Set<string>();
  for (const id of paperIds) {
    const doi = normalizeDoi(papers.get(id)?.doi);
    if (doi) dois.add(doi);
  }
  return entries
    .filter((e) => {
      if (entryIds.has(e.id) || paperIds.has(e.id)) return false;
      if (e.match?.catalogue_id && paperIds.has(e.match.catalogue_id)) return false;
      const doi = typeof e.doi === "string" ? normalizeDoi(e.doi) : undefined;
      return !(doi && dois.has(doi));
    })
    .map((e) => e.id);
}

export async function cardsStatus(projectIds: string[]): Promise<CardsStatusRow[]> {
  const papers = new Map(loadPapers().map((p) => [p.id, p]));
  const db = maybeDb();
  let inDb: Set<string> | null = null;
  if (db && (await tableExists(db, "idea_card_sets"))) {
    inDb = new Set((await db.execute("SELECT project_id FROM idea_card_sets")).rows.map((r) => String(r[0])));
  }
  return projectIds.map((id) => {
    const row: CardsStatusRow = {
      project_id: id,
      has_file: false,
      cards: null,
      papers_with_cards: null,
      by_weight: null,
      entries: null,
      entries_without: null,
      stale: null,
      model: null,
      in_db: inDb ? inDb.has(id) : null,
    };
    let record: IdeaCardsFile | null = null;
    try {
      record = readCardsFile(id);
    } catch (err) {
      // A file that is there and cannot be used: say so, and still count the entries.
      row.has_file = PROJECT_ID.test(id);
      row.error = err instanceof Error ? err.message : String(err);
    }
    const cards = record?.cards ?? [];
    const entries = seedEntries(id);
    if (entries) {
      row.entries = entries.length;
      row.entries_without = entriesWithout(entries, cards, papers);
    }
    if (!record) return row;
    const sources = loadSources(cards, papers);
    row.has_file = true;
    row.cards = cards.length;
    row.papers_with_cards = new Set(cards.map((c) => c.paper_id)).size;
    row.by_weight = count(IDEA_WEIGHTS, cards.map((c) => c.weight));
    row.model = record.model;
    row.stale = cards
      .filter((c) => {
        if (c.source === "text") return sources.texts.get(c.paper_id)?.sha256 !== c.text_sha256;
        const abstract = sources.abstracts.get(c.paper_id);
        return !abstract || !normaliseForQuote(abstract).includes(normaliseForQuote(c.quote));
      })
      .map((c) => c.id);
    return row;
  });
}

/** `lit cards rm`: delete the file and the project's set and card rows. The owner's idea_card_state stays. */
export async function cardsRm(projectId: string): Promise<{ project_id: string; file_removed: boolean; db_rows_removed: number | null }> {
  const file = cardsFilePath(projectId);
  const existed = fs.existsSync(file);
  const db = maybeDb();
  let rows: number | null = null;
  if (db && (await tableExists(db, "idea_card_sets"))) {
    const res = await db.transaction([
      { sql: "DELETE FROM idea_cards WHERE project_id = ?", args: [projectId] },
      { sql: "DELETE FROM idea_card_sets WHERE project_id = ?", args: [projectId] },
    ]);
    rows = res.reduce((n, r) => n + r.affected, 0);
  }
  if (existed) fs.unlinkSync(file);
  return { project_id: projectId, file_removed: existed, db_rows_removed: rows };
}

// ---------------------------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------------------------

const USAGE = `Usage: lit cards <command>
  put <project_id> <file.json | -> [--model m] [--replace] [--dry-run] [--no-db]
  push [<project_id>] [--dry-run]
  status [<project_id>]
  rm <project_id>`;

export async function runCardsCommand(positional: string[], flags: Record<string, string | boolean>): Promise<void> {
  const [sub, ...args] = positional;

  if (sub === "put") {
    const [projectId, file] = args;
    if (!projectId || !file || args.length > 2) throw new Error(USAGE);
    const { report, ok } = await cardsPut(projectId, file, {
      model: typeof flags.model === "string" ? flags.model : undefined,
      replace: Boolean(flags.replace),
      dryRun: Boolean(flags["dry-run"]),
      noDb: Boolean(flags["no-db"]),
    });
    console.log(JSON.stringify(report, null, 2));
    if (!ok) process.exitCode = 1;
    return;
  }

  if (sub === "push") {
    if (args.length > 1) throw new Error(USAGE);
    const ids = args.length ? args : cardsFileIds();
    console.log(JSON.stringify(await cardsPush(ids, { dryRun: Boolean(flags["dry-run"]) }), null, 2));
    return;
  }

  if (sub === "status") {
    if (args.length > 1) throw new Error(USAGE);
    const ids = args.length ? args : cardsFileIds();
    console.log(JSON.stringify({ projects: await cardsStatus(ids) }, null, 2));
    return;
  }

  if (sub === "rm") {
    const [projectId] = args;
    if (!projectId || args.length > 1) throw new Error(USAGE);
    console.log(JSON.stringify(await cardsRm(projectId), null, 2));
    return;
  }

  throw new Error(USAGE);
}
