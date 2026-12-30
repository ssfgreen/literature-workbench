// The Memory feature's data (docs/specs/memory.md): the owner's prompts and their schedule, from
// /api/memory. One store for the whole app, since the count, the composer, the page and each paper's
// list all read it. The browser keeps the last prompts the database gave and, beside them, every change
// not yet in it, in order; what is shown is the one laid over the other. So a change is never lost to a
// slow request or a second tab, and with no database the browser's copy is all there is.
import { useSyncExternalStore } from "react";
import {
  MEMORY_LIMITS,
  MEMORY_MAX_LEVEL,
  MEMORY_SOURCE_KINDS,
  gradeSchedule,
  isMemoryDay,
  isReviewable,
  newSchedule,
  sessionOrder,
  studyDay,
  type GradeOutcome,
  type MemoryDay,
  type MemoryGrade,
  type MemorySchedule,
  type MemorySourceKind,
} from "@lit-workbench/core/memory";
import { isLiveDataSource } from "./dataSource.ts";
import type { ComposerRequest, Memory, MemoryOp, MemoryPrompt, MemorySaved, MemoryStats, PromptSource, StoredMemory } from "./memoryTypes.ts";
import { isSignedOut } from "./signedOut.ts";
import { syncPasscodeHeaders } from "./syncAuth.ts";
import { timeoutSignal } from "./timeoutSignal.ts";

export const MEMORY_KEY = "lit_memory_v1";
/** Changes each time a write's answer is taken, so that a slower read begun before it is not. */
export const MEMORY_REV_KEY = "lit_memory_rev_v1";
/** Which tab is sending, and until when: two tabs never send at once, so an old edit cannot land last. */
export const MEMORY_LEASE_KEY = "lit_memory_sending_v1";
/** How long a grade can be undone. */
export const MEMORY_HOLD_MS = 10_000;
/** The database is read again when the page is shown, at most this often. */
export const MEMORY_REFRESH_MS = 60_000;
const WRITE_TIMEOUT_MS = 15_000;
/** A little longer than a write may take. A tab that dies while sending is waited for no longer. */
const LEASE_MS = 16_000;
/** Browsers refuse a keepalive request (one that outlives its page) with a body over 64 KB. */
const KEEPALIVE_MAX = 60_000;

// ---------------------------------------------------------------------------------------------
// Pure parts
// ---------------------------------------------------------------------------------------------

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const whole = (v: unknown, min: number): number | null => (typeof v === "number" && Number.isInteger(v) && v >= min ? v : null);

function asSchedule(r: Record<string, unknown>, fallback: MemoryDay): MemorySchedule {
  const due = isMemoryDay(r.due_on) ? r.due_on : fallback;
  return {
    level: Math.min(MEMORY_MAX_LEVEL, whole(r.level, 0) ?? 0),
    due_on: due,
    anchor_on: isMemoryDay(r.anchor_on) ? r.anchor_on : fallback,
    reviews: whole(r.reviews, 0) ?? 0,
    lapses: whole(r.lapses, 0) ?? 0,
  };
}

/** One prompt, kept or sent: null without its id, its paper or its words; anything else is mended. */
function asPrompt(raw: unknown): MemoryPrompt | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (!str(r.id) || !str(r.paper_id) || !str(r.question) || !str(r.answer)) return null;
  const written = str(r.created_at).slice(0, 10);
  return {
    id: str(r.id),
    paper_id: str(r.paper_id),
    paper_label: str(r.paper_label),
    paper_title: str(r.paper_title),
    question: str(r.question),
    answer: str(r.answer),
    source_kind: MEMORY_SOURCE_KINDS.includes(r.source_kind as MemorySourceKind) ? (r.source_kind as MemorySourceKind) : "paper",
    source_ref: str(r.source_ref) || null,
    quote: str(r.quote),
    page: whole(r.page, 1),
    at: whole(r.at, 0),
    origin: r.origin === "agent_draft" ? "agent_draft" : "owner",
    state: r.state === "paused" || r.state === "draft" ? r.state : "active",
    ...asSchedule(r, isMemoryDay(written) ? written : "2000-01-01"),
    created_at: str(r.created_at),
    updated_at: str(r.updated_at),
  };
}

