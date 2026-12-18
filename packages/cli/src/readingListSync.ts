// Which reading list manifests are new or changed since they were last applied to the database.
//
// "Sync reading lists" on the viewer starts the corpus repo's reading-list-sync.yml with no inputs.
// The workflow asks `lit reading-list pending` which manifests to apply, applies each one, and records
// it with `lit reading-list mark-synced`. A manifest is any JSON file under research/ whose name
// contains "reading_list" (dis2027_reading_list.json, neurips2026_reading_list.json, ...).
//
// What was applied is kept in research/.reading-list-sync.json, as each file's git blob sha (the sha
// GitHub's contents API shows), so the viewer can tell which lists are waiting without a database:
//   { "files": { "research/x_reading_list.json": { "sha": "<git blob sha>", "synced_at": "<ISO time>" } } }
//
// Each item may carry a `depth`: how deeply to read it, one of "full_read", "structured_skim" or
// "abstract" ("cite only" and "skim" are read as abstract and structured_skim). It fills an empty
// depth on the list; `update_depth` lets it replace one already set.
//
// A manifest may carry an optional `sync` block with what the workflow used to take as inputs:
//   "sync": {
//     "import_csv": "research/x_missing_papers.csv",   import these papers into the catalogue first
//     "import_label": "X Curated Reading List",         PRISMA run label for that import
//     "remove_projects": ["Old-Tag"],                   drop these tags from the manifest's items (a renamed tag)
//     "sync_project": "X",                              drop this tag from items the manifest no longer lists
//     "update_notes": true,                             overwrite notes already on the list
//     "update_depth": true,                             overwrite depths already on the list
//     "reorder": true                                   put the list in manifest order
//   }
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const SYNC_STATE_FILE = "research/.reading-list-sync.json";
const MANIFEST_NAME = /reading_list[^/]*\.json$/i;
const TAG_PATTERN = /^[\w .:/+-]{1,40}$/;

export interface ManifestSyncOptions {
  import_csv?: string;
  import_label?: string;
  remove_projects?: string[];
  sync_project?: string;
  update_notes?: boolean;
  update_depth?: boolean;
  reorder?: boolean;
}

export interface PendingManifest {
  path: string;
  sha: string;
  reason: "new" | "changed";
  sync: ManifestSyncOptions;
  error?: string;
}

export interface SyncState {
  files: Record<string, { sha: string; synced_at: string }>;
}

/** The sha git (and GitHub's contents API) gives a file's contents. */
export function gitBlobSha(content: Buffer | string): string {
  const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  return crypto.createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
}

/** Whether a repo-relative path names a reading list manifest. */
export function isReadingListManifest(relPath: string): boolean {
  const p = relPath.split(path.sep).join("/");
  if (!p.startsWith("research/")) return false;
  const base = p.slice(p.lastIndexOf("/") + 1);
  return !base.startsWith(".") && MANIFEST_NAME.test(base);
}

/** Every manifest under research/, as repo-relative paths with forward slashes, sorted. */
export function findReadingListManifests(repoRoot: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) {
        const rel = path.relative(repoRoot, full).split(path.sep).join("/");
        if (isReadingListManifest(rel)) out.push(rel);
      }
    }
  };
  walk(path.join(repoRoot, "research"));
  return out.sort();
}

export function readSyncState(repoRoot: string): SyncState {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(repoRoot, SYNC_STATE_FILE), "utf8"));
    if (parsed && typeof parsed === "object" && parsed.files && typeof parsed.files === "object") return { files: parsed.files };
  } catch {
    // no state yet: every manifest is new
  }
  return { files: {} };
}

/** The `sync` block of a manifest, validated. Unknown keys are ignored; bad values are refused. */
export function manifestSyncOptions(manifest: unknown): ManifestSyncOptions {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return {};
  const raw = (manifest as { sync?: unknown }).sync;
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("`sync` must be an object");
  const s = raw as Record<string, unknown>;
  const out: ManifestSyncOptions = {};
  const relPath = (v: unknown, key: string) => {
    if (typeof v !== "string" || !v.trim()) throw new Error(`sync.${key} must be a path`);
    const p = v.trim();
    if (path.isAbsolute(p) || p.split(/[\\/]/).includes("..")) throw new Error(`sync.${key} must be a path inside the repository`);
    return p;
  };
  const tag = (v: unknown, key: string) => {
    if (typeof v !== "string" || !TAG_PATTERN.test(v.trim())) throw new Error(`sync.${key} must be a project tag`);
    return v.trim();
  };
  if (s.import_csv !== undefined && s.import_csv !== "") out.import_csv = relPath(s.import_csv, "import_csv");
  if (s.import_label !== undefined) {
    if (typeof s.import_label !== "string" || s.import_label.length > 200) throw new Error("sync.import_label must be text");
    if (s.import_label.trim()) out.import_label = s.import_label.trim();
  }
  if (s.remove_projects !== undefined) {
    const list = Array.isArray(s.remove_projects) ? s.remove_projects : [s.remove_projects];
    const tags = list.map((t) => tag(t, "remove_projects"));
    if (tags.length) out.remove_projects = tags;
  }
  if (s.sync_project !== undefined && s.sync_project !== "") out.sync_project = tag(s.sync_project, "sync_project");
  if (s.update_notes !== undefined) out.update_notes = s.update_notes === true;
  if (s.update_depth !== undefined) out.update_depth = s.update_depth === true;
  if (s.reorder !== undefined) out.reorder = s.reorder === true;
  return out;
}

/** The manifests whose contents differ from what was last applied (or that were never applied). */
export function pendingReadingLists(repoRoot: string, state: SyncState = readSyncState(repoRoot)): PendingManifest[] {
  const pending: PendingManifest[] = [];
  for (const rel of findReadingListManifests(repoRoot)) {
    const buf = fs.readFileSync(path.join(repoRoot, rel));
    const sha = gitBlobSha(buf);
    const prior = state.files[rel];
    if (prior?.sha === sha) continue;
    const entry: PendingManifest = { path: rel, sha, reason: prior ? "changed" : "new", sync: {} };
    try {
      entry.sync = manifestSyncOptions(JSON.parse(buf.toString("utf8")));
      if (entry.sync.import_csv && !fs.existsSync(path.join(repoRoot, entry.sync.import_csv))) {
        throw new Error(`sync.import_csv ${entry.sync.import_csv} does not exist`);
      }
    } catch (err) {
      entry.error = err instanceof Error ? err.message : String(err);
    }
    pending.push(entry);
  }
  return pending;
}

/** Record these manifests, at their current contents, as applied. Returns the new state. */
export function markReadingListsSynced(repoRoot: string, files: string[], now = new Date().toISOString()): SyncState {
  const state = readSyncState(repoRoot);
  for (const f of files) {
    const rel = path.isAbsolute(f) ? path.relative(repoRoot, f).split(path.sep).join("/") : f.split(path.sep).join("/");
    if (!isReadingListManifest(rel)) throw new Error(`${f} is not a reading list manifest under research/`);
    const sha = gitBlobSha(fs.readFileSync(path.join(repoRoot, rel)));
    state.files[rel] = { sha, synced_at: now };
  }
  const sorted: SyncState = { files: Object.fromEntries(Object.entries(state.files).sort(([a], [b]) => a.localeCompare(b))) };
  fs.writeFileSync(path.join(repoRoot, SYNC_STATE_FILE), `${JSON.stringify(sorted, null, 2)}\n`);
  return sorted;
}
