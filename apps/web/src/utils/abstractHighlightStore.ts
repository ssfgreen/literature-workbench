import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { timeoutSignal } from "./timeoutSignal.ts";
import { classifyGet, describeFailure } from "./storeStatus.ts";
import { isSignedOut } from "./signedOut.ts";
import { syncPasscodeHeaders } from "./syncAuth.ts";
import type { AbstractHighlight } from "./abstractHighlights.ts";
import { COLOUR_CLASSES, type ColourClass } from "@lit-workbench/core/highlights";

// Client state for the owner's highlights on abstracts. The rows live in the database behind
// /api/abstract-highlights, so they are the same on every device; where that endpoint does not exist
// (local dev, a static preview, a deployment without database settings) they are kept in this browser.
//
// Like readingListStore.ts it loads once and changes optimistically, sends one request at a time and
// shares the sync passcode. Unlike it, nothing is rolled back: a change that has not been saved stays
// on screen and in localStorage until it is, so a closed tab or a lost connection never loses one.
//
// localStorage holds two things, shared by every tab of this browser and always read before written:
// - PENDING_KEY: changes the database has not confirmed, each with its own uid. A tab removes only the
//   uids it saw confirmed, so one tab never wipes another's queue; a reload adopts whatever is left.
// - LOCAL_KEY: the rows themselves while there is no database (browser mode). When a database is found
//   later they are uploaded and the key is cleared.
// A change the server refuses as invalid (400) is dropped and reported, so it cannot block the rest.

export type HighlightChange = ({ upsert: AbstractHighlight } | { delete: string }) & { uid: string };

export interface AbstractHighlightStore {
  mode: "loading" | "database" | "browser" | "error";
  byPaper: Map<string, AbstractHighlight[]>;
  /** Every row as shown, by id. */
  byId: Map<string, AbstractHighlight>;
  saving: boolean;
  error?: string;
  loadError?: string;
  needPasscode: boolean;
  pendingCount: number;
  forPaper: (paperId: string) => AbstractHighlight[];
  /** A paper is known to have another id now: its highlights show under that, before the server's answer says so. */
  moved: (from: string, to: string) => void;
  save: (h: Omit<AbstractHighlight, "created_at" | "updated_at"> & { created_at?: string }) => void;
  remove: (id: string) => void;
  retry: () => void;
  submitPasscode: (code: string) => void;
  retryLoad: () => void;
}

const LOCAL_KEY = "lit_abstract_highlights_v1";
const PENDING_KEY = "lit_abstract_highlights_pending_v2";
const BATCH = 200;

export function cleanRows(raw: unknown): AbstractHighlight[] {
  if (!Array.isArray(raw)) return [];
  const out: AbstractHighlight[] = [];
  for (const r of raw as Array<Record<string, unknown>>) {
    if (!r || typeof r.id !== "string" || typeof r.paper_id !== "string" || typeof r.quote !== "string") continue;
    if (!COLOUR_CLASSES.has(r.colour as ColourClass)) continue;
    const start = Number(r.start);
    const end = Number(r.end);
    if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start || start < 0) continue;
    out.push({
      id: r.id,
      paper_id: r.paper_id,
      start,
      end,
      quote: r.quote,
      colour: r.colour as AbstractHighlight["colour"],
      ...(typeof r.comment === "string" && r.comment ? { comment: r.comment } : {}),
      ...(typeof r.paper_title === "string" && r.paper_title ? { paper_title: r.paper_title } : {}),
      ...(r.zotero && typeof r.zotero === "object" && typeof (r.zotero as { state?: unknown }).state === "string"
        ? { zotero: r.zotero as AbstractHighlight["zotero"] }
        : {}),
      created_at: typeof r.created_at === "string" ? r.created_at : "",
      updated_at: typeof r.updated_at === "string" ? r.updated_at : "",
    });
  }
  return out;
}

/** The rows once `changes` are applied, in order: the same rules as the server. */
export function applyChanges(rows: AbstractHighlight[], changes: Array<{ upsert: AbstractHighlight } | { delete: string }>): AbstractHighlight[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const c of changes) {
    if ("delete" in c) byId.delete(c.delete);
    else {
      const prev = byId.get(c.upsert.id);
      byId.set(c.upsert.id, { ...c.upsert, created_at: prev?.created_at || c.upsert.created_at });
    }
  }
  return [...byId.values()];
}

