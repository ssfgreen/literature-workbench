import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { timeoutSignal } from "./timeoutSignal.ts";
import { classifyGet, describeFailure } from "./storeStatus.ts";
import { isSignedOut } from "./signedOut.ts";
import { syncPasscodeHeaders } from "./syncAuth.ts";

// Client state for the owner's own notes, reading status and priority override on the works of a project.
// The rows live in the database behind /api/projects (table project_entry_state), so they are the
// same on every device. Where that endpoint does not exist (local dev, a static preview, a deployment
// without database settings) they are kept in this browser instead.
//
// It follows readingListStore.ts (load once, optimistic changes, an ordered queue sent one request at
// a time, the shared passcode), with four differences that protect note text:
// 1. Notes are never rolled back. A failed save reverts status and priority, but the note stays on
//    screen, marked "unsaved", until it is sent again (the next edit, retryNotes, the passcode, or
//    on its own after the next successful save and on load).
// 2. Every change to a note is also kept as a draft in localStorage until the server confirms it, so
//    a closed tab or a reload restores it.
// 3. A note is sent AUTOSAVE_MS after the last keystroke, or at once by flushNotes (blur, moving to
//    another work, leaving the Read view), on visibilitychange to hidden, and on pagehide (keepalive).
// 4. Notes are compare and set on notes_rev. When another device wrote first the note is in conflict:
//    the editor keeps the owner's text until keepMine or takeTheirs is called.

export type ProjectStatus = "to_read" | "reading" | "done";
/** As in projectTypes.ts; declared here so the store does not depend on the seed's types. */
export type ProjectPriority = "key" | "full" | "skim" | "cite" | "aside";

export interface ProjectEntryState {
  entry_id: string;
  status?: ProjectStatus;
  /** An override of the list's priority; absent means "as the list says". */
  priority?: ProjectPriority;
  notes?: string;
  notes_rev: number;
  updated_at: string;
  /** When the note itself last changed, where the database knows. */
  notes_updated_at?: string;
}

/** A note typed in this browser that the server has not confirmed yet. */
export interface NoteDraft {
  text: string;
  /** The notes_rev the text was typed against. */
  base_rev: number;
  saved_at: string;
}

export interface NoteConflict {
  /** The server's current text ("" when the other device cleared it) and its revision. */
  theirs: string;
  theirs_rev: number;
}

/** One change, as the viewer makes it. */
export type ProjectOp =
  | { type: "status"; id: string; status: ProjectStatus | null }
  | { type: "priority"; id: string; priority: ProjectPriority | null }
  | { type: "notes"; id: string; notes: string; base_rev: number };

/** One item of an /api/projects update list. */
export interface ProjectUpdate {
  entry_id: string;
  status?: ProjectStatus | null;
  priority?: ProjectPriority | null;
  notes?: string;
  base_rev?: number;
}

export interface ProjectRequest {
  update: ProjectUpdate[];
}

/**
 * Where an entry's note stands, for the save line:
 * - "none": no notes and nothing typed;
 * - "saved": the server holds what is on screen (`at` is its updated_at);
 * - "browser": browser mode, kept in this browser only;
 * - "typing": changed, waiting for the autosave pause;
 * - "saving": queued or on its way;
 * - "unsaved": a draft the server does not hold and nothing is sending it ("Not saved · Retry");
 * - "conflict": another device changed the notes; see `conflict`;
 * - "loading": the store has not loaded yet.
 */
export type NoteSaveState =
  | { kind: "none" | "browser" | "typing" | "saving" | "unsaved" | "loading" }
  | { kind: "saved"; at: string }
  | { kind: "conflict"; conflict: NoteConflict };

