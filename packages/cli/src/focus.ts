// Focus reading (`lit focus prompt|put|push|status|rm`): agent-picked key passages over a paper's full
// text, shown in the viewer with the rest dimmed (docs/specs/focus-reading.md).
//
// Reading aids under rule 1 of CONTRIBUTING.md, not sealed artifacts: every passage is a verbatim span
// of the paper (anchored on the reader text by @lit-workbench/core/focusReading), in one of four
// descriptive colours, labelled agent_draft. Nothing here writes read_depth, paper_reading_state,
// sealed_artifacts, zotero_annotations or abstract_highlights, or calls the Zotero reading code.
//
// File first: `put` writes library/focus/<paper_id>.json, and the database tables paper_fulltext,
// agent_highlight_sets and agent_highlights are a projection of those files plus the Markdown.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  FOCUS_COLOURS,
  FOCUS_LIMITS,
  FOCUS_SCHEMA_VERSION,
  READER_TEXT_VERSION,
  anchorPassages,
  isFocusColour,
  parseFocusInput,
  reanchorPassages,
  toReaderText,
  type AnchorResult,
  type AnchoredPassage,
  type FocusColour,
  type ReaderText,
} from "@lit-workbench/core/focusReading";
import type { Paper } from "@lit-workbench/core/schema";
import { estimateTokensFromText } from "./budget.ts";
import { PATHS, ensureDir, loadEnv } from "./config.ts";
import { openDb, type DbClient, type Statement } from "./db.ts";
import { setJobProgress } from "./dbJobs.ts";
import { fetchReadingList } from "./readingList.ts";
import { isInsideRepo, tableExists } from "./sealed.ts";
import { loadPapers } from "./store.ts";

export const FOCUS_PROMPT_VERSION = 1;
export const FOCUS_TABLES = ["paper_fulltext", "agent_highlight_sets", "agent_highlights"] as const;
/** Flags of `lit focus` that never take a value (so they cannot swallow a paper id). */
export const FOCUS_BOOLEAN_FLAGS = ["estimate", "replace", "dry-run", "no-db", "text-only", "pending", "all"] as const;

/** The instruction text printed by `lit focus prompt` (prompt_version 1, spec section 6.2). */
export const FOCUS_PROMPT_V1 = `You are preparing a reading aid for a researcher who has not yet read the paper below. Pick the passages a careful reader would highlight on a first pass, so that reading only those passages gives the paper's structure, its main claims, its key definitions and the prior work it leans on.

Give each passage exactly one colour:

- \`purple\`: a section heading. Quote the heading text itself. Mark every main section heading and those subsection headings that help navigation.
- \`yellow\`: an important claim by the authors: a research question, hypothesis, contribution, main result, limitation they state, or conclusion.
- \`orange\`: a definition: a sentence in which the authors define or operationalise a term, construct or measure they rely on.
- \`blue\`: a citation to other work that matters for understanding this paper: the sentence or clause that says what the cited work found or argued, including the citation.

Use no other colour. Do not mark what you find interesting, agreeable, doubtful or relevant to any project; describe the paper only.

Rules for each passage:

- \`quote\` must be copied character for character from the paper text, as one contiguous span. Do not paraphrase, correct, shorten with ellipses or join separate places.
- A passage is usually one sentence. Use a clause when a sentence is long, and at most three sentences when they cannot be separated. Never a whole paragraph.
- Passages must not overlap. If a sentence is both a claim and a definition, choose the better fit.
- Take nothing from the reference list, figure or table text, author details, acknowledgements or page headers and footers.
- \`page\` is the number in the nearest \`<!-- page N -->\` marker above the passage.
- \`why\` is one short sentence (at most 150 characters) saying what the passage does in the paper, for example "States the second research question." or "Defines the dependent measure." Do not evaluate the claim or say why it matters to anyone.

How much: aim for the yellow, orange and blue passages together to cover 5 to 15 percent of the body text, nearer 5 percent for a long paper. For a typical conference paper that is roughly 20 to 40 such passages, mostly yellow, plus the headings. Spread them through the paper in proportion to where the substance is; do not stop after the introduction. Never return more than 100 passages.

Return only JSON of this shape, in document order:

{ "schema_version": 1, "paper_id": "<id>", "model": "<your model id>", "passages": [ { "quote": "...", "colour": "yellow", "page": 3, "why": "..." } ] }`;