function asOp(raw: unknown): MemoryOp | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.op === "save") {
    const prompt = asPrompt(r.prompt);
    return prompt && isMemoryDay(r.day) ? { op: "save", prompt, day: r.day, ...(r.edit === true ? { edit: true as const } : {}) } : null;
  }
  if (!str(r.id)) return null;
  if (r.op === "remove") return { op: "remove", id: str(r.id) };
  if (r.op !== "grade" || !str(r.review_id) || !isMemoryDay(r.day) || (r.grade !== "remembered" && r.grade !== "forgotten")) return null;
  return {
    op: "grade",
    review_id: str(r.review_id),
    id: str(r.id),
    grade: r.grade,
    day: r.day,
    at: str(r.at),
    ...(r.held === true ? { held: true } : {}),
    ...(r.held === true && r.before && typeof r.before === "object" ? { before: asSchedule(r.before as Record<string, unknown>, r.day) } : {}),
  };
}

const present = <T>(v: T | null): v is T => v !== null;
const asPrompts = (raw: unknown): MemoryPrompt[] => (Array.isArray(raw) ? raw : []).map(asPrompt).filter(present);

/** Reads what the browser kept, tolerating anything stored there. */
export function parseStoredMemory(raw: string | null): StoredMemory {
  try {
    const v = JSON.parse(raw ?? "null") as Record<string, unknown> | null;
    if (v && typeof v === "object") return { prompts: asPrompts(v.prompts), ops: (Array.isArray(v.ops) ? v.ops : []).map(asOp).filter(present) };
  } catch {
    // Unreadable: start empty.
  }
  return { prompts: [], ops: [] };
}

/**
 * The prompts with changes laid over them, in order, as the API would apply them. A change the prompts
 * already hold alters nothing: a grade on or before the day of the last counted one is not counted.
 */
export function applyOps(prompts: readonly MemoryPrompt[], ops: readonly MemoryOp[]): MemoryPrompt[] {
  const byId = new Map(prompts.map((p) => [p.id, p]));
  for (const op of ops) {
    if (op.op === "remove") byId.delete(op.id);
    else if (op.op === "save") {
      const old = byId.get(op.prompt.id);
      if (!old && op.edit) continue;
      // A save never moves the schedule of a prompt that is already there.
      byId.set(
        op.prompt.id,
        old
          ? { ...op.prompt, origin: old.origin, created_at: old.created_at, level: old.level, due_on: old.due_on, anchor_on: old.anchor_on, reviews: old.reviews, lapses: old.lapses }
          : { ...op.prompt, ...newSchedule(op.day) }
      );
    } else {
      const p = byId.get(op.id);
      if (!p || !isReviewable(p)) continue;
      const { counted, next } = gradeSchedule(p, op.grade, op.day);
      if (counted) byId.set(p.id, { ...p, ...next });
    }
  }
  return [...byId.values()];
}

const idOf = (op: MemoryOp): string => (op.op === "save" ? op.prompt.id : op.id);
/** What tells one change from another. A save edited again since it was sent is a different change. */
const keyOf = (op: MemoryOp): string => (op.op === "save" ? `s:${JSON.stringify(op)}` : op.op === "grade" ? `g:${op.review_id}` : `r:${op.id}`);

/**
 * The next request to send, null when there is nothing. The API applies a request's saves, then its
 * grades, then its removals, so a save that follows a grade of the same prompt (graded, then paused)
 * waits for the request after. Held grades and `refused` changes are left out, and so is whatever
 * follows them for the same prompt.
 */
