// The owner's note on a work, written where another paper cites it: /api/paper-notes. What has not been
// saved yet waits in this browser, so that closing the card, or a lost connection, loses nothing.
import { isSignedOut } from "./signedOut.ts";
import { classifyGet } from "./storeStatus.ts";
import { syncPasscodeHeaders } from "./syncAuth.ts";
import { timeoutSignal } from "./timeoutSignal.ts";

export const MAX_PAPER_NOTE = 20000;
const WAITING_KEY = "lit_paper_notes_waiting_v1";

/** A change that is not saved yet. */
export interface WaitingNote {
  id: string;
  /** Other ids the same work may have a note under. */
  was: string[];
  title: string;
  /** The reference as a paper prints it. */
  printed?: string;
  note: string;
  /** The saved note it was made to. */
  base: string;
}

function readWaiting(): Record<string, WaitingNote> {
  try {
    const v = JSON.parse(localStorage.getItem(WAITING_KEY) || "{}") as Record<string, WaitingNote>;
    return Object.fromEntries(Object.entries(v ?? {}).filter(([, w]) => typeof w?.id === "string" && typeof w.note === "string" && typeof w.base === "string" && Array.isArray(w.was)));
  } catch {
    return {};
  }
}

function writeWaiting(all: Record<string, WaitingNote>): void {
  try {
    if (Object.keys(all).length) localStorage.setItem(WAITING_KEY, JSON.stringify(all));
    else localStorage.removeItem(WAITING_KEY);
  } catch {
    // Storage full or off: the note stays on screen, and is saved from there.
  }
}

/** The change waiting for a work, under any of its ids. */
export function waitingFor(ids: readonly string[]): WaitingNote | null {
  const all = readWaiting();
  return ids.map((id) => all[id]).find(Boolean) ?? null;
}

export function keepWaiting(w: WaitingNote): void {
  writeWaiting({ ...readWaiting(), [w.id]: w });
}

/** Forgets the changes waiting under these ids; with `note`, only those that say exactly that. */
export function dropWaiting(ids: readonly string[], note?: string): void {
  const all = readWaiting();
  for (const id of ids) if (all[id] && (note === undefined || all[id].note === note)) delete all[id];
  writeWaiting(all);
}

export type LoadedNote = { state: "ok"; note: string } | { state: "browser" } | { state: "failed" };

/** The note as it is once every save from here is in: one that began while it was being read is waited for. */
export async function loadNote(id: string, was: readonly string[]): Promise<LoadedNote> {
  const ids = [id, ...was];
  for (;;) {
    // Looked at again after the wait: an editor that was closed sends the rest as its first save ends.
    while (isSaving(ids)) await savesDone(ids);
    const before = savesBegun(ids);
    const r = await read(id, was);
    if (savesBegun(ids) !== before) continue;
    if (r.state === "ok") for (const x of ids) lastKnown.set(x, r.note);
    return r;
  }
}

async function read(id: string, was: readonly string[]): Promise<LoadedNote> {
  try {
    const res = await fetch(`/api/paper-notes?id=${encodeURIComponent(id)}${was.length ? `&was=${encodeURIComponent(was.join(","))}` : ""}`, { cache: "no-store", signal: timeoutSignal(20000) });
    const data = (res.headers.get("content-type") || "").includes("application/json") ? ((await res.json()) as Record<string, unknown>) : null;
    const kind = classifyGet(res.status, data);
    if (kind === "unconfigured") return { state: "browser" };
    return kind === "ok" && data?.ok ? { state: "ok", note: typeof data.note === "string" ? data.note : "" } : { state: "failed" };
  } catch {
    return { state: "failed" };
  }
}

export type SavedNote = { state: "saved" } | { state: "conflict"; theirs: string } | { state: "passcode" } | { state: "failed"; why: string };

