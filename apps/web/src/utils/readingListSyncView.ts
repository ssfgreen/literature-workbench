// Pure helpers for "Sync reading lists" (no imports, so the tests can load them directly).

export interface SyncRun {
  status: string;
  conclusion: string | null;
  created_at: string;
  html_url: string;
}

export interface PendingList {
  path: string;
  reason: "new" | "changed";
}

/** The run a dispatch at `dispatchedAt` started: the latest run, once it was created after the click (GitHub clocks drift a little). */
export function runFor(run: SyncRun | null, dispatchedAt: string): SyncRun | null {
  if (!run) return null;
  return Date.parse(run.created_at) >= Date.parse(dispatchedAt) - 30_000 ? run : null;
}

export function describePending(pending: PendingList[] | null): string {
  if (!pending) return "";
  if (pending.length === 0) return "Every reading list in the repository is synced.";
  const names = pending.map((p) => `${p.path.replace(/^research\//, "")} (${p.reason})`);
  return `Waiting to sync: ${names.join(", ")}`;
}
