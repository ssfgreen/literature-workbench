// The owner's own highlights and comments on a paper's text, made in the paper reader and in focus
// mode. A mark is a quotation from one page, a colour (the abstract highlights' palette) and an
// optional comment. Marks are kept in the browser and, when the database is set up, in
// /api/paper-marks; a change that could not be sent (no passcode yet, offline) is sent later.
import { useEffect, useMemo, useRef, useState } from "react";
import { usePaperWorks } from "./paperWorks.ts";
import { syncPasscodeHeaders } from "./syncAuth.ts";

export interface PaperMark {
  id: string;
  page: number;
  quote: string;
  color: string;
  comment: string;
}

export interface MarkRange {
  id: string;
  from: number;
  to: number;
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * Where the page's marks sit in one block of its text. A mark belongs to the first block that holds
 * its quotation, so `claimed` carries the marks already placed from one block to the next.
 */
export function markRanges(
  text: string,
  page: number,
  marks: readonly PaperMark[],
  claimed: Set<string>,
): MarkRange[] {
  const out: MarkRange[] = [];
  for (const m of marks) {
    if (m.page !== page || claimed.has(m.id)) continue;
    const found = findQuote(text, m.quote);
    if (!found) continue;
    claimed.add(m.id);
    out.push({ id: m.id, ...found });
  }
  return out.sort((a, b) => a.from - b.from);
}

/**
 * Where a quotation sits in `text`, whatever white space either has: a quote taken from the PDF's text
 * is found in the Markdown text, where a line break or a double space may stand for a space.
 */
export function findQuote(text: string, quote: string): { from: number; to: number } | null {
  const q = squash(quote);
  if (!q) return null;
  const exact = text.indexOf(q);
  if (exact >= 0) return { from: exact, to: exact + q.length };
  // The text with its white space squashed, and where each of its characters came from.
  let flat = "";
  const at: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (/\s/.test(text[i])) {
      if (flat && flat[flat.length - 1] !== " ") {
        flat += " ";
        at.push(i);
      }
    } else {
      flat += text[i];
      at.push(i);
    }
  }
  const i = flat.indexOf(q);
  if (i < 0) return null;
  return { from: at[i], to: at[i + q.length - 1] + 1 };
}

/** A run of text cut where marks start and end: `own` lists the marks that cover each piece. */
export function splitByMarks<T extends { text: string }>(
  segments: readonly T[],
  ranges: readonly MarkRange[],
): Array<T & { own: string[] }> {
  const out: Array<T & { own: string[] }> = [];
  let at = 0;
  for (const s of segments) {
    const end = at + s.text.length;
    const cuts = new Set<number>([at, end]);
    for (const r of ranges) {
      if (r.from > at && r.from < end) cuts.add(r.from);
      if (r.to > at && r.to < end) cuts.add(r.to);
    }
    const points = [...cuts].sort((a, b) => a - b);
    for (let i = 0; i + 1 < points.length; i++) {
      const [a, b] = [points[i], points[i + 1]];
      out.push({
        ...s,
        text: s.text.slice(a - at, b - at),
        own: ranges.filter((r) => r.from <= a && r.to >= b).map((r) => r.id),
      });
    }
    at = end;
  }
  return out;
}

interface Stored {
  marks: PaperMark[];
  /** Changes not yet in the database: ids to save and ids to remove. */
  save: string[];
  remove: string[];
}

const KEY = (work: string) => `lit_paper_marks_v1:${work}`;

/** What this browser keeps for a work; null when it keeps nothing, or cannot be read. */
function readLocal(work: string): Stored | null {
  try {
    const v = JSON.parse(localStorage.getItem(KEY(work)) ?? "null");
    if (v && Array.isArray(v.marks))
      return { marks: v.marks, save: v.save ?? [], remove: v.remove ?? [] };
  } catch {
    // Unreadable or no storage.
  }
  return null;
}

