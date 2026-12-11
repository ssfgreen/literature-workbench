// Run a command against the database instead of the corpus files.
//
// The command's own code is unchanged: it still reads and writes the stores in store.ts. For the
// length of the session those stores live in a scratch copy of the corpus data that is filled from
// the database (a `lit db pull` into the scratch directory) and written back to it afterwards (a
// `lit db push` from there, which also keeps the works tables in step). The repository's own data
// files, sync base and Zotero watermarks are not touched, so `lit db pull` stays the way to export
// the database to files.
//
// A row changed in the database while the command ran is a push conflict: the push stops before
// writing anything, and the command can simply be run again.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PATHS, REPO_ROOT } from "./config.ts";
import { runDbPull, runDbPush } from "./dbSync.ts";
import { ZOTERO_ANNOTATION_STATE_PATH, ZOTERO_SYNC_STATE_PATH } from "./zoteroSyncState.ts";

type PathKey = keyof typeof PATHS;

/** PATHS entries a session moves into its scratch directory: the corpus data and the documents a pull writes. */
function sessionPathKeys(): PathKey[] {
  const dataDir = path.join(REPO_ROOT, "data");
  const keys: PathKey[] = [];
  for (const [key, value] of Object.entries(PATHS) as Array<[PathKey, unknown]>) {
    if (typeof value !== "string" || key === "repoRoot") continue;
    // The API response cache is shared (it only speeds up lookups); the sync base inside it is not.
    if (key === "apiCacheDir") continue;
    if (value === dataDir || value.startsWith(dataDir + path.sep)) keys.push(key);
  }
  // A pull writes paper cards and removes card files the database lacks.
  keys.push("cardsDir", "extractionsDir");
  return keys;
}

let active = false;

export interface DatabaseSessionOptions {
  /** Run the command, then write nothing back. */
  dryRun?: boolean;
  /** Called after the command and the push, while the scratch files are still in place. */
  afterPush?: () => Promise<void>;
}

/**
 * Run `fn` against a scratch copy of the database's corpus, then push what it changed. Returns what
 * `fn` returns. Requires TURSO_DATABASE_URL (a Turso URL or a local `file:` database).
 */
export async function withDatabaseCorpus<T>(fn: () => T | Promise<T>, opts: DatabaseSessionOptions = {}): Promise<T> {
  if (active) throw new Error("A database session is already open.");
  if (!process.env.TURSO_DATABASE_URL && !process.env.TURSO_DB_URL) {
    throw new Error("TURSO_DATABASE_URL is not set: there is no database to run against.");
  }
  active = true;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lit-db-session-"));
  const keys = sessionPathKeys();
  const saved = new Map<PathKey, string>(keys.map((k) => [k, PATHS[k] as string]));
  // A pull and a push read and write the Zotero watermarks at fixed paths: keep the repository's own.
  const watermarks = [ZOTERO_SYNC_STATE_PATH, ZOTERO_ANNOTATION_STATE_PATH].map((file) => ({
    file,
    text: fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null,
  }));
  const writable = PATHS as Record<PathKey, unknown>;
  try {
    for (const k of keys) writable[k] = path.join(scratch, path.relative(REPO_ROOT, saved.get(k)!));
    fs.mkdirSync(path.join(scratch, "data"), { recursive: true });

    await quietly(() => runDbPull({ force: true }));
    const result = await fn();
    if (!opts.dryRun) {
      await quietly(() => runDbPush());
      if (opts.afterPush) await quietly(opts.afterPush);
    }
    return result;
  } finally {
    for (const [k, v] of saved) writable[k] = v;
    for (const w of watermarks) {
      if (w.text === null) fs.rmSync(w.file, { force: true });
      else fs.writeFileSync(w.file, w.text, "utf8");
    }
    fs.rmSync(scratch, { recursive: true, force: true });
    active = false;
  }
}

/** Run `fn` with its console.log output (the pull's and push's reports) sent to stderr, leaving stdout to the command. */
async function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const log = console.log;
  console.log = (...args: unknown[]) => process.stderr.write(args.map(String).join(" ") + "\n");
  try {
    return await fn();
  } finally {
    console.log = log;
  }
}