const DEFAULT_MAX_TOKENS = 120_000;
const DEFAULT_MIN_KEPT = 0.5;
const COVERAGE_TARGET = [0.05, 0.15] as const;
const ID_SAFE = /^[\w.:-]{1,120}$/;

/** The stored file, library/focus/<paper_id>.json (spec section 3.2). */
export interface FocusFile {
  paper_id: string;
  provenance: "agent_draft";
  schema_version: number;
  prompt_version: number | null;
  model: string | null;
  created_at: string;
  reader_text_version: number;
  text_sha256: string;
  proposed: number;
  coverage: number;
  passages: AnchoredPassage[];
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

export const sha256 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");
const round3 = (x: number): number => Math.round(x * 1000) / 1000;
const relPath = (abs: string): string => path.relative(PATHS.repoRoot, abs).split(path.sep).join("/");

export function focusFilePath(paperId: string): string {
  if (!ID_SAFE.test(paperId) || paperId.startsWith(".")) throw new Error(`"${paperId}" is not a usable paper id.`);
  return path.join(PATHS.focusDir, `${paperId}.json`);
}

export function readFocusFile(paperId: string): FocusFile | null {
  const file = focusFilePath(paperId);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as FocusFile;
  } catch {
    throw new Error(`${relPath(file)} is not valid JSON.`);
  }
}

function writeFocusFile(record: FocusFile): string {
  const file = focusFilePath(record.paper_id);
  ensureDir(PATHS.focusDir);
  fs.writeFileSync(file, JSON.stringify(record, null, 2) + "\n", "utf8");
  return file;
}

/** Every paper id with a focus file. */
export function focusFileIds(): string[] {
  if (!fs.existsSync(PATHS.focusDir)) return [];
  return fs
    .readdirSync(PATHS.focusDir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.slice(0, -".json".length))
    .sort();
}

export interface PaperText {
  paper: Paper;
  markdown: string;
  reader: ReaderText;
  sha256: string;
  source_sha256: string;
}

/** The paper's reader text, or why there is none. */
export function loadPaperText(paper: Paper | undefined, paperId: string): PaperText | { error: string } {
  if (!paper) return { error: `No paper ${paperId} in the catalogue.` };
  if (!paper.markdown_path) return { error: `${paperId} has no markdown_path (no converted full text).` };
  const file = path.join(PATHS.repoRoot, paper.markdown_path);
  if (!fs.existsSync(file)) return { error: `The Markdown file of ${paperId} is missing: ${paper.markdown_path}` };
  const markdown = fs.readFileSync(file, "utf8");
  const reader = toReaderText(markdown);
  if (reader.text.length > FOCUS_LIMITS.maxTextChars) {
    return { error: `The reader text of ${paperId} has ${reader.text.length} characters, above the ${FOCUS_LIMITS.maxTextChars} limit.` };
  }
  return { paper, markdown, reader, sha256: sha256(reader.text), source_sha256: sha256(markdown) };
}

export const isText = (x: PaperText | { error: string }): x is PaperText => !("error" in x);

/** The full prompt for one paper: instructions, JSON shape, then the reader text in <paper> tags. */
export function buildPrompt(paperId: string, readerText: string): string {
  return `${FOCUS_PROMPT_V1.replace('"<id>"', JSON.stringify(paperId))}\n\n<paper id="${paperId}">\n${readerText}\n</paper>\n`;
}

