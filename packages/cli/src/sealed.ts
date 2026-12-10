// Sealed agent artifacts (`lit sealed put|status`, and their one-time export in `lit export`).
//
// Write first, then compare: an agent's per-paper extraction, relevance note or examiner questions
// stay in the database only (table sealed_artifacts, never in git or a PR diff) until the owner has
// deep-read the paper in Zotero. `lit db push` sets `unsealed_at` once paper_reading_state says
// deep_read (unsealDeepRead below); `lit export` then writes each unsealed artifact once to
// library/extractions/<paper_id>.<kind>.json and never rewrites it.
//
// Nothing here prints an artifact's body: only ids, kinds and counts.
import fs from "node:fs";
import path from "node:path";
import { PATHS, ensureDir } from "./config.ts";
import { openDb, type DbClient } from "./db.ts";
import { loadPapers } from "./store.ts";
import { UNSEAL_CONDITION } from "./zoteroReading.ts";

export const SEALED_KINDS = ["extraction", "relevance", "examiner_questions"] as const;
export type SealedKind = (typeof SEALED_KINDS)[number];

// ---------------------------------------------------------------------------------------------
// Quote verification
// ---------------------------------------------------------------------------------------------

/** Normalise text for a verbatim comparison: case, ligatures, quotes, dashes, hyphenated line breaks, whitespace, Markdown emphasis. */
export function normaliseForQuote(s: string): string {
  return s
    .normalize("NFKC")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[‐-―−]/g, "-")
    .replace(/(\w)-\s*\n\s*(\w)/g, "$1$2")
    .replace(/[*_`]/g, "")
    .replace(/<\/?[a-z][^>]*>/gi, " ")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** Every `{ quote, page? }` object anywhere in a body. */
export function collectQuotes(body: unknown): Array<{ quote: string; page?: number }> {
  const out: Array<{ quote: string; page?: number }> = [];
  const walk = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      if (typeof o.quote === "string" && o.quote.trim()) out.push({ quote: o.quote, page: typeof o.page === "number" ? o.page : undefined });
      for (const x of Object.values(o)) if (x && typeof x === "object") walk(x);
    }
  };
  walk(body);
  return out;
}

/** Split converted Markdown on its `<!-- page N -->` markers (1-based PDF pages). */
function markdownPages(md: string): Map<number, string> {
  const parts = md.split(/<!--\s*page\s+(\d+)\b[^>]*-->/i);
  const pages = new Map<number, string>();
  for (let i = 1; i < parts.length; i += 2) pages.set(Number(parts[i]), (pages.get(Number(parts[i])) ?? "") + parts[i + 1]);
  return pages;
}

/**
 * Check each quote against the paper's converted full text: it must appear verbatim (after
 * normalisation), and on its stated page when it gives one and the Markdown has page markers (the page
 * a quote may run over the break into the page before or after). Without Markdown every quote fails.
 */
export function verifyQuotes(body: unknown, markdown: string | null): { passed: number; failed: number } {
  const quotes = collectQuotes(body);
  if (!markdown) return { passed: 0, failed: quotes.length };
  const whole = normaliseForQuote(markdown);
  const pages = markdownPages(markdown);
  const pageText = new Map([...pages].map(([n, t]) => [n, normaliseForQuote(t)]));
  let passed = 0;
  for (const q of quotes) {
    const needle = normaliseForQuote(q.quote);
    let ok = needle.length > 0 && whole.includes(needle);
    if (ok && q.page !== undefined && pages.size) {
      const at = (n: number) => pageText.get(n) ?? "";
      ok =
        at(q.page).includes(needle) ||
        `${at(q.page - 1)} ${at(q.page)}`.includes(needle) ||
        `${at(q.page)} ${at(q.page + 1)}`.includes(needle);
    }
    if (ok) passed++;
  }
  return { passed, failed: quotes.length - passed };
}

// ---------------------------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------------------------

export async function tableExists(db: DbClient, name: string): Promise<boolean> {
  const res = await db.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", [name]);
  return res.rows.length > 0;
}

async function requireSealedTable(db: DbClient): Promise<void> {
  if (!(await tableExists(db, "sealed_artifacts"))) {
    throw new Error("The database has no sealed_artifacts table yet. Run `lit db migrate` first.");
  }
}

export interface SealedPutResult {
  paper_id: string;
  kind: SealedKind;
  bytes: number;
  quotes_passed: number;
  quotes_failed: number;
  sealed: boolean;
  replaced: boolean;
}

/**
 * Store an artifact sealed. Refuses to replace one that is already unsealed (it may have been exported,
 * and exports are never rewritten); replacing a sealed one needs `replace`. If the owner has already
 * deep-read the paper the artifact is stored unsealed straight away.
 */
export async function sealedPut(
  db: DbClient,
  paperId: string,
  kind: string,
  file: string,
  opts: { model?: string; schemaVersion?: string; replace?: boolean; now?: string } = {}
): Promise<SealedPutResult> {
  if (!SEALED_KINDS.includes(kind as SealedKind)) throw new Error(`kind must be one of ${SEALED_KINDS.join(", ")}.`);
  const papers = loadPapers();
  const paper = papers.find((p) => p.id === paperId);
  if (papers.length && !paper) throw new Error(`No paper ${paperId} in the catalogue.`);
  const text = file === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(file, "utf8");
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`${file} is not valid JSON.`);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error(`${file} must hold a JSON object.`);
  await requireSealedTable(db);

  const mdPath = paper?.markdown_path ? path.join(PATHS.repoRoot, paper.markdown_path) : null;
  const markdown = mdPath && fs.existsSync(mdPath) ? fs.readFileSync(mdPath, "utf8") : null;
  const { passed, failed } = verifyQuotes(body, markdown);
  const now = opts.now ?? new Date().toISOString();
  const model = opts.model ?? (typeof body.model === "string" ? body.model : null);
  const schemaVersion = opts.schemaVersion ?? (body.schema_version !== undefined ? String(body.schema_version) : null);

  const existing = await db.execute("SELECT unsealed_at FROM sealed_artifacts WHERE paper_id = ? AND kind = ?", [paperId, kind]);
  if (existing.rows.length) {
    if (existing.rows[0][0] !== null) throw new Error(`The ${kind} of ${paperId} is already unsealed; it is not replaced.`);
    if (!opts.replace) throw new Error(`A sealed ${kind} of ${paperId} exists already; pass --replace to replace it.`);
  }
  const deepRead = (await tableExists(db, "paper_reading_state"))
    ? (await db.execute(`SELECT 1 FROM paper_reading_state WHERE paper_id = ? AND ${UNSEAL_CONDITION}`, [paperId])).rows.length > 0
    : false;
  const stored = JSON.stringify(body);
  await db.execute(
    `INSERT INTO sealed_artifacts (paper_id, kind, schema_version, model, body, quotes_passed, quotes_failed, created_at, unsealed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (paper_id, kind) DO UPDATE SET schema_version = excluded.schema_version, model = excluded.model, body = excluded.body,
       quotes_passed = excluded.quotes_passed, quotes_failed = excluded.quotes_failed, created_at = excluded.created_at,
       unsealed_at = excluded.unsealed_at
     WHERE sealed_artifacts.unsealed_at IS NULL`,
    [paperId, kind, schemaVersion, model, stored, passed, failed, now, deepRead ? now : null]
  );
  return {
    paper_id: paperId,
    kind: kind as SealedKind,
    bytes: Buffer.byteLength(stored),
    quotes_passed: passed,
    quotes_failed: failed,
    sealed: !deepRead,
    replaced: existing.rows.length > 0,
  };
}

/**
 * Unseal every artifact whose paper the owner has deep-read in Zotero: deep_read on two consecutive
 * syncs, or a #deep tag (UNSEAL_CONDITION), since unsealing cannot be undone. Safe to repeat; returns
 * the number unsealed.
 */
export async function unsealDeepRead(db: DbClient, now = new Date().toISOString()): Promise<number> {
  if (!(await tableExists(db, "sealed_artifacts")) || !(await tableExists(db, "paper_reading_state"))) return 0;
  const res = await db.execute(
    `UPDATE sealed_artifacts SET unsealed_at = ?
     WHERE unsealed_at IS NULL AND paper_id IN (SELECT paper_id FROM paper_reading_state WHERE ${UNSEAL_CONDITION})`,
    [now]
  );
  return res.affected;
}

export const extractionFileName = (paperId: string, kind: string): string => `${paperId}.${kind}.json`;

export interface SealedStatus {
  by_kind: Record<string, { sealed: number; unsealed: number; exported: number }>;
  unsealed_not_exported: string[];
}

export async function sealedStatus(db: DbClient): Promise<SealedStatus> {
  await requireSealedTable(db);
  const res = await db.execute("SELECT paper_id, kind, unsealed_at FROM sealed_artifacts ORDER BY paper_id, kind");
  const out: SealedStatus = { by_kind: {}, unsealed_not_exported: [] };
  for (const k of SEALED_KINDS) out.by_kind[k] = { sealed: 0, unsealed: 0, exported: 0 };
  for (const [paperId, kind, unsealedAt] of res.rows) {
    const k = (out.by_kind[String(kind)] ??= { sealed: 0, unsealed: 0, exported: 0 });
    if (unsealedAt === null) {
      k.sealed++;
      continue;
    }
    k.unsealed++;
    if (fs.existsSync(path.join(PATHS.extractionsDir, extractionFileName(String(paperId), String(kind))))) k.exported++;
    else out.unsealed_not_exported.push(`${paperId} (${kind})`);
  }
  return out;
}

/**
 * Write each unsealed artifact once to library/extractions/<paper_id>.<kind>.json. A file that exists is
 * never rewritten (the owner may have annotated or corrected it). Labelled agent_draft.
 */
export async function exportUnsealed(db: DbClient): Promise<{ written: string[]; already: number }> {
  if (!(await tableExists(db, "sealed_artifacts"))) return { written: [], already: 0 };
  const res = await db.execute(
    "SELECT paper_id, kind, schema_version, model, body, quotes_passed, quotes_failed, created_at, unsealed_at FROM sealed_artifacts WHERE unsealed_at IS NOT NULL ORDER BY paper_id, kind"
  );
  const written: string[] = [];
  let already = 0;
  for (const [paperId, kind, schemaVersion, model, body, passed, failed, createdAt, unsealedAt] of res.rows) {
    const id = String(paperId);
    if (/[/\\]/.test(id) || id.startsWith(".")) continue;
    const name = extractionFileName(id, String(kind));
    const file = path.join(PATHS.extractionsDir, name);
    if (fs.existsSync(file)) {
      already++;
      continue;
    }
    let parsed: unknown = body;
    try {
      parsed = JSON.parse(String(body));
    } catch {
      // keep the raw text
    }
    const record = {
      paper_id: id,
      kind,
      provenance: "agent_draft",
      schema_version: schemaVersion,
      model,
      quotes_passed: passed,
      quotes_failed: failed,
      created_at: createdAt,
      unsealed_at: unsealedAt,
      body: parsed,
    };
    ensureDir(PATHS.extractionsDir);
    fs.writeFileSync(file, JSON.stringify(record, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
    written.push(name);
  }
  return { written, already };
}

/** True when `file` (resolved through symlinks) lies inside the corpus repository. */
export function isInsideRepo(file: string): boolean {
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const root = real(PATHS.repoRoot);
  const f = real(file);
  return f === root || f.startsWith(root + path.sep);
}

export async function runSealedCommand(positional: string[], flags: Record<string, string | boolean>): Promise<void> {
  const sub = positional[0];
  if (sub === "put") {
    const [paperId, kind, file] = positional.slice(1);
    if (!paperId || !kind || !file) throw new Error(`Usage: lit sealed put <paper_id> <${SEALED_KINDS.join("|")}> <file.json | -> [--model m] [--schema-version v] [--replace]`);
    // Sealed content must never be able to reach git: refuse a file inside the corpus repository
    // (by its real path, so a symlink does not get around it). "-" reads the JSON from stdin.
    const abs = file === "-" ? "-" : path.resolve(file);
    if (abs !== "-" && isInsideRepo(abs)) {
      throw new Error(`${file} is inside the corpus repository. Keep sealed artifacts outside it (or pipe the JSON in with "-"), so that they never reach git.`);
    }
    const res = await sealedPut(openDb(), paperId, kind, abs, {
      model: typeof flags.model === "string" ? flags.model : undefined,
      schemaVersion: typeof flags["schema-version"] === "string" ? flags["schema-version"] : undefined,
      replace: Boolean(flags.replace),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (sub === "export") {
    // The same one-time export `lit export` does, on its own (the sync workflow runs it right after
    // `lit db push`, which is when artifacts get unsealed).
    const r = await exportUnsealed(openDb());
    console.log(JSON.stringify({ written: r.written.length, already_exported: r.already }, null, 2));
    return;
  }
  if (sub === "status") {
    console.log(JSON.stringify(await sealedStatus(openDb()), null, 2));
    return;
  }
  throw new Error(`Usage: lit sealed <put <paper_id> <${SEALED_KINDS.join("|")}> <file.json> [--model m] [--schema-version v] [--replace] | status | export>`);
}