export interface ProjectState {
  projectId: string;
  /** "database": saved for every device. "browser": kept in this browser only. */
  mode: "loading" | "database" | "browser" | "error";
  /** Rows as shown: the confirmed rows with changes in flight on top and unsent note drafts in place. */
  rows: Map<string, ProjectEntryState>;
  /** True while a change is on its way to the database. */
  saving: boolean;
  /** The last status or priority change failed and was reverted (note text is kept: see noteState). */
  error?: string;
  /** Set when the deployment has a database that could not be reached: editing is disabled. */
  loadError?: string;
  /** The last change was refused for want of the sync passcode and waits for it. */
  needPasscode: boolean;
  /** The server asks for a passcode before any write. */
  passcodeRequired: boolean;
  /** Entries with a draft the server does not hold yet (unsent, unsaved or in conflict). */
  unsavedIds: string[];
  /** Entries whose note failed to save and that nothing is sending now (noteState "unsaved"). */
  failedIds: string[];
  /** The note text to show in the editor: the draft when there is one, else the saved text. */
  notesFor: (id: string) => string;
  noteState: (id: string) => NoteSaveState;
  conflictFor: (id: string) => NoteConflict | undefined;
  /** Call on every keystroke: keeps a draft and sends AUTOSAVE_MS after the last call. */
  setNotes: (id: string, text: string) => void;
  /** Send at once: one entry, or every waiting note when no id is given. */
  flushNotes: (id?: string) => void;
  /** Send an unsaved note again ("Retry"): one entry, or every unsaved note. */
  retryNotes: (id?: string) => void;
  /** Conflict: send this browser's text over the server's current revision. */
  keepMine: (id: string) => void;
  /** Conflict: replace the editor text with the server's. Copies the local text to the clipboard first
   *  (and keeps it in localStorage); resolves to whether the clipboard copy worked. */
  takeTheirs: (id: string) => Promise<boolean>;
  setStatus: (id: string, status: ProjectStatus | null) => void;
  setPriority: (id: string, priority: ProjectPriority | null) => void;
  submitPasscode: (code: string) => void;
  dismissError: () => void;
  retryLoad: () => void;
}

export const AUTOSAVE_MS = 1000;
export const MAX_NOTES = 20000;
const STATE_PREFIX = "lit_project_state_v1:";
const DRAFT_PREFIX = "lit_project_draft_v1:";
const DISCARDED_PREFIX = "lit_project_discarded_v1:";
const ENDPOINT = "/api/projects";
const STATUSES = new Set<string>(["to_read", "reading", "done"]);
const PRIORITIES = new Set<string>(["key", "full", "skim", "cite", "aside"]);

// ---------------------------------------------------------------------------------------------
// Pure parts (unit tested)

export function cleanRows(raw: unknown): ProjectEntryState[] {
  if (!Array.isArray(raw)) return [];
  const out: ProjectEntryState[] = [];
  for (const r of raw as Array<Record<string, unknown>>) {
    if (!r || typeof r.entry_id !== "string") continue;
    out.push({
      entry_id: r.entry_id,
      ...(typeof r.status === "string" && STATUSES.has(r.status) ? { status: r.status as ProjectStatus } : {}),
      ...(typeof r.priority === "string" && PRIORITIES.has(r.priority) ? { priority: r.priority as ProjectPriority } : {}),
      ...(typeof r.notes === "string" && r.notes ? { notes: r.notes } : {}),
      notes_rev: Number.isInteger(Number(r.notes_rev)) ? Number(r.notes_rev) : 0,
      updated_at: typeof r.updated_at === "string" ? r.updated_at : "",
      ...(typeof r.notes_updated_at === "string" ? { notes_updated_at: r.notes_updated_at } : {}),
    });
  }
  return out.sort((a, b) => a.entry_id.localeCompare(b.entry_id));
}

/** The request body that carries out `op` on `rows`; null when it changes nothing. */
export function requestFor(rows: ProjectEntryState[], op: ProjectOp): ProjectRequest | null {
  const row = rows.find((r) => r.entry_id === op.id);
  if (op.type === "status") {
    return (row?.status ?? null) === op.status ? null : { update: [{ entry_id: op.id, status: op.status }] };
  }
  if (op.type === "priority") {
    return (row?.priority ?? null) === op.priority ? null : { update: [{ entry_id: op.id, priority: op.priority }] };
  }
  if ((row?.notes ?? "") === op.notes && (row?.notes_rev ?? 0) === op.base_rev) return null;
  return { update: [{ entry_id: op.id, notes: op.notes, base_rev: op.base_rev }] };
}

/**
 * What the rows look like once `body` has been carried out, by the server's rules: status and
 * priority are last write wins (null clears), notes only apply at the revision they were typed
 * against and otherwise are listed in `conflicts`.
 */
