// "AI highlights" on a paper's page: ask an agent to pick the paper's key passages (/api/focus-request),
// follow the reading while it is made, and open the full text when they are there. The request is a row in
// the database, so it carries on with the page closed and shows the same on every device.
import React, { useCallback, useEffect, useRef, useState } from "react";
import type { PaperNode } from "../types";
import { refreshFocusPaper, useFocusIndex } from "../utils/focusReadingStore";
import { focusRequestView, isBusy, type FocusRequestStatus } from "../utils/focusRequestView";
import { isLiveDataSource } from "../utils/dataSource";
import { getJson } from "../utils/jobs";
import { syncPasscodeHeaders } from "../utils/syncAuth";
import { timeoutSignal } from "../utils/timeoutSignal";
import { RefreshIcon } from "./ActionIcons";

const POLL_MS = 5000;

export const FocusRequestRow: React.FC<{ paper: PaperNode; onOpenReader?: () => void }> = ({ paper, onOpenReader }) => {
  const index = useFocusIndex();
  const kept = index.papers.get(paper.id)?.kept;
  const [status, setStatus] = useState<FocusRequestStatus | null>(null);
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [asksPasscode, setAsksPasscode] = useState(false);
  const [passcode, setPasscode] = useState("");
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => void (alive.current = false);
  }, []);

  const load = useCallback(async () => {
    const next = await getJson<FocusRequestStatus>(`/api/focus-request?paper_id=${encodeURIComponent(paper.id)}`);
    // No answer (a phone between networks): keep what is shown, the next poll asks again.
    if (alive.current && next) setStatus(next);
  }, [paper.id]);

  const wanted = isLiveDataSource() && index.state !== "loading" && !kept;
  useEffect(() => {
    if (wanted) void load();
  }, [wanted, load]);

  const busy = isBusy(status?.job);
  useEffect(() => {
    if (!busy || kept) return;
    const timer = setInterval(() => void load(), POLL_MS);
    // A phone stops timers while the page is in the background, so ask as soon as it is looked at again.
    const seen = () => document.visibilityState === "visible" && void load();
    document.addEventListener("visibilitychange", seen);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", seen);
    };
  }, [busy, kept, load]);

  const finished = status?.job?.status === "succeeded" ? status.job.id : null;
  const [looked, setLooked] = useState<string | null>(null);
  const opening = !!finished && !kept && looked !== finished;
  useEffect(() => {
    if (!opening) return;
    // Until the list has been read: the first try can fall between two networks.
    const look = async () => {
      if ((await refreshFocusPaper(paper.id)) && alive.current) setLooked(finished);
    };
    void look();
    const timer = setInterval(() => void look(), POLL_MS);
    return () => clearInterval(timer);
  }, [opening, finished, paper.id]);

  const send = async (code?: string) => {
    setSending(true);
    setProblem(null);
    try {
      const res = await fetch("/api/focus-request", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...syncPasscodeHeaders(code) },
        body: JSON.stringify({ paper_id: paper.id }),
        signal: timeoutSignal(20000),
      });
      const data = await res.json().catch(() => null);
      if (!alive.current) return;
      if (res.status === 401 && data?.passcodeRequired) {
        setAsksPasscode(true);
        if (code) setProblem("That passcode was not accepted.");
        return;
      }
      setAsksPasscode(false);
      setPasscode("");
      if (data?.job) setStatus((s) => (s ? { ...s, job: data.job } : s));
      // Made since this page was opened, perhaps on another device: show them instead.
      if (res.status === 409) await refreshFocusPaper(paper.id);
      if (!res.ok) setProblem(data?.error || `The request was not accepted (HTTP ${res.status}).`);
    } catch {
      if (alive.current) setProblem("The request could not be sent. Check your connection and try again.");
    } finally {
      if (alive.current) setSending(false);
    }
  };

  const view = focusRequestView(kept, status, !!paper.zotero_pdf_key, opening);
  if (view.kind === "hidden") return null;
  const said = problem ?? (view.kind === "ask" ? view.problem : undefined);
  return (
    <div className="pp-actions-row" role="group" aria-labelledby={`pp-act-focus-${paper.id}`} data-focus-request={view.kind}>
      <span className="pp-actions-label" id={`pp-act-focus-${paper.id}`}>
        AI highlights
      </span>
      {view.kind === "ready" && onOpenReader && (
        <button type="button" className="pill" style={{ fontWeight: 600, color: "var(--ink)" }} onClick={onOpenReader}>
          Read with {view.kept} AI highlights
        </button>
      )}
      {view.kind === "ask" && !asksPasscode && (
        <button
          type="button"
          className="pill"
          style={{ fontWeight: 600, color: "var(--ink)" }}
          disabled={sending}
          onClick={() => void send()}
          title="An AI model picks the key passages in the full text: headings, claims, definitions and citations. An agent draft, never mixed with your own highlights."
        >
          {sending ? "Requesting…" : view.label}
        </button>
      )}
      {view.kind === "ask" && asksPasscode && (
        <form
          style={{ display: "flex", gap: 6, alignItems: "center" }}
          onSubmit={(e) => {
            e.preventDefault();
            if (passcode.trim()) void send(passcode.trim());
          }}
        >
          {/* 16px: an iPhone zooms the page in on a smaller field. */}
          <input
            className="search-input"
            style={{ width: 150, fontSize: 16 }}
            type="password"
            autoFocus
            aria-label="Sync passcode"
            placeholder="Sync passcode"
            value={passcode}
            onChange={(e) => setPasscode(e.target.value)}
          />
          <button type="submit" className="pill active" disabled={sending}>
            Request
          </button>
        </form>
      )}
      <span className="pp-actions-hint" aria-live="polite">
        {view.kind === "busy" && (
          <>
            <RefreshIcon spinning /> {view.text} This takes a few minutes, and you can close the page.
          </>
        )}
        {(view.kind === "no_text" || view.kind === "opening") && view.text}
        {view.kind === "ask" && said && <span style={{ color: "var(--danger)", overflowWrap: "anywhere" }}>{said}</span>}
      </span>
    </div>
  );
};