function writeLocal(work: string, s: Stored): void {
  try {
    localStorage.setItem(KEY(work), JSON.stringify(s));
  } catch {
    // Storage full or blocked: the marks live for this visit only.
  }
}

const EMPTY: Stored = { marks: [], save: [], remove: [] };

/**
 * What the browser keeps, with the unsent changes of this page's own copy laid over it: storage may have
 * refused them (full), or another window may have written over them.
 */
export function withUnsent(kept: Stored | null, mine: Stored): Stored {
  if (!kept) return mine;
  const ours = new Set([...mine.save, ...mine.remove]);
  if (!ours.size) return kept;
  const saves = mine.marks.filter((m) => mine.save.includes(m.id));
  // In their own places, so that the list keeps its order; the new ones at the end.
  const byId = new Map(saves.map((m) => [m.id, m]));
  const there = new Set(kept.marks.map((m) => m.id));
  return {
    marks: [...kept.marks.filter((m) => !mine.remove.includes(m.id)).map((m) => byId.get(m.id) ?? m), ...saves.filter((m) => !there.has(m.id))],
    save: [...kept.save.filter((id) => !ours.has(id)), ...mine.save],
    remove: [...kept.remove.filter((id) => !ours.has(id)), ...mine.remove],
  };
}

/** What this page knows of a work: what the browser keeps, and the open copy's unsent changes. */
const knownOf = (work: string): Stored => withUnsent(readLocal(work), stores.get(work)?.state ?? EMPTY);

/** Takes what is kept here for a work, its changes still to send included, along to the id it has now. */
export function moveLocalMarks(from: string, to: string): void {
  if (from === to) return;
  const old = knownOf(from);
  if (old.save.length || old.remove.length) {
    const now = knownOf(to);
    const waiting = old.marks.filter((m) => old.save.includes(m.id));
    storeOf(to).adopt({
      marks: [...now.marks.filter((m) => !old.save.includes(m.id) && !old.remove.includes(m.id)), ...waiting],
      save: [...new Set([...now.save, ...old.save])],
      remove: [...new Set([...now.remove, ...old.remove])],
    });
  }
  try {
    localStorage.removeItem(KEY(from));
  } catch {
    // No storage: nothing was kept.
  }
  // What shows either id has it from here on.
  stores.get(from)?.forget();
}

/**
 * Sends what waits under the id of a screening record or of a cited paper: once the paper is in the library
 * nothing opens it under that id again. The server keeps the marks under the paper's id of now.
 */
export async function sendStranded(except: string | null): Promise<void> {
  let works: string[] = [];
  try {
    works = Object.keys(localStorage).filter((k) => k.startsWith(KEY("scr-"))).map((k) => k.slice(KEY("").length));
  } catch {
    // No storage: nothing waits.
  }
  for (const work of works) {
    const was = readLocal(work) ?? EMPTY;
    // (One that is open sends its own.)
    if (work === except || stores.get(work)?.open || (!was.save.length && !was.remove.length)) continue;
    try {
      const res = await fetch("/api/paper-marks", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...syncPasscodeHeaders() },
        body: JSON.stringify({ work, save: was.marks.filter((m) => was.save.includes(m.id)), remove: was.remove }),
      });
      if (!res.ok) return;
      // What was changed here meanwhile stays waiting.
      const now = readLocal(work) ?? EMPTY;
      const same = (id: string) => JSON.stringify(now.marks.find((m) => m.id === id)) === JSON.stringify(was.marks.find((m) => m.id === id));
      writeLocal(work, { marks: now.marks, save: now.save.filter((id) => !was.save.includes(id) || !same(id)), remove: now.remove.filter((id) => !was.remove.includes(id)) });
      stores.get(work)?.forget();
    } catch {
      return;
    }
  }
}
let strandedSent = false;

/** What the database holds, with the changes still to send laid over it. */
export function mergeMarks(
  server: readonly PaperMark[],
  local: Stored,
): PaperMark[] {
  const byId = new Map(server.map((m) => [m.id, m]));
  for (const id of local.remove) byId.delete(id);
  for (const id of local.save) {
    const m = local.marks.find((x) => x.id === id);
    if (m) byId.set(id, m);
  }
  return [...byId.values()];
}