export function applyRequest(
  rows: ProjectEntryState[],
  body: ProjectRequest,
  now: string
): { rows: ProjectEntryState[]; conflicts: string[] } {
  const byId = new Map(rows.map((r) => [r.entry_id, { ...r }]));
  const conflicts: string[] = [];
  for (const u of body.update) {
    let row = byId.get(u.entry_id);
    if (u.status !== undefined || u.priority !== undefined) {
      if (!row) {
        row = { entry_id: u.entry_id, notes_rev: 0, updated_at: now };
        byId.set(u.entry_id, row);
      }
      if (u.status !== undefined) {
        if (u.status === null) delete row.status;
        else row.status = u.status;
      }
      if (u.priority !== undefined) {
        if (u.priority === null) delete row.priority;
        else row.priority = u.priority;
      }
      row.updated_at = now;
    }
    if (u.notes !== undefined) {
      const base = u.base_rev ?? -1;
      if ((row?.notes_rev ?? 0) !== base || (!row && base !== 0)) {
        conflicts.push(u.entry_id);
        continue;
      }
      if (!row) {
        row = { entry_id: u.entry_id, notes_rev: 0, updated_at: now };
        byId.set(u.entry_id, row);
      }
      if (u.notes) Object.assign(row, { notes: u.notes, notes_updated_at: now });
      else {
        delete row.notes;
        delete row.notes_updated_at;
      }
      row.notes_rev += 1;
      row.updated_at = now;
    }
  }
  return { rows: [...byId.values()].sort((a, b) => a.entry_id.localeCompare(b.entry_id)), conflicts };
}

/**
 * Drop superseded note updates: when a later queued update writes the same entry's notes, the
 * earlier note write is removed (an update left with nothing else in it goes). Order is kept.
 */
export function collapseQueue(queue: ProjectUpdate[]): ProjectUpdate[] {
  const lastNote = new Map<string, number>();
  queue.forEach((u, i) => {
    if (u.notes !== undefined) lastNote.set(u.entry_id, i);
  });
  const out: ProjectUpdate[] = [];
  queue.forEach((u, i) => {
    if (u.notes === undefined || lastNote.get(u.entry_id) === i) {
      out.push(u);
      return;
    }
    const { notes: _notes, base_rev: _base, ...rest } = u;
    if (rest.status !== undefined || rest.priority !== undefined) out.push(rest);
  });
  return out;
}

export interface Reconciled {
  /** The confirmed rows with each live draft's text in place of the saved notes. */
  rows: ProjectEntryState[];
  /** Drafts the server does not hold, typed against its current revision: to send. */
  unsaved: string[];
  /** Drafts typed against an older revision whose text differs from the server's. */
  conflicts: Record<string, NoteConflict>;
  /** Drafts the server already holds word for word: to delete. */
  settled: string[];
}

/**
 * Lay this browser's drafts over what the server confirmed. With `compare` false (the server's rows
 * could not be loaded, so there is nothing to compare with) every draft is shown as unsaved: none is
 * settled and none is in conflict. A draft is never dropped unless the
 * server holds the same text; a draft typed against another revision, with different text, is a conflict.
 */
export function reconcile(confirmed: ProjectEntryState[], drafts: Record<string, NoteDraft>, compare = true): Reconciled {
  const byId = new Map(confirmed.map((r) => [r.entry_id, { ...r }]));
  const unsaved: string[] = [];
  const conflicts: Record<string, NoteConflict> = {};
  const settled: string[] = [];
  for (const [id, draft] of Object.entries(drafts)) {
    const row = byId.get(id);
    const theirs = row?.notes ?? "";
    const rev = row?.notes_rev ?? 0;
    if (compare && theirs === draft.text) {
      settled.push(id);
      continue;
    }
    // Any other revision than the draft's base means the server's text moved under it.
    if (compare && rev !== draft.base_rev) conflicts[id] = { theirs, theirs_rev: rev };
    else unsaved.push(id);
    const shown = row ?? { entry_id: id, notes_rev: rev, updated_at: draft.saved_at };
    if (draft.text) shown.notes = draft.text;
    else delete shown.notes;
    byId.set(id, shown);
  }
  return {
    rows: [...byId.values()].sort((a, b) => a.entry_id.localeCompare(b.entry_id)),
    unsaved: unsaved.sort(),
    conflicts,
    settled: settled.sort(),
  };
}

