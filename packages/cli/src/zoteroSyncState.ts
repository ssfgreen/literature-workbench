// The Zotero sync watermark: the library version `lit zotero sync` last read up to.
//
// It is kept in two places. The file `data/.api_cache/zotero_sync_state.json` is what `lit zotero
// sync` reads and writes. The database row `meta.zotero_sync_state` (the same JSON) is what lets a
// fresh machine (a GitHub Actions run) carry on from where the last sync stopped: `lit db pull`
// replaces the file with the row (or removes it when there is no row), and `lit db push` writes the
// file back to the row, never lowering the version that is already there, and only when every row
// of the push landed. Without TURSO_DATABASE_URL only the file is used.
//
// The site's /api/zotero-resync reads the same row (literature-review/api/zotero-resync.js) and
// documents when it may advance it.
import fs from "node:fs";
import path from "node:path";
import { PATHS, ensureDir } from "./config.ts";

export interface ZoteroSyncState {
  userId: string;
  libraryVersion: number;
  syncedAt: string;
}

/** Key of the watermark row in the database's `meta` table. */
export const ZOTERO_SYNC_STATE_KEY = "zotero_sync_state";

export const ZOTERO_SYNC_STATE_PATH = path.join(PATHS.apiCacheDir, "zotero_sync_state.json");

/** The watermark in `text`, or null when it is missing, not JSON or incomplete. */
export function parseZoteroSyncState(text: string | null | undefined): ZoteroSyncState | null {
  if (!text) return null;
  try {
    const v = JSON.parse(text) as Partial<ZoteroSyncState>;
    if (typeof v.userId !== "string" || !v.userId) return null;
    const libraryVersion = Number(v.libraryVersion);
    if (!Number.isFinite(libraryVersion) || libraryVersion <= 0) return null;
    return { userId: v.userId, libraryVersion, syncedAt: typeof v.syncedAt === "string" ? v.syncedAt : "" };
  } catch {
    return null;
  }
}

export function readZoteroSyncState(): ZoteroSyncState | null {
  if (!fs.existsSync(ZOTERO_SYNC_STATE_PATH)) return null;
  return parseZoteroSyncState(fs.readFileSync(ZOTERO_SYNC_STATE_PATH, "utf8"));
}

export function writeZoteroSyncState(state: ZoteroSyncState): void {
  ensureDir(PATHS.apiCacheDir);
  fs.writeFileSync(ZOTERO_SYNC_STATE_PATH, JSON.stringify(state, null, 2), "utf8");
}

/** Remove the local watermark file (a `lit db pull` from a database that has none). */
export function clearZoteroSyncState(): void {
  fs.rmSync(ZOTERO_SYNC_STATE_PATH, { force: true });
}

/** True when `next` may replace `current`: a different library, or a version no lower than the current one. */
export function advancesZoteroSyncState(current: ZoteroSyncState | null, next: ZoteroSyncState): boolean {
  return !current || current.userId !== next.userId || next.libraryVersion >= current.libraryVersion;
}

// ---------------------------------------------------------------------------------------------
// The annotation watermark: the library version up to which `lit zotero sync` has copied the owner's
// annotations and child notes (zoteroReading.ts). It has the same shape as the item watermark but is
// kept apart from it (`meta.zotero_annotation_state`, file data/.api_cache/zotero_annotation_state.json)
// because /api/zotero-resync advances the item watermark by itself, after reading only top level items
// and attachments: an annotation edited in that range would otherwise be skipped for good. Only the
// CLI advances this one. It travels with `lit db pull` / `lit db push` exactly like the item watermark.
// No annotation watermark means the annotation tables have never been filled: an incremental sync then
// leaves them (and read depth) alone until `lit zotero sync --annotations-backfill` has run once.
// ---------------------------------------------------------------------------------------------

export const ZOTERO_ANNOTATION_STATE_KEY = "zotero_annotation_state";

export const ZOTERO_ANNOTATION_STATE_PATH = path.join(PATHS.apiCacheDir, "zotero_annotation_state.json");

export function readZoteroAnnotationState(): ZoteroSyncState | null {
  if (!fs.existsSync(ZOTERO_ANNOTATION_STATE_PATH)) return null;
  return parseZoteroSyncState(fs.readFileSync(ZOTERO_ANNOTATION_STATE_PATH, "utf8"));
}

export function writeZoteroAnnotationState(state: ZoteroSyncState): void {
  ensureDir(PATHS.apiCacheDir);
  fs.writeFileSync(ZOTERO_ANNOTATION_STATE_PATH, JSON.stringify(state, null, 2), "utf8");
}

export function clearZoteroAnnotationState(): void {
  fs.rmSync(ZOTERO_ANNOTATION_STATE_PATH, { force: true });
}
