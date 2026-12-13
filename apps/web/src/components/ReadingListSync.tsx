import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  describePending,
  loadSyncStatus,
  runFor,
  startSync,
  type ReadingListSyncStatus,
  type SyncRun,
} from "../utils/readingListSync";

// "Sync reading lists": applies every reading list manifest in the corpus repo that is new or changed
// (the corpus repo's reading-list-sync.yml, started with no inputs), then reloads the list.

const POLL_MS = 8000;
const GIVE_UP_MS = 20 * 60 * 1000;

type Phase =
  | { kind: "idle" }
  | { kind: "passcode" }
  | { kind: "running"; since: string; run: SyncRun | null }
  | { kind: "done"; run: SyncRun }
  | { kind: "error"; text: string; link?: string };

export const ReadingListSyncButton: React.FC<{ onSynced: () => void }> = ({ onSynced }) => {
  const [status, setStatus] = useState<ReadingListSyncStatus | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [passcode, setPasscode] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onSyncedRef = useRef(onSynced);
  onSyncedRef.current = onSynced;

  const stopPolling = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };

  const poll = useCallback((since: string) => {
    stopPolling();
    timer.current = setTimeout(async () => {
      const next = await loadSyncStatus();
      setStatus(next);
      const run = runFor(next.run, since);
      if (run && run.status === "completed") {
        if (run.conclusion === "success") {
          setPhase({ kind: "done", run });
          onSyncedRef.current();
        } else {
          setPhase({ kind: "error", text: `The sync run ended: ${run.conclusion ?? "unknown"}.`, link: run.html_url });
        }
        return;
      }
      if (Date.now() - Date.parse(since) > GIVE_UP_MS) {
        setPhase({ kind: "error", text: "The sync has not finished after 20 minutes.", link: run?.html_url || next.workflowUrl });
        return;
      }
      setPhase({ kind: "running", since, run });
      poll(since);
    }, POLL_MS);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void loadSyncStatus().then((s) => {
      if (cancelled) return;
      setStatus(s);
      // A run already under way (started here or on GitHub): follow it.
      if (s.run && s.run.status !== "completed") {
        setPhase({ kind: "running", since: s.run.created_at, run: s.run });
        poll(s.run.created_at);
      }
    });
    return () => {
      cancelled = true;
      stopPolling();
    };
  }, [poll]);

  const start = async (code?: string) => {
    setPhase({ kind: "running", since: new Date().toISOString(), run: null });
    const res = await startSync(code);
    if (res.passcodeRequired) {
      setPhase({ kind: "passcode" });
      return;
    }
    if (!res.ok || !res.dispatchedAt) {
      setPhase({ kind: "error", text: res.error || "The sync could not be started.", link: res.workflowUrl });
      return;
    }
    setPasscode("");
    setPhase({ kind: "running", since: res.dispatchedAt, run: null });
    poll(res.dispatchedAt);
  };

  if (!status || !status.available) return null;

  const pendingCount = status.pending?.length ?? 0;
  const running = phase.kind === "running";
  const label = running ? "↻ Syncing…" : pendingCount > 0 ? `↻ Sync reading lists (${pendingCount} new)` : "↻ Sync reading lists";
  const title = !status.githubConfigured
    ? "This deployment has no GitHub token, so it cannot start a sync."
    : `${describePending(status.pending) || "Apply any reading list in the repository that is new or changed."} Takes a minute or two.`;

  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4 }}>
      <button
        className="pill"
        style={{ background: "#ecfdf5", borderColor: "#6ee7b7", color: "#065f46", fontWeight: 600 }}
        onClick={() => void start()}
        disabled={running || !status.githubConfigured}
        title={title}
      >
        {label}
      </button>
      {phase.kind === "passcode" && (
        <form
          style={{ display: "flex", gap: 6, alignItems: "center" }}
          onSubmit={(e) => {
            e.preventDefault();
            if (passcode.trim()) void start(passcode.trim());
          }}
        >
          <input
            className="search-input"
            style={{ width: 140 }}
            type="password"
            autoFocus
            value={passcode}
            onChange={(e) => setPasscode(e.target.value)}
            placeholder="Sync passcode"
          />
          <button className="pill active" type="submit">
            Sync
          </button>
        </form>
      )}
      {running && (
        <span style={{ fontSize: 11.5, color: "var(--ink-faint)" }}>
          Applying new and changed reading lists. This takes a minute or two.{" "}
          {phase.run?.html_url && (
            <a href={phase.run.html_url} target="_blank" rel="noreferrer">
              Run
            </a>
          )}
        </span>
      )}
      {phase.kind === "done" && (
        <span style={{ fontSize: 11.5, color: "#065f46" }}>
          ✓ Reading lists synced.{" "}
          <a href={phase.run.html_url} target="_blank" rel="noreferrer">
            Run
          </a>
        </span>
      )}
      {phase.kind === "error" && (
        <span style={{ fontSize: 11.5, color: "#b91c1c" }}>
          {phase.text}{" "}
          {phase.link && (
            <a href={phase.link} target="_blank" rel="noreferrer">
              Details
            </a>
          )}
        </span>
      )}
    </div>
  );
};