export function nextMemoryWrite(
  local: StoredMemory,
  { limit = MEMORY_LIMITS.changes, refused }: { limit?: number; refused?: ReadonlySet<string> } = {}
): { body: Record<string, unknown>; sent: MemoryOp[] } | null {
  const sent: MemoryOp[] = [];
  const waiting = new Set<string>();
  const touched = new Set<string>();
  for (const op of local.ops) {
    if (sent.length >= limit) break;
    const id = idOf(op);
    if (waiting.has(id)) continue;
    if ((op.op === "grade" && op.held) || refused?.has(keyOf(op)) || (op.op === "save" && touched.has(id))) {
      waiting.add(id);
      continue;
    }
    touched.add(id);
    sent.push(op);
  }
  if (!sent.length) return null;
  const save: Record<string, unknown>[] = [];
  const grade: Record<string, unknown>[] = [];
  const remove: string[] = [];
  for (const op of sent) {
    if (op.op === "remove") remove.push(op.id);
    else if (op.op === "grade") grade.push({ review_id: op.review_id, id: op.id, grade: op.grade, day: op.day, at: op.at });
    else {
      const { id, paper_id, paper_label, paper_title, question, answer, source_kind, source_ref, quote, page, at, state } = op.prompt;
      save.push({ id, paper_id, paper_label, paper_title, question, answer, source_kind, source_ref, quote, page, at, ...(state === "draft" ? {} : { state }), day: op.day, ...(op.edit ? { edit: true } : {}) });
    }
  }
  return { body: { ...(save.length ? { save } : {}), ...(grade.length ? { grade } : {}), ...(remove.length ? { remove } : {}) }, sent };
}

/** The prompts to review today, in session order, all of them. */
export function dueOf(prompts: readonly MemoryPrompt[], today: MemoryDay): MemoryPrompt[] {
  return sessionOrder(prompts, today, { limit: prompts.length });
}

// ---------------------------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------------------------

/** What the store needs from its page, passed in so that the tests can run two tabs over one storage. */
export interface MemoryDeps {
  storage: () => Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  now: () => Date;
  live: () => boolean;
  /** Calls back when the page is hidden, shown (or back online), when another tab writes, and now and then. */
  watch: (on: { hide: () => void; show: () => void; stored: () => void; tick: () => void }) => void;
}

export interface MemoryStore {
  get: () => Memory;
  subscribe: (listener: () => void) => () => void;
}

const random = (): string => Math.random().toString(36).slice(2, 10).padEnd(8, "0");