/** The saves on their way, by each id of their work. One work may have two editors for a moment: its card, and the paper opened from it. */
const onTheirWay = new Map<string, Promise<unknown>>();
/** What the database was last seen to hold, by id: after a load, a save, or a save it refused. */
const lastKnown = new Map<string, string>();
/** How many saves have begun, by id. */
const begun = new Map<string, number>();
export const knownNote = (id: string): string | undefined => lastKnown.get(id);
export const isSaving = (ids: readonly string[]): boolean => ids.some((id) => onTheirWay.has(id));
const savesBegun = (ids: readonly string[]) => ids.reduce((n, id) => n + (begun.get(id) ?? 0), 0);

/** Waits until no save of this work is on its way. */
export async function savesDone(ids: readonly string[]): Promise<void> {
  for (let p = ids.map((id) => onTheirWay.get(id)).find(Boolean); p; p = ids.map((id) => onTheirWay.get(id)).find(Boolean)) await p;
}

/** Saves a note, after any save of the same work that is on its way. */
export async function saveNote(w: WaitingNote, passcode?: string): Promise<SavedNote> {
  const ids = [w.id, ...w.was];
  if (isSaving(ids)) await savesDone(ids);
  for (const id of ids) begun.set(id, (begun.get(id) ?? 0) + 1);
  const p = post(w, passcode);
  for (const id of ids) onTheirWay.set(id, p);
  try {
    const r = await p;
    if (r.state === "saved" || r.state === "conflict") for (const id of ids) lastKnown.set(id, r.state === "saved" ? w.note : r.theirs);
    return r;
  } finally {
    for (const id of ids) if (onTheirWay.get(id) === p) onTheirWay.delete(id);
  }
}

async function post(w: WaitingNote, passcode?: string): Promise<SavedNote> {
  const body = JSON.stringify({ id: w.id, was: w.was, note: w.note, base: w.base, paper_title: w.title, printed: w.printed });
  try {
    const res = await fetch("/api/paper-notes", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...syncPasscodeHeaders(passcode) },
      body,
      // Also sent when the page is being closed; browsers take only a short one then.
      keepalive: body.length < 20000,
      signal: timeoutSignal(20000),
    });
    const data = (await res.json().catch(() => null)) as { ok?: boolean; conflict?: boolean; note?: unknown; error?: unknown } | null;
    if (isSignedOut(res)) return { state: "failed", why: "you are signed out" };
    if (res.status === 401) return { state: "passcode" };
    if (res.status === 409 && data?.conflict) return { state: "conflict", theirs: typeof data.note === "string" ? data.note : "" };
    if (!res.ok || !data?.ok) return { state: "failed", why: typeof data?.error === "string" ? data.error : `HTTP ${res.status}` };
    return { state: "saved" };
  } catch {
    return { state: "failed", why: "no connection" };
  }
}

/** Sends what an earlier visit could not save. What cannot be saved now waits for its card to be opened. */
export async function sendWaitingNotes(): Promise<void> {
  for (const key of Object.keys(readWaiting())) {
    await savesDone([key]);
    // As it is now: it may have been changed or saved since.
    const w = readWaiting()[key];
    if (w && (await saveNote(w)).state === "saved") dropWaiting([w.id], w.note);
  }
}

export interface ListedNote {
  id: string;
  note: string;
  title: string | null;
  printed: string | null;
  doi: string | null;
}

/** Every note on a cited work, the last changed first, once the saves on their way are in; null when it cannot be read. */
export async function listNotes(): Promise<ListedNote[] | null> {
  while (onTheirWay.size) await Promise.allSettled([...onTheirWay.values()]);
  try {
    const res = await fetch("/api/paper-notes?all=1", { cache: "no-store", signal: timeoutSignal(20000) });
    const data = (res.headers.get("content-type") || "").includes("application/json") ? ((await res.json()) as Record<string, unknown>) : null;
    const kind = classifyGet(res.status, data);
    if (kind === "unconfigured") return [];
    return kind === "ok" && Array.isArray(data?.notes) ? (data.notes as ListedNote[]).filter((n) => typeof n?.id === "string" && typeof n.note === "string") : null;
  } catch {
    return null;
  }
}
