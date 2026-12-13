// Client side of "Sync reading lists" (api/_routes/reading-list-sync.js): which reading list manifests
// in the corpus repo are waiting, the latest sync run, and starting one.
import { syncPasscodeHeaders } from "./syncAuth";
import { timeoutSignal } from "./timeoutSignal";
import type { PendingList, SyncRun } from "./readingListSyncView";

export { describePending, runFor } from "./readingListSyncView";
export type { PendingList, SyncRun } from "./readingListSyncView";

export interface ReadingListSyncStatus {
  available: boolean;
  githubConfigured: boolean;
  workflowUrl: string;
  pending: PendingList[] | null;
  run: SyncRun | null;
  error?: string;
}

export interface StartSyncResult {
  ok: boolean;
  passcodeRequired?: boolean;
  dispatchedAt?: string;
  workflowUrl?: string;
  error?: string;
}

const UNAVAILABLE: ReadingListSyncStatus = { available: false, githubConfigured: false, workflowUrl: "", pending: null, run: null };

export async function loadSyncStatus(): Promise<ReadingListSyncStatus> {
  try {
    const res = await fetch("/api/reading-list-sync", { signal: timeoutSignal(20000) });
    const type = res.headers.get("content-type") || "";
    if (!res.ok || !type.includes("json")) return UNAVAILABLE;
    const data = await res.json();
    return {
      available: true,
      githubConfigured: Boolean(data.githubConfigured),
      workflowUrl: data.workflowUrl || "",
      pending: Array.isArray(data.pending) ? data.pending : null,
      run: data.run ?? null,
      error: data.pendingError,
    };
  } catch {
    return UNAVAILABLE;
  }
}

export async function startSync(passcode?: string): Promise<StartSyncResult> {
  try {
    const res = await fetch("/api/reading-list-sync", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...syncPasscodeHeaders(passcode) },
      body: "{}",
      signal: timeoutSignal(20000),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && data.passcodeRequired) return { ok: false, passcodeRequired: true, error: data.error };
    if (!res.ok || !data.ok) return { ok: false, error: data.error || `The sync could not be started (HTTP ${res.status}).`, workflowUrl: data.workflowUrl };
    return { ok: true, dispatchedAt: data.dispatched_at, workflowUrl: data.workflowUrl };
  } catch (err) {
    return { ok: false, error: `The sync could not be started: ${err instanceof Error ? err.message : String(err)}` };
  }
}