/**
 * The drafts to send again without being asked: those the server does not hold and that are not in
 * conflict, leaving out any in `skip` (waiting for the autosave pause, already queued, or already
 * sent once in this round, so a save the server keeps answering differently cannot loop).
 */
export function resendable(confirmed: ProjectEntryState[], drafts: Record<string, NoteDraft>, skip: (id: string) => boolean): string[] {
  return reconcile(confirmed, drafts).unsaved.filter((id) => !skip(id));
}

// ---------------------------------------------------------------------------------------------
// Browser storage

function readLocalRows(projectId: string): ProjectEntryState[] {
  try {
    return cleanRows(JSON.parse(localStorage.getItem(STATE_PREFIX + projectId) || "[]"));
  } catch {
    return [];
  }
}

function writeLocalRows(projectId: string, rows: ProjectEntryState[]): void {
  try {
    localStorage.setItem(STATE_PREFIX + projectId, JSON.stringify(rows));
  } catch {
    // ignore storage quota errors
  }
}

export function draftKey(projectId: string, entryId: string): string {
  return `${DRAFT_PREFIX}${projectId}:${entryId}`;
}

function readDrafts(projectId: string): Record<string, NoteDraft> {
  const out: Record<string, NoteDraft> = {};
  try {
    const prefix = draftKey(projectId, "");
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(prefix)) continue;
      const d = JSON.parse(localStorage.getItem(key) || "null") as NoteDraft | null;
      if (d && typeof d.text === "string" && Number.isInteger(d.base_rev)) {
        out[key.slice(prefix.length)] = { text: d.text, base_rev: d.base_rev, saved_at: String(d.saved_at ?? "") };
      }
    }
  } catch {
    // storage unavailable: no drafts
  }
  return out;
}

function writeDraft(projectId: string, entryId: string, draft: NoteDraft | null): void {
  try {
    if (draft) localStorage.setItem(draftKey(projectId, entryId), JSON.stringify(draft));
    else localStorage.removeItem(draftKey(projectId, entryId));
  } catch {
    // ignore storage quota errors: the draft is still held in memory
  }
}

// ---------------------------------------------------------------------------------------------
// Network

async function readJson(res: Response): Promise<Record<string, unknown> | null> {
  if (!(res.headers.get("content-type") || "").includes("application/json")) return null;
  return (await res.json()) as Record<string, unknown>;
}

export async function loadProjectState(projectId: string): Promise<{
  available: boolean;
  failed?: boolean;
  rows: ProjectEntryState[];
  passcodeRequired?: boolean;
  error?: string;
}> {
  try {
    const res = await fetch(`${ENDPOINT}?project=${encodeURIComponent(projectId)}`, { signal: timeoutSignal(20000) });
    const data = await readJson(res);
    const kind = classifyGet(res.status, data);
    if (kind === "unconfigured") return { available: false, rows: [] };
    if (kind === "failed") {
      return { available: false, failed: true, rows: [], error: describeFailure("your notes", String(data?.error ?? `HTTP ${res.status}`), res.status) };
    }
    return { available: true, rows: cleanRows(data?.rows), passcodeRequired: Boolean(data?.passcodeRequired) };
  } catch (err) {
    return { available: false, failed: true, rows: [], error: describeFailure("your notes", err instanceof Error ? err.message : String(err)) };
  }
}

export async function postProjectState(
  projectId: string,
  body: ProjectRequest,
  passcodeOverride?: string,
  keepalive = false
): Promise<{ ok: boolean; passcodeRequired?: boolean; rows?: ProjectEntryState[]; conflicts?: string[]; error?: string }> {
  try {
    const res = await fetch(ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...syncPasscodeHeaders(passcodeOverride) },
      body: JSON.stringify({ project: projectId, ...body }),
      ...(keepalive ? { keepalive: true } : {}),
    });
    const data = await readJson(res);
    if (isSignedOut(res)) return { ok: false, error: "Signed out: sign in again to save your notes. They are kept on this device until then." };
    if (res.status === 401) return { ok: false, passcodeRequired: true, error: "Passcode needed to save your notes." };
    if (!res.ok || !data) return { ok: false, error: String(data?.error ?? `Save failed (HTTP ${res.status})`) };
    const conflicts = Array.isArray(data.conflicts) ? data.conflicts.filter((c): c is string => typeof c === "string") : [];
    return { ok: true, rows: cleanRows(data.rows), conflicts };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// The hook