/** One POST body for the queued changes: the last change to each id wins. */
export function requestFor(changes: Array<{ upsert: AbstractHighlight } | { delete: string }>): { upsert: Array<Record<string, unknown>>; delete: string[] } {
  const last = new Map<string, { upsert: AbstractHighlight } | { delete: string }>();
  for (const c of changes) {
    const id = "delete" in c ? c.delete : c.upsert.id;
    last.delete(id);
    last.set(id, c);
  }
  const upsert: Array<Record<string, unknown>> = [];
  const del: string[] = [];
  for (const c of last.values()) {
    if ("delete" in c) del.push(c.delete);
    else {
      const { id, paper_id, start, end, quote, colour, comment, paper_title, created_at } = c.upsert;
      upsert.push({ id, paper_id, start, end, quote, colour, comment: comment ?? null, ...(paper_title ? { paper_title } : {}), created_at });
    }
  }
  return { upsert, delete: del };
}

export function cleanPending(raw: unknown): HighlightChange[] {
  if (!Array.isArray(raw)) return [];
  const out: HighlightChange[] = [];
  for (const c of raw as Array<Record<string, unknown>>) {
    if (!c || typeof c.uid !== "string") continue;
    if (typeof c.delete === "string") out.push({ uid: c.uid, delete: c.delete });
    else if (c.upsert) {
      const [h] = cleanRows([c.upsert]);
      if (h) out.push({ uid: c.uid, upsert: h });
    }
  }
  return out;
}

/** Merge a stored queue with this tab's: stored order first, then this tab's changes it lacks, minus `drop`. */
export function mergePending(stored: HighlightChange[], mine: HighlightChange[], drop: Set<string>): HighlightChange[] {
  const seen = new Set<string>();
  const out: HighlightChange[] = [];
  for (const c of [...stored, ...mine]) {
    if (seen.has(c.uid) || drop.has(c.uid)) continue;
    seen.add(c.uid);
    out.push(c);
  }
  return out;
}

/** Rows the server gives back under another paper id than they had: the work has a record of its own now. */
export function movedPapers(before: readonly AbstractHighlight[], after: readonly AbstractHighlight[]): Map<string, string> {
  const was = new Map(before.map((r) => [r.id, r.paper_id]));
  return new Map(after.filter((r) => was.has(r.id) && was.get(r.id) !== r.paper_id).map((r) => [was.get(r.id)!, r.paper_id]));
}