export function createMemoryStore(deps: MemoryDeps): MemoryStore {
  const tab = random();
  const newId = (kind: string): string => `${kind}${deps.now().getTime().toString(36)}${random()}`;
  const listeners = new Set<() => void>();
  let ready = false;
  let saved: MemorySaved = "browser";
  let stats: MemoryStats | null = null;
  let composer: ComposerRequest | null = null;

  let started = false;
  let configured = false;
  /** The last read got no answer: it is tried again before long. */
  let failed = false;
  let problem: string | null = null;
  let reading = false;
  let lastRead = -Infinity;
  let sending = false;
  let passcode: string | undefined;
  /** This tab's last grade, while it can still be undone. */
  let heldReview: string | null = null;
  let holdTimer: ReturnType<typeof setTimeout> | null = null;
  let leaseTimer: ReturnType<typeof setTimeout> | null = null;
  /** Changes the server would not take. They stay in this browser and are tried again later. */
  const refused = new Set<string>();
  let limit: number = MEMORY_LIMITS.changes;

  // --- the browser's copy ---

  /** The copy for this visit, used when storage is blocked or full. */
  let spare: StoredMemory | null = null;
  const item = (key: string): string | null => {
    try {
      return deps.storage()?.getItem(key) ?? null;
    } catch {
      return null;
    }
  };
  const setItem = (key: string, value: string): boolean => {
    try {
      const s = deps.storage();
      s?.setItem(key, value);
      return !!s;
    } catch {
      return false;
    }
  };
  const readLocal = (): StoredMemory => spare ?? parseStoredMemory(item(MEMORY_KEY));
  /** Every change goes through here: read what is kept now (another tab may have written), change it, write it. */
  const change = (fn: (now: StoredMemory) => StoredMemory): void => {
    const next = fn(readLocal());
    const text = JSON.stringify(next);
    if (!spare && text === item(MEMORY_KEY)) return;
    spare = setItem(MEMORY_KEY, text) ? null : next;
  };

  // --- what is shown ---

  const build = (): Memory => {
    const local = readLocal();
    const prompts = applyOps(local.prompts, local.ops);
    const today = studyDay(deps.now());
    const papers = new Map<string, MemoryPrompt[]>();
    for (const p of prompts) papers.set(p.paper_id, [...(papers.get(p.paper_id) ?? []), p]);
    return { ready, saved, problem: saved === "error" ? problem : null, unread: failed && !configured, today, prompts, due: dueOf(prompts, today), stats, byPaper: (id) => papers.get(id) ?? NONE, composer, ...actions };
  };
  let shown: Memory | null = null;
  const get = (): Memory => (shown ??= build());
  const emit = (): void => {
    shown = null;
    for (const l of [...listeners]) l();
  };

  // --- the database ---

  /** Takes the server's prompts; the changes still to send stay, apart from those just sent. */
  const take = (body: Record<string, unknown>, sent: readonly MemoryOp[]): void => {
    const done = new Set(sent.map(keyOf));
    change((now) => ({ prompts: asPrompts(body.prompts), ops: now.ops.filter((o) => !done.has(keyOf(o))) }));
    const s = body.stats as Partial<MemoryStats> | null | undefined;
    stats = s && typeof s.counted_30 === "number" && typeof s.remembered_30 === "number" ? { counted_30: s.counted_30, remembered_30: s.remembered_30 } : null;
  };
  const savedNow = (): MemorySaved => (readLocal().ops.some((o) => refused.has(keyOf(o))) ? "error" : "database");
  const isAnswer = (res: Response, body: Record<string, unknown> | null): boolean => res.ok && body?.configured === true && Array.isArray(body.prompts);

  const read = async (): Promise<void> => {
    if (reading) return;
    if (!deps.live()) {
      ready = true;
      return emit();
    }
    reading = true;
    lastRead = deps.now().getTime();
    const rev = item(MEMORY_REV_KEY);
    try {
      const res = await deps.fetch("/api/memory", { signal: timeoutSignal(20000) });
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (body && isAnswer(res, body)) {
        configured = true;
        // A write answered since this read began knows more than it does.
        if (item(MEMORY_REV_KEY) === rev) take(body, []);
        refused.clear();
        failed = false;
        if (saved === "browser" || !nextMemoryWrite(readLocal())) saved = savedNow();
      } else {
        // No database, or a static copy of the site, whose answer is a missing page or its own first page.
        const none = body ? res.ok && body.configured === false : res.ok || res.status === 404;
        failed = !none;
        if (none && !configured) saved = "browser";
      }
    } catch {
      // Offline, or no answer in time: the browser's copy is all there is for now.
      failed = true;
    } finally {
      if (failed && !configured) saved = "error";
      reading = false;
      ready = true;
      emit();
    }
    void send();
  };

  /** True when this tab may send. The mark expires by itself, so a closed tab blocks no one for long. */
  const takeLease = (): boolean => {
    const now = deps.now().getTime();
    const [owner, until] = (item(MEMORY_LEASE_KEY) ?? "").split(":");
    const left = Number(until) - now;
    if (owner && owner !== tab && left > 0 && left <= LEASE_MS) {
      leaseTimer ??= setTimeout(() => {
        leaseTimer = null;
        void send();
      }, left + 50);
      return false;
    }
    setItem(MEMORY_LEASE_KEY, `${tab}:${now + LEASE_MS}`);
    return true;
  };
  const dropLease = (): void => {
    if (!item(MEMORY_LEASE_KEY)?.startsWith(`${tab}:`)) return;
    try {
      deps.storage()?.removeItem(MEMORY_LEASE_KEY);
    } catch {
      // It expires.
    }
  };

  const send = async (): Promise<void> => {
    if (!configured || sending) return;
    const write = nextMemoryWrite(readLocal(), { limit, refused });
    if (!write || !takeLease()) return;
    sending = true;
    const typed = passcode;
    passcode = undefined;
    let again = false;
    try {
      const text = JSON.stringify(write.body);
      const res = await deps.fetch("/api/memory", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...syncPasscodeHeaders(typed) },
        body: text,
        // Closing the page does not stop a request already on its way.
        keepalive: new TextEncoder().encode(text).length <= KEEPALIVE_MAX,
        signal: timeoutSignal(WRITE_TIMEOUT_MS),
      });
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      problem = null;
      // An expired sign-in is not a missing passcode: the banner asks for the sign-in.
      if (res.status === 401) saved = isSignedOut(res) ? "error" : "passcode";
      else if (body && isAnswer(res, body)) {
        take(body, write.sent);
        setItem(MEMORY_REV_KEY, random());
        limit = Math.min(MEMORY_LIMITS.changes, limit * 2);
        saved = savedNow();
        again = true;
      } else if (res.ok && body?.configured === false) {
        configured = false;
        saved = "browser";
      } else {
        saved = "error";
        if (res.status === 400 || res.status === 413 || res.status === 422) {
          // Something in the request will not do, and the whole of it was turned away. Halving finds
          // the change at fault, which is set aside so that the others go through.
          if (write.sent.length > 1) limit = Math.floor(write.sent.length / 2);
          else {
            refused.add(keyOf(write.sent[0]));
            problem = str(body?.error) || null;
            limit = MEMORY_LIMITS.changes;
          }
          again = true;
        }
      }
    } catch {
      saved = "error";
    } finally {
      sending = false;
      dropLease();
      emit();
    }
    // Changes made while this was on its way, or a passcode typed meanwhile.
    if (again || passcode) void send();
  };

  // --- holding a grade ---

  /** Lets held grades be sent: all of them, or only those that have been held for their full time. */
  const release = (all: boolean): void => {
    const now = deps.now().getTime();
    change((local) => ({
      ...local,
      ops: local.ops.map((o) => {
        if (o.op !== "grade" || !o.held) return o;
        const age = now - Date.parse(o.at);
        if (!all && age >= 0 && age < MEMORY_HOLD_MS) return o;
        const { held: _held, before: _before, ...rest } = o;
        return rest;
      }),
    }));
    if (all) heldReview = null;
  };
  const hold = (): void => {
    if (holdTimer) clearTimeout(holdTimer);
    holdTimer = setTimeout(() => {
      holdTimer = null;
      flush();
    }, MEMORY_HOLD_MS);
  };
  const flush = (): void => {
    if (holdTimer) clearTimeout(holdTimer);
    holdTimer = null;
    release(true);
    emit();
    void send();
  };

  // --- what the owner does ---

  const current = (id: string): MemoryPrompt | undefined => {
    const local = readLocal();
    return applyOps(local.prompts, local.ops).find((p) => p.id === id);
  };
  /** Queues a save, in place of one still waiting unless the prompt was graded in between. */
  const queueSave = (prompt: MemoryPrompt, edit = false): void => {
    change((now) => {
      const last = now.ops.filter((o) => idOf(o) === prompt.id).at(-1);
      if (last?.op === "save") return { ...now, ops: now.ops.map((o) => (o === last ? { ...last, prompt } : o)) };
      return { ...now, ops: [...now.ops, { op: "save", prompt, day: studyDay(deps.now()), ...(edit ? { edit: true as const } : {}) }] };
    });
    emit();
    void send();
  };

  const add = (source: PromptSource, question: string, answer: string): string => {
    const q = question.trim().slice(0, MEMORY_LIMITS.question);
    const a = answer.trim().slice(0, MEMORY_LIMITS.answer);
    if (!q || !a) return "";
    const now = deps.now();
    const ref = source.ref ?? null;
    const prompt: MemoryPrompt = {
      id: newId("p"),
      paper_id: source.paper_id,
      paper_label: (source.paper_label ?? "").slice(0, MEMORY_LIMITS.label),
      paper_title: (source.paper_title ?? "").slice(0, MEMORY_LIMITS.title),
      question: q,
      answer: a,
      source_kind: source.kind,
      source_ref: ref && ref.length <= MEMORY_LIMITS.ref ? ref : null,
      quote: source.kind === "paper" ? "" : (source.quote ?? "").trim().slice(0, MEMORY_LIMITS.quote),
      page: whole(source.page, 1),
      at: whole(source.at, 0),
      origin: "owner",
      state: "active",
      ...newSchedule(studyDay(now)),
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    };
    queueSave(prompt);
    return prompt.id;
  };

  const update: Memory["update"] = (id, patch) => {
    const p = current(id);
    if (!p) return;
    queueSave({
      ...p,
      question: patch.question?.trim().slice(0, MEMORY_LIMITS.question) || p.question,
      answer: patch.answer?.trim().slice(0, MEMORY_LIMITS.answer) || p.answer,
      state: patch.state ?? p.state,
      updated_at: deps.now().toISOString(),
    }, true);
  };

  const remove = (id: string): void => {
    change((now) => ({ ...now, ops: [...now.ops.filter((o) => idOf(o) !== id), { op: "remove", id }] }));
    emit();
    void send();
  };

  const grade = (id: string, given: MemoryGrade): GradeOutcome => {
    release(true);
    const now = deps.now();
    const today = studyDay(now);
    const p = current(id);
    let outcome: GradeOutcome;
    if (!p || !isReviewable(p)) {
      // Removed or paused, perhaps in another tab: there is nothing to grade.
      outcome = { next: p ? scheduleOf(p) : newSchedule(today), counted: false, reason: "too_soon" };
    } else {
      outcome = gradeSchedule(scheduleOf(p), given, today);
      const review_id = newId("r");
      change((local) => ({ ...local, ops: [...local.ops, { op: "grade", review_id, id, grade: given, day: today, at: now.toISOString(), held: true, before: scheduleOf(p) }] }));
      heldReview = review_id;
      hold();
    }
    emit();
    void send();
    return outcome;
  };

  const undoGrade = (): boolean => {
    let undone = false;
    // What is shown is worked out from the changes, so taking the grade out puts the prompt back.
    change((now) => {
      const ops = now.ops.filter((o) => !(o.op === "grade" && o.held && o.review_id === heldReview));
      undone = ops.length < now.ops.length;
      return undone ? { ...now, ops } : now;
    });
    heldReview = null;
    if (undone) {
      emit();
      // A change to the same prompt may have been waiting behind the grade.
      void send();
    }
    return undone;
  };

  const compose = (source: PromptSource): void => {
    composer = { source, editId: null };
    emit();
  };
  const edit = (id: string): void => {
    const p = current(id);
    if (!p) return;
    composer = {
      source: { kind: p.source_kind, paper_id: p.paper_id, ref: p.source_ref, quote: p.quote, page: p.page, at: p.at, paper_label: p.paper_label, paper_title: p.paper_title },
      editId: id,
    };
    emit();
  };
  const closeComposer = (): void => {
    composer = null;
    emit();
  };
  const submitPasscode = (typed: string): void => {
    passcode = typed;
    void send();
  };

  const actions = { retry: () => void read(), add, update, remove, grade, undoGrade, flush, submitPasscode, compose, edit, closeComposer };

  const start = (): void => {
    started = true;
    // A grade left held by a page that closed without warning.
    release(false);
    if (readLocal().ops.some((o) => o.op === "grade" && o.held)) hold();
    deps.watch({
      hide: flush,
      show: () => {
        release(false);
        emit();
        if (failed || deps.now().getTime() - lastRead >= MEMORY_REFRESH_MS) void read();
        else void send();
      },
      stored: () => {
        // Another tab has sent what this one could not.
        if (configured && saved !== "database" && !readLocal().ops.length) saved = "database";
        emit();
      },
      tick: () => {
        if (studyDay(deps.now()) !== get().today) emit();
        if (failed) void read();
        else if (saved === "error") void send();
      },
    });
    void read();
  };

  return {
    get,
    subscribe: (listener) => {
      listeners.add(listener);
      if (!started) start();
      return () => void listeners.delete(listener);
    },
  };
}

