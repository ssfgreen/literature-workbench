// One open draft of the Write tab (docs/specs/write.md): the text, the steps that made it, and keeping both
// in the database. Every change goes through here, so each one is a step by someone. What the database has
// not confirmed is also kept in this browser, and made again on top of what was saved elsewhere meanwhile.
import {
  DEFAULT_WRITE_SETTINGS, applyCheck, blocksAfter, diffBlocks, mergeBlocks, rebaseSteps, sameBlock, writeId,
  type WriteBlock, type WriteDoc, type WriteSettings, type WriteShare, type WriteStep,
} from "@lit-workbench/core/write";
import { isSignedOut } from "./signedOut.ts";
import { classifyGet, describeFailure } from "./storeStatus.ts";
import { syncPasscodeHeaders } from "./syncAuth.ts";
import { timeoutSignal } from "./timeoutSignal.ts";

export interface DraftSummary {
  id: string;
  title: string;
  share: WriteShare | null;
  updated_at: string;
}
export interface StoredDraft {
  doc: WriteDoc & { rev: number; updated_at?: string };
  steps: WriteStep[];
}
interface Kept extends StoredDraft {
  /** Steps the database has not confirmed. */
  waiting: string[];
  /** The text as the database last had it. */
  base: WriteBlock[];
}

const LOCAL = "lit_write_drafts_v1";
const waitingKey = (id: string) => `lit_write_waiting_v1:${id}`;
/** A pause this long ends a stretch of your own writing in the history. */
export const STRETCH_MS = 10 * 60_000;
const SAVE_AFTER_MS = 1200;