function readJsonKey(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeJsonKey(key: string, value: unknown[]): void {
  try {
    if (value.length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore storage quota errors
  }
}

async function readJson(res: Response): Promise<Record<string, unknown> | null> {
  if (!(res.headers.get("content-type") || "").includes("application/json")) return null;
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

const uid = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
const WHAT = "your abstract highlights";

/** The store for the whole app: call once (in App) and hand it down with AbstractHighlightsContext. */
export function useAbstractHighlightStore(): AbstractHighlightStore {
  const [mode, setMode] = useState<AbstractHighlightStore["mode"]>("loading");
  const [rows, setRows] = useState<AbstractHighlight[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [loadError, setLoadError] = useState<string | undefined>();
  const [needPasscode, setNeedPasscode] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);

  const modeRef = useRef<AbstractHighlightStore["mode"]>("loading");
  const confirmedRef = useRef<AbstractHighlight[]>([]);
  /** Papers that got another id while this page was open: what is open under the old one still finds its highlights. */
  const movedRef = useRef(new Map<string, string>());
  /** This tab's view of the queue (kept in step with PENDING_KEY by syncPending). */
  const pendingRef = useRef<HighlightChange[]>([]);
  const sendingRef = useRef(false);
  /** Set by a failure: nothing is sent on its own again until Retry, the passcode or a new change. */
  const heldRef = useRef(false);
  const needPasscodeRef = useRef(false);
  /** When `update` last ran: showing the page fires both visibilitychange and focus. */
  const updatedAtRef = useRef(0);

  /** Merge this tab's queue with the stored one, dropping `done`, and write it back. */
  const syncPending = useCallback((done: Set<string> = new Set()) => {
    const merged = mergePending(cleanPending(readJsonKey(PENDING_KEY)), pendingRef.current, done);
    pendingRef.current = merged;
    writeJsonKey(PENDING_KEY, merged);
  }, []);

  const noteMove = useCallback((from: string, to: string) => {
    if (from === to || movedRef.current.get(from) === to) return false;
    // One that moves a second time takes those that led to it along.
    for (const [first, then] of movedRef.current) if (then === from) movedRef.current.set(first, to);
    movedRef.current.set(from, to);
    return true;
  }, []);

  /** Takes the server's rows. `sent` are those this answer confirms. */
  const confirm = useCallback((raw: unknown, sent: AbstractHighlight[] = []) => {
    const next = cleanRows(raw);
    for (const [from, to] of movedPapers([...confirmedRef.current, ...sent], next)) {
      noteMove(from, to);
    }
    confirmedRef.current = next;
  }, [noteMove]);

  const refresh = useCallback(() => {
    const base = modeRef.current === "browser" ? cleanRows(readJsonKey(LOCAL_KEY)) : confirmedRef.current;
    setRows(modeRef.current === "browser" ? base : applyChanges(base, pendingRef.current));
    setPendingCount(modeRef.current === "browser" ? 0 : pendingRef.current.length);
  }, []);

  const drain = useCallback(
    async (passcode?: string) => {
      if (sendingRef.current || modeRef.current !== "database") return;
      sendingRef.current = true;
      setSaving(true);
      let one = false;
      const dropped: string[] = [];
      try {
        syncPending();
        while (pendingRef.current.length > 0 && !heldRef.current) {
          const batch = pendingRef.current.slice(0, one ? 1 : BATCH);
          let status = 0;
          let data: Record<string, unknown> | null = null;
          let failure: string | undefined;
          let signedOut = false;
          try {
            const res = await fetch("/api/abstract-highlights", {
              method: "POST",
              headers: { "Content-Type": "application/json", ...syncPasscodeHeaders(passcode) },
              body: JSON.stringify(requestFor(batch)),
              signal: timeoutSignal(20000),
            });
            status = res.status;
            signedOut = isSignedOut(res);
            data = await readJson(res);
            if (!res.ok || !data) failure = String(data?.error ?? `HTTP ${res.status}`);
          } catch (err) {
            failure = err instanceof Error ? err.message : String(err);
          }
          // The sign-in expired: the changes wait here (and in localStorage) for the sign-in banner, and
          // the passcode would not help.
          if (signedOut) {
            heldRef.current = true;
            setError("Highlights not saved: signed out. Sign in again; they are kept on this device until then.");
            break;
          }
          if (status === 401) {
            heldRef.current = true;
            needPasscodeRef.current = true;
            setNeedPasscode(true);
            break;
          }
          if (status === 400 && batch.length > 1) {
            // One change in the batch is invalid: send them one at a time to find it.
            one = true;
            continue;
          }
          if (status === 400) {
            // This change can never be saved: drop it and say so, and go on with the rest.
            dropped.push(failure ?? "refused");
            syncPending(new Set(batch.map((c) => c.uid)));
            refresh();
            continue;
          }
          if (failure) {
            heldRef.current = true;
            setError(`Highlights not saved: ${failure}`);
            break;
          }
          passcode = undefined;
          confirm(
            data?.rows,
            batch.flatMap((c) => ("upsert" in c ? [c.upsert] : []))
          );
          needPasscodeRef.current = false;
          setNeedPasscode(false);
          setError(undefined);
          syncPending(new Set(batch.map((c) => c.uid)));
          refresh();
        }
      } finally {
        sendingRef.current = false;
        setSaving(false);
        if (dropped.length) setError(`${dropped.length === 1 ? "A highlight was" : `${dropped.length} highlights were`} refused and not saved: ${dropped[0]}`);
        refresh();
      }
    },
    [confirm, refresh, syncPending]
  );

  const load = useCallback(async () => {
    modeRef.current = "loading";
    setMode("loading");
    setLoadError(undefined);
    try {
      const res = await fetch("/api/abstract-highlights", { signal: timeoutSignal(20000) });
      const data = await readJson(res);
      const kind = classifyGet(res.status, data);
      if (kind === "unconfigured") {
        modeRef.current = "browser";
        setMode("browser");
        refresh();
        return;
      }
      if (kind === "failed") {
        modeRef.current = "error";
        setMode("error");
        setLoadError(describeFailure(WHAT, String(data?.error ?? `HTTP ${res.status}`), res.status));
        return;
      }
      confirm(data?.rows);
      // Rows made while there was no database: queue every one the server lacks, then forget them.
      const local = cleanRows(readJsonKey(LOCAL_KEY));
      if (local.length) {
        const known = new Set(confirmedRef.current.map((r) => r.id));
        pendingRef.current = [...pendingRef.current, ...local.filter((r) => !known.has(r.id)).map((r) => ({ uid: uid(), upsert: r }))];
        syncPending();
        writeJsonKey(LOCAL_KEY, []);
      }
      syncPending();
      modeRef.current = "database";
      setMode("database");
      refresh();
      if (pendingRef.current.length) void drain();
    } catch (err) {
      modeRef.current = "error";
      setMode("error");
      setLoadError(describeFailure(WHAT, err instanceof Error ? err.message : String(err)));
    }
  }, [confirm, drain, refresh, syncPending]);

  useEffect(() => {
    void load();
  }, [load]);

  /** Take in what changed elsewhere (another device, an edit made in Zotero), without a loading state. */
  const update = useCallback(async () => {
    if (sendingRef.current || Date.now() - updatedAtRef.current < 5000) return;
    updatedAtRef.current = Date.now();
    const before = confirmedRef.current;
    try {
      const res = await fetch("/api/abstract-highlights", { signal: timeoutSignal(20000) });
      const data = await readJson(res);
      if (classifyGet(res.status, data) !== "ok") return;
      // Something was saved meanwhile: its answer is newer than this one.
      if (sendingRef.current || confirmedRef.current !== before || modeRef.current !== "database") return;
      confirm(data?.rows);
      refresh();
    } catch {
      // What is shown stays; the next time the page is shown tries again.
    }
  }, [confirm, refresh]);

  const push = useCallback(
    (change: { upsert: AbstractHighlight } | { delete: string }) => {
      if (modeRef.current === "loading" || modeRef.current === "error") return;
      if (modeRef.current === "browser") {
        writeJsonKey(LOCAL_KEY, applyChanges(cleanRows(readJsonKey(LOCAL_KEY)), [change]));
        refresh();
        return;
      }
      pendingRef.current = [...pendingRef.current, { ...change, uid: uid() }];
      syncPending();
      // A new change is also a retry of what failed before it, unless a passcode is still needed.
      if (!needPasscodeRef.current) heldRef.current = false;
      refresh();
      void drain();
    },
    [drain, refresh, syncPending]
  );

  const moved = useCallback(
    (from: string, to: string) => {
      if (!noteMove(from, to)) return;
      refresh();
      // Asking for them is what moves them in the database, before another is made over one of them.
      updatedAtRef.current = 0;
      if (modeRef.current === "database") void update();
    },
    [noteMove, refresh, update]
  );

  const save = useCallback<AbstractHighlightStore["save"]>(
    (h) => {
      const now = new Date().toISOString();
      const { zotero: _z, ...rest } = h as typeof h & { zotero?: unknown };
      // A change goes to Zotero at the next Zotero sync (the server says so too once it has it).
      push({ upsert: { ...rest, ...(modeRef.current === "database" ? { zotero: { state: "pending" as const } } : {}), created_at: h.created_at || now, updated_at: now } });
    },
    [push]
  );
  const remove = useCallback((id: string) => push({ delete: id }), [push]);
  const retry = useCallback(() => {
    heldRef.current = false;
    setError(undefined);
    void drain();
  }, [drain]);
  const submitPasscode = useCallback(
    (code: string) => {
      heldRef.current = false;
      void drain(code);
    },
    [drain]
  );
  const retryLoad = useCallback(() => void load(), [load]);

  // Back online or shown again: load again after a failed load, or send what is waiting.
  // Another tab changed the stored rows or queue: show them.
  useEffect(() => {
    const again = () => {
      if (document.visibilityState !== "visible") return;
      if (modeRef.current === "error") void load();
      else if (modeRef.current === "database" && !needPasscodeRef.current) {
        syncPending();
        refresh();
        if (pendingRef.current.length) {
          heldRef.current = false;
          void drain();
        } else void update();
      }
    };
    const stored = (e: StorageEvent) => {
      if (e.key !== LOCAL_KEY && e.key !== PENDING_KEY) return;
      if (modeRef.current === "database" && e.key === PENDING_KEY && !sendingRef.current) {
        pendingRef.current = cleanPending(readJsonKey(PENDING_KEY));
      }
      refresh();
    };
    window.addEventListener("online", again);
    window.addEventListener("focus", again);
    document.addEventListener("visibilitychange", again);
    window.addEventListener("storage", stored);
    return () => {
      window.removeEventListener("online", again);
      window.removeEventListener("focus", again);
      document.removeEventListener("visibilitychange", again);
      window.removeEventListener("storage", stored);
    };
  }, [drain, load, refresh, syncPending, update]);

  const { byPaper, byId } = useMemo(() => {
    const m = new Map<string, AbstractHighlight[]>();
    for (const r of rows) {
      const id = movedRef.current.get(r.paper_id) ?? r.paper_id;
      const list = m.get(id);
      if (list) list.push(r);
      else m.set(id, [r]);
    }
    return { byPaper: m, byId: new Map(rows.map((r) => [r.id, r])) };
  }, [rows]);

  const forPaper = useCallback((id: string) => byPaper.get(movedRef.current.get(id) ?? id) ?? EMPTY, [byPaper]);

  return useMemo(
    () => ({ mode, byPaper, byId, saving, error, loadError, needPasscode, pendingCount, forPaper, moved, save, remove, retry, submitPasscode, retryLoad }),
    [mode, byPaper, byId, saving, error, loadError, needPasscode, pendingCount, forPaper, moved, save, remove, retry, submitPasscode, retryLoad]
  );
}

const EMPTY: AbstractHighlight[] = [];

/** Null outside the provider: an abstract then renders as plain text. */
export const AbstractHighlightsContext = createContext<AbstractHighlightStore | null>(null);

export function useAbstractHighlights(): AbstractHighlightStore | null {
  return useContext(AbstractHighlightsContext);
}