/** The papers a command works on: explicit ids, --list <manifest.json>, --project <tag> or --all. */
async function selectIds(ids: string[], flags: Record<string, string | boolean>, papers: Paper[], fallback: () => string[]): Promise<string[]> {
  const out: string[] = [...ids];
  if (typeof flags.list === "string") {
    let manifest: unknown;
    try {
      manifest = JSON.parse(fs.readFileSync(flags.list, "utf8"));
    } catch {
      throw new Error(`${flags.list} is not a readable JSON reading list manifest.`);
    }
    const items = (manifest as { items?: unknown })?.items;
    if (!Array.isArray(items)) throw new Error(`${flags.list} has no "items" array.`);
    for (const it of items) if (it && typeof (it as { item_id?: unknown }).item_id === "string") out.push((it as { item_id: string }).item_id);
  } else if (flags.list === true) {
    throw new Error("--list needs a manifest file.");
  }
  if (typeof flags.project === "string") {
    const tag = flags.project;
    for (const row of await fetchReadingList(openDb())) if (row.projects.includes(tag)) out.push(row.item_id);
  } else if (flags.project === true) {
    throw new Error("--project needs a tag.");
  }
  if (flags.all) for (const p of papers) if (p.markdown_path) out.push(p.id);
  const chosen = out.length || flags.list || flags.project || flags.all ? out : fallback();
  return [...new Set(chosen)];
}

/** The database when one is configured, else null. */
export function maybeDb(): DbClient | null {
  return loadEnv().tursoDatabaseUrl ? openDb() : null;
}

async function requireTables(db: DbClient): Promise<void> {
  for (const t of FOCUS_TABLES) {
    if (!(await tableExists(db, t))) throw new Error(`The database has no ${t} table yet. Run \`lit db migrate\` first.`);
  }
}

function textStatement(t: PaperText, now: string): Statement {
  return {
    sql: `INSERT INTO paper_fulltext (paper_id, format_version, sha256, source_sha256, chars, pages, body, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (paper_id) DO UPDATE SET format_version = excluded.format_version, sha256 = excluded.sha256,
            source_sha256 = excluded.source_sha256, chars = excluded.chars, pages = excluded.pages, body = excluded.body,
            updated_at = excluded.updated_at`,
    args: [t.paper.id, READER_TEXT_VERSION, t.sha256, t.source_sha256, t.reader.text.length, t.reader.pages || null, t.reader.text, now],
  };
}