function readJson<T>(key: string): T | null {
  try {
    return JSON.parse(localStorage.getItem(key) || "null") as T | null;
  } catch {
    return null;
  }
}
function writeJson(key: string, value: unknown): boolean {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

type Answer = { status: number; data: Record<string, unknown> | null; signedOut: boolean };
async function call(url: string, body?: unknown, passcode?: string): Promise<Answer> {
  const res = await fetch(url, {
    signal: timeoutSignal(30_000),
    ...(body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json", ...syncPasscodeHeaders(passcode) }, body: JSON.stringify(body) }),
  });
  const json = (res.headers.get("content-type") || "").includes("application/json");
  return { status: res.status, data: json ? ((await res.json().catch(() => null)) as Record<string, unknown> | null) : null, signedOut: isSignedOut(res) };
}

const failure = (a: Answer): string => describeFailure("your drafts", typeof a.data?.error === "string" ? a.data.error : undefined, a.signedOut ? 401 : a.status);
const localDrafts = (): Record<string, StoredDraft> => readJson<Record<string, StoredDraft>>(LOCAL) ?? {};

export async function listDrafts(): Promise<{ mode: "database" | "browser"; drafts: DraftSummary[] }> {
  const a = await call("/api/write");
  const kind = classifyGet(a.status, a.data);
  if (kind === "failed") throw new Error(failure(a));
  if (kind === "ok") return { mode: "database", drafts: (a.data!.docs as DraftSummary[]) ?? [] };
  const { shareOf } = await import("@lit-workbench/core/write");
  const drafts = Object.values(localDrafts()).map(({ doc }) => ({ id: doc.id, title: doc.title, share: shareOf(doc.blocks), updated_at: doc.updated_at ?? "" }));
  return { mode: "browser", drafts: drafts.sort((x, y) => y.updated_at.localeCompare(x.updated_at)) };
}

export type SaveState = "saved" | "saving" | "waiting" | "passcode" | "error";

export class WriteSession {
  doc: WriteDoc;
  steps: WriteStep[];
  mode: "database" | "browser";
  save: SaveState = "saved";
  message = "";
  /** Said once after work from elsewhere was put together with yours. */
  notice = "";
  /** Goes up when the text changes other than by typing, so the editor loads it. */
  loads = 0;
  gone = false;

  private rev: number;
  private base: WriteBlock[];
  private waiting = new Set<string>();
  private dirty = false;
  private own: { id: string; from: WriteBlock[]; last: number } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private busy: Promise<void> | null = null;
  private listeners = new Set<() => void>();
  private version = 0;
  private closed = false;

  constructor(stored: StoredDraft, mode: "database" | "browser") {
    const { rev, updated_at: _at, ...doc } = stored.doc;
    this.doc = doc;
    this.rev = rev;
    this.base = doc.blocks;
    this.steps = stored.steps;
    this.mode = mode;
  }

  static create(mode: "database" | "browser", title = "", blocks: WriteBlock[] = []): WriteSession {
    const s = new WriteSession({ doc: { id: writeId(12), title, blocks: [], settings: { ...DEFAULT_WRITE_SETTINGS }, rev: 0 }, steps: [] }, mode);
    if (blocks.length) s.bringIn(blocks);
    else s.touch();
    return s;
  }

  static async open(id: string): Promise<WriteSession | null> {
    const kept = readJson<Kept>(waitingKey(id));
    let a: Answer;
    try {
      a = await call(`/api/write?doc=${encodeURIComponent(id)}`);
    } catch (err) {
      if (!kept) throw err;
      const s = new WriteSession(kept, "database");
      s.takeKept(kept);
      s.fail("waiting", "The database could not be reached. Your draft is kept in this browser and will be sent.");
      return s;
    }
    const kind = classifyGet(a.status, a.data);
    if (kind === "failed") throw new Error(failure(a));
    if (kind === "unconfigured") {
      const local = localDrafts()[id];
      return local ? new WriteSession(local, "browser") : null;
    }
    if (!a.data!.doc) {
      if (!kept || kept.doc.rev !== 0) return null;
      const s = new WriteSession(kept, "database");
      s.takeKept(kept);
      return s;
    }
    const theirs = { doc: a.data!.doc, steps: a.data!.steps } as StoredDraft;
    if (!kept) return new WriteSession(theirs, "database");
    const s = new WriteSession(kept, "database");
    s.takeKept(kept);
    if (kept.doc.rev !== theirs.doc.rev) s.rebase(theirs);
    return s;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  snapshot = (): number => this.version;
  private changed() {
    this.version++;
    this.listeners.forEach((fn) => fn());
  }

  // --- changes ---

  /** Your own typing: the blocks as the editor has them now. */
  typed(blocks: WriteBlock[], now = Date.now()) {
    if (this.own && now - this.own.last > STRETCH_MS) this.own = null;
    if (!this.own) this.own = { id: writeId(8), from: this.doc.blocks, last: now };
    this.own.last = now;
    this.doc = { ...this.doc, blocks };
    const { order, changes, empty } = diffBlocks(this.own.from, blocks);
    const at = new Date(now).toISOString();
    const old = this.steps.find((s) => s.id === this.own!.id);
    if (!empty || old) this.put({ id: this.own.id, seq: old?.seq ?? this.nextSeq(), by: "you", at: old?.at ?? at, until: at, order, changes });
    this.touch();
  }

  /** A change you made with a button (put back, take back, an earlier version): a step of its own, loaded into the editor. */
  replaceWith(blocks: WriteBlock[]) {
    this.own = null;
    this.typed(blocks);
    this.own = null;
    this.loads++;
    this.changed();
  }

  bringIn(blocks: WriteBlock[]) {
    this.own = null;
    const next = [...this.doc.blocks, ...blocks];
    const { order, changes } = diffBlocks(this.doc.blocks, next);
    this.put({ id: writeId(8), seq: this.nextSeq(), by: blocks.some((b) => b.runs.some((r) => r.by !== "you")) ? "src" : "you", at: new Date().toISOString(), order, changes });
    this.doc = { ...this.doc, blocks: next };
    this.loads++;
    this.touch();
  }

  /**
   * What the assistant did to the draft as it was when asked. What you changed in the meantime stands:
   * the blocks where both of you did are returned, as you have them.
   */
  assisted(base: WriteBlock[], result: WriteBlock[], why: Map<string, string>, step: Pick<WriteStep, "id" | "at"> & Partial<WriteStep>): string[] {
    this.own = null;
    const { blocks, clashes } = mergeBlocks(base, this.doc.blocks, result);
    const { order, changes } = diffBlocks(this.doc.blocks, blocks);
    this.put({
      ...step,
      seq: this.nextSeq(),
      by: "ai",
      via: "app",
      order,
      changes: changes.map((c) => (why.has(c.id) ? { ...c, why: why.get(c.id) } : c)),
    });
    this.doc = { ...this.doc, blocks };
    this.loads++;
    this.touch();
    return clashes;
  }

  patchStep(id: string, patch: (s: WriteStep) => WriteStep) {
    const step = this.steps.find((s) => s.id === id);
    if (!step) return;
    this.put(patch(step));
    this.touch();
  }
  checked(id: string, check: unknown) {
    this.patchStep(id, (s) => applyCheck(s, check));
  }
  /** You looked at these changes and let them stand (or look again). */
  keep(changeIds: readonly { step: string; id: string }[], kept = true) {
    for (const stepId of new Set(changeIds.map((c) => c.step))) {
      const ids = new Set(changeIds.filter((c) => c.step === stepId).map((c) => c.id));
      this.patchStep(stepId, (s) => ({ ...s, changes: s.changes.map((c) => (ids.has(c.id) ? { ...c, kept: kept || undefined } : c)) }));
    }
  }
  rename(title: string) {
    this.doc = { ...this.doc, title };
    this.touch();
  }
  set(settings: Partial<WriteSettings>) {
    this.doc = { ...this.doc, settings: { ...this.doc.settings, ...settings } };
    this.touch();
  }

  private nextSeq = (): number => this.steps.reduce((n, s) => Math.max(n, s.seq), 0) + 1;
  private put(step: WriteStep) {
    const at = this.steps.findIndex((s) => s.id === step.id);
    this.steps = at < 0 ? [...this.steps, step] : this.steps.map((s, i) => (i === at ? step : s));
    this.waiting.add(step.id);
  }

  // --- keeping ---

  private touch() {
    this.dirty = true;
    this.keepHere();
    if (this.save !== "passcode" && this.save !== "saving") this.save = this.mode === "browser" ? this.save : "waiting";
    this.changed();
    if (this.timer) clearTimeout(this.timer);
    if (!this.closed && this.mode === "database" && this.save !== "passcode") this.timer = setTimeout(() => void this.flush(), SAVE_AFTER_MS);
  }

  private keepHere() {
    const doc = { ...this.doc, rev: this.rev, updated_at: new Date().toISOString() };
    const ok =
      this.mode === "browser"
        ? writeJson(LOCAL, { ...localDrafts(), [doc.id]: { doc, steps: this.steps } })
        : writeJson(waitingKey(doc.id), { doc, steps: this.steps, waiting: [...this.waiting], base: this.base } satisfies Kept);
    if (!ok && this.mode === "browser") this.fail("error", "This browser's storage is full, so the last changes are not kept. Export the draft.");
  }
  private takeKept(kept: Kept) {
    this.waiting = new Set(kept.waiting);
    this.base = kept.base;
    this.dirty = true;
    this.save = "waiting";
    this.timer = setTimeout(() => void this.flush(), SAVE_AFTER_MS);
  }
  private fail(state: SaveState, message: string) {
    this.save = state;
    this.message = message;
    this.changed();
  }

  async flush(passcode?: string): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.mode === "browser" || this.gone) return;
    if (this.busy) {
      await this.busy;
      if (!this.dirty) return;
    }
    this.busy = this.send(passcode).finally(() => (this.busy = null));
    return this.busy;
  }

  private async send(passcode?: string): Promise<void> {
    for (let attempt = 0; attempt < 4 && this.dirty; attempt++) {
      const sent = this.steps.filter((s) => this.waiting.has(s.id));
      const doc = this.doc;
      this.dirty = false;
      this.save = "saving";
      this.message = "";
      this.changed();
      let a: Answer;
      try {
        a = await call("/api/write", { doc, base_rev: this.rev, steps: sent.slice(0, 200) }, passcode);
      } catch {
        this.dirty = true;
        this.fail("waiting", "The database could not be reached. Your draft is kept in this browser and will be sent.");
        if (!this.closed) this.timer = setTimeout(() => void this.flush(), 15_000);
        return;
      }
      if (a.status === 200 && a.data?.ok) {
        this.rev = Number(a.data.rev);
        this.base = doc.blocks;
        for (const s of sent.slice(0, 200)) if (this.steps.includes(s)) this.waiting.delete(s.id);
        if (this.waiting.size) this.dirty = true;
        if (!this.dirty) writeJson(waitingKey(doc.id), null);
        else this.keepHere();
        this.save = this.dirty ? "waiting" : "saved";
        this.changed();
        // Typed while it was being sent: the next pause sends it.
        if (this.dirty && !this.waiting.size) return;
        continue;
      }
      this.dirty = true;
      if (a.status === 409 && a.data?.doc) {
        this.rebase({ doc: a.data.doc, steps: a.data.steps } as StoredDraft);
        continue;
      }
      if (a.status === 401 && !a.signedOut) return this.fail("passcode", "Enter the sync passcode to save your drafts.");
      if (a.status === 410) {
        this.gone = true;
        return this.fail("error", "This draft was removed elsewhere. What you have here is kept in this browser until you leave it.");
      }
      this.fail("error", failure(a));
      if (!this.closed && a.status >= 500) this.timer = setTimeout(() => void this.flush(), 30_000);
      return;
    }
  }

  private rebase(theirs: StoredDraft) {
    const known = new Set(theirs.steps.map((s) => s.id));
    // A step the database has, changed here (kept, checked, or written on): its notes go onto theirs.
    const patched = this.steps.filter((s) => this.waiting.has(s.id) && known.has(s.id));
    const fresh = this.steps.filter((s) => this.waiting.has(s.id) && !known.has(s.id));
    const last = theirs.steps.reduce((n, s) => Math.max(n, s.seq), 0);
    // A stretch of your own writing that was partly saved: what came after that is a step of its own.
    const grown = patched.find((s) => s.by !== "ai");
    let mine = fresh;
    if (grown) {
      const then = blocksAfter(this.doc.blocks, this.steps, this.steps.indexOf(grown));
      const { order, changes, empty } = diffBlocks(this.base, then);
      if (!empty) mine = [{ ...grown, id: writeId(8), order, changes }, ...fresh];
    }
    const r = rebaseSteps(this.doc.blocks, mine, theirs.doc.blocks, last);
    this.steps = [
      ...theirs.steps.map((s) => {
        const p = patched.find((x) => x.id === s.id);
        if (!p || p.by !== "ai") return s;
        const mineOf = new Map(p.changes.map((c) => [c.id, c]));
        return { ...s, ...(p.checked ? { checked: true } : {}), ...(p.flags ? { flags: p.flags } : {}), changes: s.changes.map((c) => ({ ...c, ...pickNotes(mineOf.get(c.id)) })) };
      }),
      ...r.steps,
    ];
    this.waiting = new Set([...r.steps.map((s) => s.id), ...patched.filter((s) => s.by === "ai").map((s) => s.id)]);
    this.doc = { ...this.doc, blocks: r.blocks };
    this.rev = theirs.doc.rev;
    this.base = theirs.doc.blocks;
    this.own = null;
    this.dirty = true;
    this.loads++;
    this.notice = r.clashes.length
      ? `${r.clashes.length === 1 ? "One passage was" : `${r.clashes.length} passages were`} changed both here and elsewhere. Yours ${r.clashes.length === 1 ? "is" : "are"} in the draft; the other version is in the history.`
      : "Changes made elsewhere were added to this draft.";
    this.keepHere();
    this.changed();
  }

  /** Looks for work saved elsewhere, such as Claude's through `lit write`. */
  async look(): Promise<void> {
    if (this.mode === "browser" || this.busy || this.gone) return;
    if (this.dirty) return this.flush();
    let a: Answer;
    try {
      a = await call(`/api/write?doc=${this.doc.id}&rev=${this.rev}`);
    } catch {
      return;
    }
    if (a.status !== 200 || !a.data?.doc || this.dirty || this.busy) return;
    const theirs = { doc: a.data.doc, steps: a.data.steps } as StoredDraft;
    if (theirs.doc.rev <= this.rev) return;
    const { rev, updated_at: _at, ...doc } = theirs.doc;
    const changedText = doc.blocks.length !== this.doc.blocks.length || doc.blocks.some((b, i) => b.id !== this.doc.blocks[i]!.id || !sameBlock(b, this.doc.blocks[i]));
    this.doc = doc;
    this.rev = rev;
    this.base = doc.blocks;
    this.steps = theirs.steps;
    this.own = null;
    if (changedText) this.loads++;
    this.changed();
  }

  async remove(passcode?: string): Promise<boolean> {
    if (this.mode === "browser") {
      const all = localDrafts();
      delete all[this.doc.id];
      writeJson(LOCAL, all);
    } else if (this.rev > 0) {
      const a = await call("/api/write", { remove: this.doc.id }, passcode);
      if (a.status !== 200) {
        this.fail(a.status === 401 && !a.signedOut ? "passcode" : "error", a.status === 401 ? "Enter the sync passcode first." : failure(a));
        return false;
      }
    }
    this.gone = true;
    this.close();
    writeJson(waitingKey(this.doc.id), null);
    return true;
  }

  /** Leaving the draft: sends what is waiting and stops the timers. */
  close() {
    const unsent = this.dirty && !this.gone && this.save !== "passcode";
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    if (unsent) void this.flush();
  }
}

type Notes = Pick<WriteStep["changes"][number], "asked" | "note" | "kept">;
const pickNotes = (c?: Notes): Notes => (c ? { ...(c.asked !== undefined ? { asked: c.asked } : {}), ...(c.note ? { note: c.note } : {}), kept: c.kept } : {});