/**
 * the owner's state for one project. Loaded once per project id; status and priority change optimistically
 * and revert on a failed save; note text is held as a draft until the server confirms it.
 */
export function useProjectState(projectId: string): ProjectState {
  const [mode, setMode] = useState<ProjectState["mode"]>("loading");
  const [error, setError] = useState<string | undefined>();
  const [loadError, setLoadError] = useState<string | undefined>();
  const [needPasscode, setNeedPasscode] = useState(false);
  const [passcodeRequired, setPasscodeRequired] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  /** Bumped whenever a ref below changes, so the component renders the new state. */
  const [version, setVersion] = useState(0);
  const bump = () => setVersion((v) => v + 1);

  const modeRef = useRef<ProjectState["mode"]>("loading");
  /** What the database last confirmed (or, in browser mode, what this browser holds). */
  const confirmedRef = useRef<ProjectEntryState[]>([]);
  /** Note text the server has not confirmed, by entry. Mirrored in localStorage. */
  const draftsRef = useRef<Record<string, NoteDraft>>({});
  /** Updates waiting to be sent, oldest first; the head is the one in flight while sending. */
  const queueRef = useRef<ProjectUpdate[]>([]);
  const sendingRef = useRef(false);
  /** Status and priority changes refused for want of a passcode, kept so they can be sent again.
   *  (Refused notes need no record: their drafts are sent again with the passcode.) */
  const refusedRef = useRef<ProjectUpdate[]>([]);
  /** Whether `error` came from a note (cleared once a note saves) or a status or priority change. */
  const errorFromNoteRef = useRef(false);
  /** Autosave timers, by entry. */
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const projectRef = useRef(projectId);
  projectRef.current = projectId;

  const setDraft = (id: string, draft: NoteDraft | null) => {
    if (draft) draftsRef.current = { ...draftsRef.current, [id]: draft };
    else {
      const { [id]: _gone, ...rest } = draftsRef.current;
      draftsRef.current = rest;
    }
    writeDraft(projectRef.current, id, draft);
  };

  /** Delete drafts the server now holds word for word. */
  const settleDrafts = () => {
    for (const id of reconcile(confirmedRef.current, draftsRef.current).settled) setDraft(id, null);
  };

  const confirmedRow = (id: string) => confirmedRef.current.find((r) => r.entry_id === id);

  const drain = useCallback(async (passcode?: string) => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    bump();
    const project = projectRef.current;
    /** Notes resent without being asked in this round: each at most once. */
    const resent = new Set<string>();
    let failed = false;
    for (;;) {
      if (queueRef.current.length === 0) {
        // Everything went: notes that failed earlier (or were restored on load) go again too.
        if (failed || modeRef.current !== "database") break;
        const again = resendable(confirmedRef.current, draftsRef.current, (id) => resent.has(id) || timersRef.current.has(id));
        if (again.length === 0) break;
        for (const id of again) {
          resent.add(id);
          const d = draftsRef.current[id];
          queueRef.current.push({ entry_id: id, notes: d.text, base_rev: d.base_rev });
        }
      }
      queueRef.current = collapseQueue(queueRef.current);
      let item = queueRef.current[0];
      if (item.notes !== undefined) {
        // A note goes with the newest text and the revision it was typed against, read now.
        const draft = draftsRef.current[item.entry_id];
        if (!draft) {
          queueRef.current.shift();
          continue;
        }
        item = { ...item, notes: draft.text, base_rev: draft.base_rev };
        queueRef.current[0] = item;
      }
      const result = await postProjectState(project, { update: [item] }, passcode);
      if (project !== projectRef.current) break;
      if (!result.ok) {
        // Status and priority go back to the last confirmed values; note drafts stay where they are
        // and are sent again after the next successful save, with the passcode, or on Retry.
        failed = true;
        if (result.passcodeRequired) {
          // Keep every refused status and priority change (an earlier refusal is not dropped).
          refusedRef.current = [...refusedRef.current, ...queueRef.current.filter((u) => u.notes === undefined)];
          setNeedPasscode(true);
        } else {
          errorFromNoteRef.current = item.notes !== undefined;
          setError(`Not saved: ${result.error ?? "unknown error"}`);
          // Drop only the change that failed: the ones queued behind it (the owner's own status and priority
          // changes, other notes) still go. Its draft, if it is a note, stays for Retry.
          queueRef.current.shift();
          bump();
          continue;
        }
        queueRef.current = [];
        break;
      }
      queueRef.current.shift();
      if (item.notes !== undefined && errorFromNoteRef.current) {
        // A note went through: a notice about an earlier failed note no longer holds.
        errorFromNoteRef.current = false;
        setError(undefined);
      }
      confirmedRef.current = result.rows ?? [];
      if (item.notes !== undefined && !(result.conflicts ?? []).includes(item.entry_id)) {
        // Saved. If the owner kept typing meanwhile, the rest of the draft now builds on the new revision.
        const draft = draftsRef.current[item.entry_id];
        const row = confirmedRow(item.entry_id);
        if (draft && draft.text !== item.notes) setDraft(item.entry_id, { ...draft, base_rev: row?.notes_rev ?? draft.base_rev });
      }
      settleDrafts();
      bump();
    }
    sendingRef.current = false;
    bump();
    // The project changed while a request was out: send what the new project has waiting.
    if (project !== projectRef.current && queueRef.current.length > 0) void drain();
  }, []);

  const enqueue = useCallback(
    (update: ProjectUpdate, passcode?: string) => {
      queueRef.current.push(update);
      bump();
      void drain(passcode);
    },
    [drain]
  );

  // Load once per project (and again on retryLoad).
  useEffect(() => {
    let cancelled = false;
    modeRef.current = "loading";
    setMode("loading");
    confirmedRef.current = [];
    queueRef.current = [];
    refusedRef.current = [];
    draftsRef.current = readDrafts(projectId);
    bump();
    void loadProjectState(projectId).then((remote) => {
      if (cancelled) return;
      if (remote.failed) {
        modeRef.current = "error";
        setMode("error");
        setLoadError(remote.error);
        bump();
        return;
      }
      setLoadError(undefined);
      if (!remote.available) {
        modeRef.current = "browser";
        setMode("browser");
        // A draft left from a database session is kept in this browser's rows rather than lost.
        let rows = readLocalRows(projectId);
        for (const [id, draft] of Object.entries(draftsRef.current)) {
          const row = rows.find((r) => r.entry_id === id);
          if ((row?.notes ?? "") !== draft.text) {
            rows = applyRequest(rows, { update: [{ entry_id: id, notes: draft.text, base_rev: row?.notes_rev ?? 0 }] }, draft.saved_at).rows;
          }
          setDraft(id, null);
        }
        writeLocalRows(projectId, rows);
        confirmedRef.current = rows;
        bump();
        return;
      }
      modeRef.current = "database";
      setMode("database");
      setPasscodeRequired(Boolean(remote.passcodeRequired));
      confirmedRef.current = remote.rows;
      settleDrafts();
      bump();
      // Drafts left from an earlier visit that the server does not hold go now.
      if (resendable(remote.rows, draftsRef.current, () => false).length > 0) void drain();
    });
    return () => {
      cancelled = true;
      // Leaving the view or changing project: send the notes still waiting for their autosave pause,
      // straight to this project (the queue is about to be reset). Their drafts stay in localStorage
      // until a load finds the server holding the same text, so a lost send is restored, not lost.
      const waiting = [...timersRef.current.keys()];
      for (const timer of timersRef.current.values()) clearTimeout(timer);
      timersRef.current.clear();
      if (modeRef.current !== "database") return;
      for (const id of waiting) {
        const draft = draftsRef.current[id];
        if (!draft || reconcile(confirmedRef.current, { [id]: draft }).conflicts[id]) continue;
        void postProjectState(projectId, { update: [{ entry_id: id, notes: draft.text, base_rev: draft.base_rev }] }, undefined, true);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, loadAttempt]);

  const editable = () => modeRef.current === "database" || modeRef.current === "browser";

  /** Apply a change in browser mode: straight to this browser's rows. */
  const applyLocal = (update: ProjectUpdate) => {
    const next = applyRequest(confirmedRef.current, { update: [update] }, new Date().toISOString()).rows;
    confirmedRef.current = next;
    writeLocalRows(projectRef.current, next);
    bump();
  };

  const sendNote = useCallback(
    (id: string) => {
      const timer = timersRef.current.get(id);
      if (timer) {
        clearTimeout(timer);
        timersRef.current.delete(id);
      }
      if (modeRef.current !== "database") return;
      const draft = draftsRef.current[id];
      if (!draft) return;
      // A note in conflict waits for keepMine or takeTheirs.
      if (reconcile(confirmedRef.current, { [id]: draft }).conflicts[id]) {
        bump();
        return;
      }
      // needPasscode and refused changes are left alone: an autosave must not hide the passcode
      // prompt (bringing it back would move the focus) or drop a refused status change.
      enqueue({ entry_id: id, notes: draft.text, base_rev: draft.base_rev });
    },
    [enqueue]
  );

  const setNotes = useCallback(
    (id: string, text: string) => {
      if (!editable()) return;
      if (modeRef.current === "browser") {
        const row = confirmedRow(id);
        if ((row?.notes ?? "") === text) return;
        applyLocal({ entry_id: id, notes: text, base_rev: row?.notes_rev ?? 0 });
        return;
      }
      const existing = draftsRef.current[id];
      const base_rev = existing ? existing.base_rev : confirmedRow(id)?.notes_rev ?? 0;
      setDraft(id, { text, base_rev, saved_at: new Date().toISOString() });
      const old = timersRef.current.get(id);
      if (old) clearTimeout(old);
      timersRef.current.set(
        id,
        setTimeout(() => {
          timersRef.current.delete(id);
          sendNote(id);
        }, AUTOSAVE_MS)
      );
      bump();
    },
    [sendNote]
  );

  const flushNotes = useCallback(
    (id?: string) => {
      const ids = id ? [id] : [...timersRef.current.keys()];
      for (const one of ids) if (timersRef.current.has(one)) sendNote(one);
    },
    [sendNote]
  );

  const isQueued = (id: string) => queueRef.current.some((u) => u.entry_id === id && u.notes !== undefined);

  const retryNotes = useCallback(
    (id?: string) => {
      if (modeRef.current !== "database") return;
      if (errorFromNoteRef.current) {
        errorFromNoteRef.current = false;
        setError(undefined);
      }
      const ids = id ? [id] : Object.keys(draftsRef.current);
      for (const one of ids) if (!isQueued(one)) sendNote(one);
    },
    [sendNote]
  );

  const keepMine = useCallback(
    (id: string) => {
      const draft = draftsRef.current[id];
      if (!draft || modeRef.current !== "database") return;
      setDraft(id, { ...draft, base_rev: confirmedRow(id)?.notes_rev ?? 0 });
      sendNote(id);
    },
    [sendNote]
  );

  const takeTheirs = useCallback(async (id: string) => {
    const draft = draftsRef.current[id];
    if (!draft) return true;
    // Only a real conflict, against rows the server sent, may replace the text. Not in error mode.
    if (modeRef.current !== "database" || !reconcile(confirmedRef.current, { [id]: draft }).conflicts[id]) return false;
    // Never discard without a copy: the clipboard, and the last discarded text in this browser.
    try {
      localStorage.setItem(`${DISCARDED_PREFIX}${projectRef.current}:${id}`, JSON.stringify({ ...draft, discarded_at: new Date().toISOString() }));
    } catch {
      // ignore
    }
    const copied = await copyText(draft.text);
    const timer = timersRef.current.get(id);
    if (timer) clearTimeout(timer);
    timersRef.current.delete(id);
    setDraft(id, null);
    bump();
    return copied;
  }, []);

  const changeField = useCallback(
    (op: Extract<ProjectOp, { type: "status" | "priority" }>) => {
      if (!editable()) return;
      const update: ProjectUpdate = op.type === "status" ? { entry_id: op.id, status: op.status } : { entry_id: op.id, priority: op.priority };
      if (modeRef.current === "browser") {
        if (requestFor(confirmedRef.current, op)) applyLocal(update);
        return;
      }
      const shown = queueRef.current.reduce((rows, u) => applyRequest(rows, { update: [u] }, "").rows, confirmedRef.current);
      if (!requestFor(shown, op)) return;
      setError(undefined);
      errorFromNoteRef.current = false;
      // A change made while the passcode prompt is up is refused too and joins the refused list.
      enqueue(update);
    },
    [enqueue]
  );

  const submitPasscode = useCallback(
    (code: string) => {
      if (!code) return;
      const refused = refusedRef.current;
      refusedRef.current = [];
      setNeedPasscode(false);
      queueRef.current.push(...refused);
      // Every unsent note goes with it.
      for (const id of Object.keys(draftsRef.current)) {
        const draft = draftsRef.current[id];
        if (!reconcile(confirmedRef.current, { [id]: draft }).conflicts[id] && !isQueued(id)) {
          queueRef.current.push({ entry_id: id, notes: draft.text, base_rev: draft.base_rev });
        }
      }
      void drain(code);
    },
    [drain]
  );

  // Send waiting notes when the page is hidden; on pagehide, send unsent drafts with keepalive.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flushNotes();
    };
    const onPageHide = () => {
      if (modeRef.current !== "database") return;
      for (const [id, draft] of Object.entries(draftsRef.current)) {
        if (!timersRef.current.has(id) && !isQueued(id)) continue;
        if (reconcile(confirmedRef.current, { [id]: draft }).conflicts[id]) continue;
        // The draft stays in localStorage: if this send is lost, the next load restores it.
        void postProjectState(projectRef.current, { update: [{ entry_id: id, notes: draft.text, base_rev: draft.base_rev }] }, undefined, true);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [flushNotes]);

  const derived = useMemo(() => {
    // In error mode the server's rows are unknown: drafts are shown, never compared (no false conflict).
    const m = modeRef.current;
    const base = reconcile(confirmedRef.current, m === "database" || m === "error" ? draftsRef.current : {}, m === "database");
    const pending = queueRef.current.filter((u) => u.status !== undefined || u.priority !== undefined);
    const shown = pending.reduce(
      (rows, u) => applyRequest(rows, { update: [{ entry_id: u.entry_id, status: u.status, priority: u.priority }] }, new Date().toISOString()).rows,
      base.rows
    );
    return { rows: new Map(shown.map((r) => [r.entry_id, r])), base };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version, mode]);

  const noteState = (id: string): NoteSaveState => {
    if (mode === "loading") return { kind: "loading" };
    const conflict = derived.base.conflicts[id];
    if (conflict) return { kind: "conflict", conflict };
    if (mode === "browser") return { kind: "browser" };
    if (draftsRef.current[id]) {
      if (timersRef.current.has(id)) return { kind: "typing" };
      if (isQueued(id)) return { kind: "saving" };
      return { kind: "unsaved" };
    }
    const row = confirmedRow(id);
    return row?.notes ? { kind: "saved", at: row.updated_at } : { kind: "none" };
  };

  return {
    projectId,
    mode,
    rows: derived.rows,
    saving: queueRef.current.length > 0 || sendingRef.current,
    error,
    loadError,
    needPasscode,
    passcodeRequired,
    unsavedIds: Object.keys(draftsRef.current).sort(),
    failedIds: mode === "database" ? Object.keys(draftsRef.current).filter((id) => noteState(id).kind === "unsaved").sort() : [],
    notesFor: (id) => derived.rows.get(id)?.notes ?? "",
    noteState,
    conflictFor: (id) => derived.base.conflicts[id],
    setNotes,
    flushNotes,
    retryNotes,
    keepMine,
    takeTheirs,
    setStatus: (id, status) => changeField({ type: "status", id, status }),
    setPriority: (id, priority) => changeField({ type: "priority", id, priority }),
    submitPasscode,
    dismissError: () => {
      setError(undefined);
      errorFromNoteRef.current = false;
      setNeedPasscode(false);
      refusedRef.current = [];
    },
    retryLoad: () => {
      setLoadError(undefined);
      setLoadAttempt((n) => n + 1);
    },
  };
}