export type MarksSaved = "browser" | "database" | "passcode" | "error";

export interface PaperMarks {
  /** The work the marks are kept under; null when there is none. */
  work: string | null;
  marks: PaperMark[];
  /** Where the marks are kept: "passcode" when the database wants the sync passcode first. */
  saved: MarksSaved;
  add: (page: number, quote: string, color: string) => string;
  update: (
    id: string,
    patch: Partial<Pick<PaperMark, "color" | "comment">>,
  ) => void;
  remove: (id: string) => void;
  submitPasscode: (passcode: string) => void;
}

const newId = () =>
  `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

/**
 * One work's marks, shared by everything on the page that shows them: the text they are drawn on and the
 * note beside it that lists them (HighlightNotes.tsx), so a comment written in one shows in the other at once.
 */
export class MarkStore {
  readonly work: string;
  state: Stored;
  saved: MarksSaved = "browser";
  private configured = false;
  private busy = false;
  /** Changes confirmed so far: an answer asked for before one of them is out of date. */
  private sent = 0;
  private loading = false;
  private listeners = new Set<() => void>();

  constructor(work: string) {
    this.work = work;
    this.state = readLocal(work) ?? { marks: [], save: [], remove: [] };
  }

  /** Each view that opens has the marks read again, as does coming back to the page: they may have changed on another device. */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    void this.load();
    if (this.listeners.size === 1 && typeof document !== "undefined") document.addEventListener("visibilitychange", this.again);
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size && typeof document !== "undefined") document.removeEventListener("visibilitychange", this.again);
    };
  };

  private again = () => {
    if (document.visibilityState === "visible") void this.load();
  };

  /** Whether anything on the page shows it. */
  get open(): boolean {
    return this.listeners.size > 0;
  }

  /** Its marks are under another id now (moveLocalMarks). */
  forget() {
    this.state = EMPTY;
    this.tell();
  }

  /** Takes marks that were under another id until now. */
  adopt(next: Stored) {
    this.put(next);
    if (this.open) void this.load();
  }

  private tell() {
    this.listeners.forEach((l) => l());
  }

  private put(next: Stored) {
    this.state = next;
    writeLocal(this.work, next);
    this.tell();
  }

  private setSaved(saved: MarksSaved) {
    this.saved = saved;
    this.tell();
  }

  private async load() {
    if (this.loading) return;
    this.loading = true;
    try {
      // (While changes are on their way, this copy is the one that knows which.)
      if (!this.busy) this.state = withUnsent(readLocal(this.work), this.state);
      for (;;) {
        const before = this.sent;
        const res = await fetch(`/api/paper-marks?work=${encodeURIComponent(this.work)}`);
        const body = await res.json();
        if (!res.ok || !body.configured) return;
        this.configured = true;
        if (!strandedSent) {
          strandedSent = true;
          await sendStranded(this.work);
        }
        if (before !== this.sent) continue;
        this.put({ ...this.state, marks: mergeMarks(body.marks as PaperMark[], this.state) });
        // With changes waiting, sending them says where they are kept: a passcode prompt stays as it is until then.
        if (!this.state.save.length && !this.state.remove.length) this.setSaved("database");
        else void this.send();
        return;
      }
    } catch {
      // No server (a static build): the browser's copy is all there is.
    } finally {
      this.loading = false;
    }
  }

  send = async (passcode?: string): Promise<void> => {
    if (!this.configured || this.busy) return;
    const { save, remove, marks } = this.state;
    if (!save.length && !remove.length) return;
    this.busy = true;
    let sent = false;
    try {
      const res = await fetch("/api/paper-marks", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...syncPasscodeHeaders(passcode) },
        body: JSON.stringify({ work: this.work, save: marks.filter((m) => save.includes(m.id)), remove }),
      });
      if (res.status === 401) this.setSaved("passcode");
      else if (!res.ok) this.setSaved("error");
      else {
        // Changes made while this was on its way stay queued.
        const now = this.state;
        const changed = (id: string) => now.marks.find((m) => m.id === id) !== marks.find((m) => m.id === id);
        this.sent++;
        this.put({
          marks: now.marks,
          save: now.save.filter((id) => !save.includes(id) || changed(id)),
          remove: now.remove.filter((id) => !remove.includes(id)),
        });
        this.setSaved("database");
        sent = true;
      }
    } catch {
      this.setSaved("error");
    } finally {
      this.busy = false;
    }
    if (sent) void this.send();
  };

  add(page: number, quote: string, color: string): string {
    const id = newId();
    const now = this.state;
    this.put({ ...now, marks: [...now.marks, { id, page, quote: squash(quote), color, comment: "" }], save: [...now.save, id] });
    void this.send();
    return id;
  }

  update(id: string, patch: Partial<Pick<PaperMark, "color" | "comment">>) {
    const now = this.state;
    this.put({ ...now, marks: now.marks.map((m) => (m.id === id ? { ...m, ...patch } : m)), save: now.save.includes(id) ? now.save : [...now.save, id] });
    void this.send();
  }

  remove(id: string) {
    const now = this.state;
    this.put({ marks: now.marks.filter((m) => m.id !== id), save: now.save.filter((x) => x !== id), remove: [...now.remove, id] });
    void this.send();
  }
}

const stores = new Map<string, MarkStore>();
function storeOf(work: string): MarkStore {
  let s = stores.get(work);
  if (!s) stores.set(work, (s = new MarkStore(work)));
  return s;
}

/** The marks of several works as one list; a mark found under two of them is the first's. */
export function joinMarks(lists: ReadonlyArray<readonly PaperMark[]>): PaperMark[] {
  if (!lists.length) return [];
  if (lists.length === 1) return lists[0] as PaperMark[];
  const byId = new Map<string, PaperMark>();
  for (const list of lists) for (const m of list) if (!byId.has(m.id)) byId.set(m.id, m);
  return [...byId.values()];
}

/**
 * A work's marks, with those the same paper has under its other ids (paperWorks.ts). A new mark is kept
 * under `work`; a change goes to wherever the mark is kept.
 */
export function usePaperMarks(work: string | null): PaperMarks {
  const works = usePaperWorks(work);
  const all = useMemo(() => works.map(storeOf), [works]);
  const [, redraw] = useState(0);
  useEffect(() => {
    const changed = () => redraw((n) => n + 1);
    const off = all.map((s) => s.subscribe(changed));
    // What changed between the first drawing and now.
    changed();
    return () => off.forEach((f) => f());
  }, [all]);

  // Joined again only when one of the lists is another one, so what is drawn from it is not redrawn for nothing.
  const joined = useRef<{ lists: PaperMark[][]; marks: PaperMark[] }>({ lists: [], marks: [] });
  const lists = all.map((s) => s.state.marks);
  if (lists.length !== joined.current.lists.length || lists.some((l, i) => l !== joined.current.lists[i]))
    joined.current = { lists, marks: joinMarks(lists) };
  const marks = joined.current.marks;
  const saved = (["passcode", "error"] as const).find((v) => all.some((s) => s.saved === v)) ?? all[0]?.saved ?? "browser";
  const actions = useMemo(() => {
    const keeper = (id: string) => all.find((s) => s.state.marks.some((m) => m.id === id));
    return {
      add: (page: number, quote: string, color: string) => all[0]?.add(page, quote, color) ?? "",
      update: (id: string, patch: Partial<Pick<PaperMark, "color" | "comment">>) => keeper(id)?.update(id, patch),
      remove: (id: string) => keeper(id)?.remove(id),
      submitPasscode: (passcode: string) => all.forEach((s) => void s.send(passcode)),
    };
  }, [all]);
  return useMemo(() => ({ work, marks, saved, ...actions }), [work, marks, saved, actions]);
}