const NONE: readonly MemoryPrompt[] = [];
const scheduleOf = (p: MemorySchedule): MemorySchedule => ({ level: p.level, due_on: p.due_on, anchor_on: p.anchor_on, reviews: p.reviews, lapses: p.lapses });

const store = createMemoryStore({
  storage: () => globalThis.localStorage ?? null,
  fetch: (url, init) => fetch(url, init),
  now: () => new Date(),
  live: () => isLiveDataSource(),
  watch: ({ hide, show, stored, tick }) => {
    document.addEventListener("visibilitychange", () => (document.visibilityState === "hidden" ? hide() : show()));
    window.addEventListener("pagehide", hide);
    window.addEventListener("online", show);
    window.addEventListener("storage", (e) => {
      if (e.key === MEMORY_KEY || e.key === null) stored();
    });
    // A page left open turns its count over when the study day does.
    setInterval(tick, 60_000);
  },
});

export function useMemory(): Memory {
  return useSyncExternalStore(store.subscribe, store.get);
}

/** How many prompts are due: for the shell, which need not be drawn again at every other change. */
export function useMemoryDueCount(): number {
  return useSyncExternalStore(store.subscribe, () => store.get().due.length);
}

/** Opens the composer on a passage, from code outside React. */
export function composePrompt(source: PromptSource): void {
  store.get().compose(source);
}