function setStatements(record: FocusFile, now: string): Statement[] {
  const out: Statement[] = [{ sql: "DELETE FROM agent_highlights WHERE paper_id = ?", args: [record.paper_id] }];
  out.push({
    sql: `INSERT INTO agent_highlight_sets (paper_id, provenance, schema_version, prompt_version, model, text_sha256, proposed, kept, coverage, created_at, pushed_at)
          VALUES (?, 'agent_draft', ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (paper_id) DO UPDATE SET schema_version = excluded.schema_version, prompt_version = excluded.prompt_version,
            model = excluded.model, text_sha256 = excluded.text_sha256, proposed = excluded.proposed, kept = excluded.kept,
            coverage = excluded.coverage, created_at = excluded.created_at, pushed_at = excluded.pushed_at`,
    args: [
      record.paper_id,
      record.schema_version,
      record.prompt_version,
      record.model,
      record.text_sha256,
      record.proposed,
      record.passages.length,
      record.coverage,
      record.created_at,
      now,
    ],
  });
  for (const p of record.passages) {
    out.push({
      sql: `INSERT INTO agent_highlights (paper_id, seq, start, "end", colour, quote, why, page) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [record.paper_id, p.seq, p.start, p.end, p.colour, p.quote, p.why, p.page],
    });
  }
  return out;
}

async function storedText(db: DbClient, paperId: string): Promise<{ sha256: string; source_sha256: string; format_version: number } | null> {
  const r = await db.execute("SELECT sha256, source_sha256, format_version FROM paper_fulltext WHERE paper_id = ?", [paperId]);
  if (!r.rows.length) return null;
  const [sha, src, fv] = r.rows[0];
  return { sha256: String(sha), source_sha256: String(src), format_version: Number(fv) };
}

/**
 * The statement that brings a paper's paper_fulltext row in step with its Markdown, or null when the row
 * is already right. Shared with `lit cards` (cards.ts), whose text cards point into the same reader text.
 */
export async function fulltextStatement(db: DbClient, t: PaperText, now: string): Promise<Statement | null> {
  return textChanged(await storedText(db, t.paper.id), t) ? textStatement(t, now) : null;
}

const textChanged = (stored: Awaited<ReturnType<typeof storedText>>, t: PaperText) =>
  !stored || stored.source_sha256 !== t.source_sha256 || stored.format_version !== READER_TEXT_VERSION || stored.sha256 !== t.sha256;

async function storedSet(db: DbClient, paperId: string): Promise<Record<string, unknown> | null> {
  const r = await db.execute(
    "SELECT text_sha256, created_at, kept, coverage, model, proposed, prompt_version FROM agent_highlight_sets WHERE paper_id = ?",
    [paperId]
  );
  if (!r.rows.length) return null;
  const [text_sha256, created_at, kept, coverage, model, proposed, prompt_version] = r.rows[0];
  const rows = await db.execute('SELECT seq, start, "end", colour, quote, why, page FROM agent_highlights WHERE paper_id = ? ORDER BY seq', [paperId]);
  const passages = passagesKey(
    rows.rows.map(([seq, start, end, colour, quote, why, page]) => ({ seq, start, end, colour, quote, why, page }))
  );
  return { text_sha256, created_at, kept, coverage, model, proposed, prompt_version, passages };
}

/** The passages as one string, to see whether a (hand-edited) file differs from the stored rows. */
function passagesKey(passages: Array<Record<string, unknown>>): string {
  const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  const s = (v: unknown) => (v === null || v === undefined ? null : String(v));
  return JSON.stringify(
    [...passages]
      .map((p) => [n(p.seq), n(p.start), n(p.end), s(p.colour), s(p.quote), s(p.why), n(p.page)])
      .sort((a, b) => Number(a[0]) - Number(b[0]))
  );
}

const setDiffers = (stored: Record<string, unknown> | null, f: FocusFile) =>
  !stored ||
  stored.text_sha256 !== f.text_sha256 ||
  stored.created_at !== f.created_at ||
  Number(stored.kept) !== f.passages.length ||
  Number(stored.proposed) !== f.proposed ||
  Math.abs(Number(stored.coverage) - f.coverage) > 1e-9 ||
  (stored.model ?? null) !== f.model ||
  (stored.prompt_version ?? null) !== f.prompt_version ||
  stored.passages !== passagesKey(f.passages as unknown as Array<Record<string, unknown>>);

function byColour(passages: Array<{ colour: string }>): Record<FocusColour, number> {
  const out = Object.fromEntries(FOCUS_COLOURS.map((c) => [c, 0])) as Record<FocusColour, number>;
  for (const p of passages) if (isFocusColour(p.colour)) out[p.colour]++;
  return out;
}

export function focusWarnings(result: Pick<AnchorResult, "anchored" | "coverage">): string[] {
  const warnings: string[] = [];
  const cov = round3(result.coverage);
  if (result.coverage < COVERAGE_TARGET[0]) warnings.push(`coverage ${cov} is below the ${COVERAGE_TARGET[0]} target`);
  if (result.coverage > COVERAGE_TARGET[1]) warnings.push(`coverage ${cov} is above the ${COVERAGE_TARGET[1]} target`);
  const counts = byColour(result.anchored);
  if (result.anchored.length && counts.purple === 0) warnings.push("no purple (section heading) passage");
  for (const c of FOCUS_COLOURS) {
    if (c !== "yellow" && counts[c] > result.anchored.length / 2) warnings.push(`more than half the passages are ${c}`);
  }
  return warnings;
}

function numberFlag(v: string | boolean | undefined, fallback: number, name: string): number {
  if (v === undefined) return fallback;
  const n = Number(v);
  if (typeof v !== "string" || !Number.isFinite(n)) throw new Error(`--${name} needs a number.`);
  return n;
}

// ---------------------------------------------------------------------------------------------
// prompt
// ---------------------------------------------------------------------------------------------

export interface PromptEstimate {
  papers: number;
  without_markdown: string[];
  est_input_tokens: number;
  largest: { paper_id: string; est_tokens: number } | null;
}

export function estimatePrompts(ids: string[], papers: Paper[]): PromptEstimate {
  const byId = new Map(papers.map((p) => [p.id, p]));
  const out: PromptEstimate = { papers: 0, without_markdown: [], est_input_tokens: 0, largest: null };
  for (const id of ids) {
    const t = loadPaperText(byId.get(id), id);
    if (!isText(t)) {
      out.without_markdown.push(id);
      continue;
    }
    const est = estimateTokensFromText(buildPrompt(id, t.reader.text));
    out.papers++;
    out.est_input_tokens += est;
    if (!out.largest || est > out.largest.est_tokens) out.largest = { paper_id: id, est_tokens: est };
  }
  return out;
}

async function runPrompt(args: string[], flags: Record<string, string | boolean>): Promise<void> {
  const papers = loadPapers();
  if (flags.estimate) {
    const ids = await selectIds(args, flags, papers, () => {
      throw new Error("Name the papers: ids, --list <manifest.json>, --project <tag> or --all.");
    });
    console.log(JSON.stringify(estimatePrompts(ids, papers), null, 2));
    return;
  }
  const paperId = args[0];
  if (!paperId || args.length > 1) throw new Error("Usage: lit focus prompt <paper_id> [--out <file>] [--max-tokens N] | prompt --estimate <selection>");
  const t = loadPaperText(papers.find((p) => p.id === paperId), paperId);
  if (!isText(t)) throw new Error(t.error);
  const prompt = buildPrompt(paperId, t.reader.text);
  const est = estimateTokensFromText(prompt);
  const max = numberFlag(flags["max-tokens"], DEFAULT_MAX_TOKENS, "max-tokens");
  if (est > max) {
    console.error(JSON.stringify({ paper_id: paperId, est_tokens: est, max_tokens: max, error: "The prompt is above --max-tokens; nothing printed." }));
    process.exitCode = 1;
    return;
  }
  if (typeof flags.out === "string") {
    const out = path.resolve(flags.out);
    if (isInsideRepo(out)) throw new Error(`${flags.out} is inside the corpus repository. Write the prompt outside it.`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, prompt, "utf8");
    console.log(JSON.stringify({ paper_id: paperId, out, chars: prompt.length, est_tokens: est, pages: t.reader.pages, figures_dropped: t.reader.figuresDropped }, null, 2));
    return;
  }
  process.stdout.write(prompt);
  console.error(`(about ${est} input tokens)`);
}

// ---------------------------------------------------------------------------------------------
// put
// ---------------------------------------------------------------------------------------------

export interface PutReport {
  paper_id: string;
  proposed: number;
  kept: number;
  coverage: number;
  by_colour: Record<FocusColour, number>;
  dropped: AnchorResult["dropped"];
  warnings: string[];
  file: string | null;
  db: "written" | "unchanged" | "not configured" | "skipped (--no-db)" | "dry run" | "not written";
  replaced: boolean;
  error?: string;
}

export interface PutOptions {
  model?: string;
  replace?: boolean;
  minKept?: number;
  dryRun?: boolean;
  noDb?: boolean;
  now?: string;
}

/** `lit focus put`: anchor a model's passages, then store the file and (unless --no-db) the database rows. Returns the report and whether it stored anything. */
export async function focusPut(paperId: string, file: string, opts: PutOptions = {}): Promise<{ report: PutReport; ok: boolean }> {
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
  const parsed = parseFocusInput(raw);
  if (!parsed.ok) throw new Error(`${file}: ${parsed.error}`);
  const input = parsed.input;
  if (input.paper_id !== undefined && input.paper_id !== paperId) throw new Error(`${file} is for ${input.paper_id}, not ${paperId}.`);

  const t = loadPaperText(loadPapers().find((p) => p.id === paperId), paperId);
  if (!isText(t)) throw new Error(t.error);
  const result = anchorPassages(t.reader.text, input.passages);
  const proposed = input.passages.length;
  const kept = result.anchored.length;
  const target = focusFilePath(paperId);
  const exists = fs.existsSync(target);
  const report: PutReport = {
    paper_id: paperId,
    proposed,
    kept,
    coverage: round3(result.coverage),
    by_colour: byColour(result.anchored),
    dropped: result.dropped,
    warnings: focusWarnings(result),
    file: relPath(target),
    db: "not written",
    replaced: false,
  };
  const minKept = opts.minKept ?? DEFAULT_MIN_KEPT;
  if (kept === 0 || kept / Math.max(proposed, 1) < minKept) {
    report.file = null;
    report.error = kept === 0 ? "No passage could be anchored; nothing stored." : `Only ${kept} of ${proposed} passages were kept (below --min-kept ${minKept}); nothing stored.`;
    return { report, ok: false };
  }
  if (exists && !opts.replace) {
    report.file = null;
    report.error = `${relPath(target)} exists already; pass --replace to replace it.`;
    return { report, ok: false };
  }
  report.replaced = exists;

  const now = opts.now ?? new Date().toISOString();
  const record: FocusFile = {
    paper_id: paperId,
    provenance: "agent_draft",
    schema_version: FOCUS_SCHEMA_VERSION,
    prompt_version: FOCUS_PROMPT_VERSION,
    model: opts.model ?? input.model ?? null,
    created_at: now,
    reader_text_version: READER_TEXT_VERSION,
    text_sha256: t.sha256,
    proposed,
    coverage: round3(result.coverage),
    passages: result.anchored,
  };
  if (opts.dryRun) {
    report.db = "dry run";
    return { report, ok: true };
  }
  const db = opts.noDb ? null : maybeDb();
  // Check the tables before writing anything, so a missing migration does not leave a file the database lacks.
  if (db) await requireTables(db);
  writeFocusFile(record);
  if (opts.noDb) report.db = "skipped (--no-db)";
  else if (!db) report.db = "not configured";
  else {
    const stmts: Statement[] = [];
    if (textChanged(await storedText(db, paperId), t)) stmts.push(textStatement(t, now));
    stmts.push(...setStatements(record, now));
    await db.transaction(stmts);
    report.db = "written";
  }
  return { report, ok: true };
}

// ---------------------------------------------------------------------------------------------
// push
// ---------------------------------------------------------------------------------------------

export interface PushReport {
  text_written: number;
  text_unchanged: number;
  sets_written: number;
  sets_unchanged: number;
  reanchored: Array<{ paper_id: string; kept: number; dropped: AnchorResult["dropped"] }>;
  skipped: Array<{ paper_id: string; reason: string }>;
  dry_run?: boolean;
}

/** `lit focus push`: bring the database in step with the focus files and the Markdown, one paper per batch. */
export async function focusPush(ids: string[], opts: { textOnly?: boolean; dryRun?: boolean; now?: string } = {}): Promise<PushReport> {
  const db = openDb();
  await requireTables(db);
  const papers = new Map(loadPapers().map((p) => [p.id, p]));
  const report: PushReport = { text_written: 0, text_unchanged: 0, sets_written: 0, sets_unchanged: 0, reanchored: [], skipped: [] };
  if (opts.dryRun) report.dry_run = true;
  for (const id of ids) {
    const now = opts.now ?? new Date().toISOString();
    let focus: FocusFile | null;
    try {
      focus = readFocusFile(id);
    } catch (err) {
      report.skipped.push({ paper_id: id, reason: err instanceof Error ? err.message : String(err) });
      continue;
    }
    if (!focus && !opts.textOnly) {
      report.skipped.push({ paper_id: id, reason: "no focus file (pass --text-only to send its text anyway)" });
      continue;
    }
    const t = loadPaperText(papers.get(id), id);
    if (!isText(t)) {
      report.skipped.push({ paper_id: id, reason: t.error });
      continue;
    }
    const stmts: Statement[] = [];
    if (textChanged(await storedText(db, id), t)) {
      stmts.push(textStatement(t, now));
      report.text_written++;
    } else report.text_unchanged++;

    if (focus) {
      // A passage that no longer slices back to its quote, or has another colour (a hand-edited file), is
      // re-anchored like a reconverted paper's, so nothing unverified reaches the database.
      const passages = Array.isArray(focus.passages) ? focus.passages : [];
      const verified = passages.every((p) => isFocusColour(p.colour) && typeof p.quote === "string" && t.reader.text.slice(p.start, p.end) === p.quote);
      if (!verified || focus.text_sha256 !== t.sha256 || focus.reader_text_version !== READER_TEXT_VERSION) {
        // The paper was reconverted (or the reader text format changed): move the passages to the new text.
        const r = reanchorPassages(t.reader.text, passages.filter((p) => typeof p.quote === "string"));
        focus = { ...focus, reader_text_version: READER_TEXT_VERSION, text_sha256: t.sha256, coverage: round3(r.coverage), passages: r.anchored };
        report.reanchored.push({ paper_id: id, kept: r.anchored.length, dropped: r.dropped });
        if (!opts.dryRun) writeFocusFile(focus);
      }
      if (setDiffers(await storedSet(db, id), focus)) {
        stmts.push(...setStatements(focus, now));
        report.sets_written++;
      } else report.sets_unchanged++;
    }
    if (stmts.length && !opts.dryRun) await db.transaction(stmts);
  }
  return report;
}

// ---------------------------------------------------------------------------------------------
// status and rm
// ---------------------------------------------------------------------------------------------

export interface StatusRow {
  paper_id: string;
  has_markdown: boolean;
  has_file: boolean;
  kept: number | null;
  coverage: number | null;
  model: string | null;
  in_db: boolean | null;
  stale: boolean | null;
}

export async function focusStatus(ids: string[]): Promise<StatusRow[]> {
  const papers = new Map(loadPapers().map((p) => [p.id, p]));
  const db = maybeDb();
  let inDb: Set<string> | null = null;
  if (db && (await tableExists(db, "agent_highlight_sets"))) {
    inDb = new Set((await db.execute("SELECT paper_id FROM agent_highlight_sets")).rows.map((r) => String(r[0])));
  }
  return ids.map((id) => {
    const t = loadPaperText(papers.get(id), id);
    let focus: FocusFile | null = null;
    try {
      focus = readFocusFile(id);
    } catch {
      focus = null;
    }
    return {
      paper_id: id,
      has_markdown: isText(t),
      has_file: Boolean(focus),
      kept: focus ? focus.passages.length : null,
      coverage: focus ? focus.coverage : null,
      model: focus?.model ?? null,
      in_db: inDb ? inDb.has(id) : null,
      stale: focus && isText(t) ? focus.text_sha256 !== t.sha256 : null,
    };
  });
}

export async function focusRm(paperId: string): Promise<{ paper_id: string; file_removed: boolean; db_rows_removed: number | null }> {
  const file = focusFilePath(paperId);
  const existed = fs.existsSync(file);
  const db = maybeDb();
  let rows: number | null = null;
  if (db && (await tableExists(db, "agent_highlight_sets"))) {
    const res = await db.transaction([
      { sql: "DELETE FROM agent_highlights WHERE paper_id = ?", args: [paperId] },
      { sql: "DELETE FROM agent_highlight_sets WHERE paper_id = ?", args: [paperId] },
    ]);
    rows = res.reduce((n, r) => n + r.affected, 0);
  }
  if (existed) fs.unlinkSync(file);
  return { paper_id: paperId, file_removed: existed, db_rows_removed: rows };
}

// ---------------------------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------------------------

const USAGE = `Usage: lit focus <command>
  prompt <paper_id> [--out <file>] [--max-tokens N]
  prompt --estimate <ids | --list <manifest.json> | --project <tag> | --all>
  put <paper_id> <file.json | -> [--model m] [--replace] [--min-kept 0.5] [--dry-run] [--no-db]
  push [<selection>] [--text-only] [--dry-run]
  status [<selection>] [--pending]
  read <paper_id> [--model m] [--effort e] [--replace] [--job <id>] [--result-file <file>]
  rm <paper_id>`;

export async function runFocusCommand(positional: string[], flags: Record<string, string | boolean>): Promise<void> {
  const [sub, ...args] = positional;
  if (sub === "prompt") return runPrompt(args, flags);

  if (sub === "put") {
    const [paperId, file] = args;
    if (!paperId || !file || args.length > 2) throw new Error(USAGE);
    const minKept = numberFlag(flags["min-kept"], DEFAULT_MIN_KEPT, "min-kept");
    const { report, ok } = await focusPut(paperId, file, {
      model: typeof flags.model === "string" ? flags.model : undefined,
      replace: Boolean(flags.replace),
      minKept,
      dryRun: Boolean(flags["dry-run"]),
      noDb: Boolean(flags["no-db"]),
    });
    console.log(JSON.stringify(report, null, 2));
    if (!ok) process.exitCode = 1;
    return;
  }

  if (sub === "push") {
    const papers = loadPapers();
    const textOnly = Boolean(flags["text-only"]);
    // With --text-only and no selection, every paper with Markdown: the papers without a focus file are the point of it.
    const ids = await selectIds(args, flags, papers, textOnly ? () => papers.filter((p) => p.markdown_path).map((p) => p.id) : focusFileIds);
    console.log(JSON.stringify(await focusPush(ids, { textOnly, dryRun: Boolean(flags["dry-run"]) }), null, 2));
    return;
  }

  if (sub === "status") {
    const papers = loadPapers();
    const ids = await selectIds(args, flags, papers, () => [...new Set([...papers.filter((p) => p.markdown_path).map((p) => p.id), ...focusFileIds()])]);
    const rows = await focusStatus(ids);
    if (flags.pending) {
      console.log(JSON.stringify(rows.filter((r) => r.has_markdown && !r.has_file).map((r) => r.paper_id)));
      return;
    }
    console.log(
      JSON.stringify(
        {
          papers: rows.length,
          with_markdown: rows.filter((r) => r.has_markdown).length,
          with_file: rows.filter((r) => r.has_file).length,
          in_db: rows.some((r) => r.in_db !== null) ? rows.filter((r) => r.in_db).length : null,
          stale: rows.filter((r) => r.stale).length,
          rows,
        },
        null,
        2
      )
    );
    return;
  }

  if (sub === "read") {
    const [paperId] = args;
    if (!paperId || args.length > 1) throw new Error(USAGE);
    const { claudeCode, focusRead } = await import("./focusRead.ts");
    const resultFile = typeof flags["result-file"] === "string" ? path.resolve(flags["result-file"]) : null;
    const jobId = typeof flags.job === "string" && flags.job ? flags.job : null;
    const db = jobId ? maybeDb() : null;
    try {
      const result = await focusRead(paperId, claudeCode(), {
        model: typeof flags.model === "string" ? flags.model : undefined,
        effort: typeof flags.effort === "string" ? flags.effort : undefined,
        replace: Boolean(flags.replace),
        onProgress: async (text) => {
          console.error(text);
          if (db && jobId) await setJobProgress(db, jobId, text);
        },
      });
      if (resultFile) fs.writeFileSync(resultFile, JSON.stringify(result), "utf8");
      console.log(JSON.stringify(result, null, 2));
    } catch (err) {
      // The workflow passes this on to the job, so the viewer can say what went wrong in plain words.
      if (resultFile) fs.writeFileSync(resultFile, JSON.stringify({ error: err instanceof Error ? err.message : String(err) }), "utf8");
      throw err;
    }
    return;
  }

  if (sub === "rm") {
    const [paperId] = args;
    if (!paperId || args.length > 1) throw new Error(USAGE);
    console.log(JSON.stringify(await focusRm(paperId), null, 2));
    return;
  }

  throw new Error(USAGE);
}
