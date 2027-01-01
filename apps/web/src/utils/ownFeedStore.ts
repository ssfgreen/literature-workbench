// The owner's feed: its highlights and the record of what was shown and answered, from /api/own-feed.
// A change shows at once, is kept in the browser until the database has it, and is sent shortly after.
// With no database the browser's copy of the record is all there is. One store for the app, kept while
// the page lives, so coming back from a paper finds the feed as it was left.
import { useSyncExternalStore } from "react";
import { isMemoryDay } from "@lit-workbench/core/memory";
import { isLiveDataSource } from "./dataSource.ts";
import type { FeedHighlight } from "./ownFeed.ts";
import { classifyGet } from "./storeStatus.ts";
import { syncPasscodeHeaders } from "./syncAuth.ts";
import { timeoutSignal } from "./timeoutSignal.ts";

/** What happened to an item on a day: [item id, kind, YYYY-MM-DD]. */
export type FeedEvent = readonly [item: string, kind: string, day: string];
/** A change to the record. A removal without a day takes every event of the kind. */
export interface FeedOp {
  op: "add" | "remove";
  item: string;
  kind: string;
  day?: string;
}

export interface OwnFeedData {
  status: "loading" | "ready" | "error";
  highlights: readonly FeedHighlight[];
  events: readonly FeedEvent[];
  /** "passcode": the database wants the sync passcode before it keeps anything. */
  saved: "browser" | "database" | "passcode" | "error";
}

export const OWN_FEED_KEY = "lit_own_feed_v1";
const SEND_AFTER_MS = 1500;
const MAX_CHANGES = 500;

// ---- Pure parts ---------------------------------------------------------------------------------

/** The record with changes laid over it, in order. */
export function applyFeedOps(events: readonly FeedEvent[], ops: readonly FeedOp[]): FeedEvent[] {
  let out = [...events];
  for (const o of ops) {
    const same = (e: FeedEvent) => e[0] === o.item && e[1] === o.kind && (o.day === undefined || e[2] === o.day);
    if (o.op === "remove") out = out.filter((e) => !same(e));
    else if (o.day && !out.some(same)) out.push([o.item, o.kind, o.day]);
  }
  return out;
}

/** The changes still to send, with a new one: it replaces what it makes pointless. */
export function queueFeedOp(ops: readonly FeedOp[], next: FeedOp): FeedOp[] {
  const moot = (o: FeedOp) => o.item === next.item && o.kind === next.kind && (next.day === undefined || o.day === next.day);
  return [...ops.filter((o) => !moot(o)), next];
}

/**
 * The next request. The server does the removals of a request before its additions, so the changes are
 * cut where a removal comes after an addition to the same item and kind.
 */
export function nextFeedWrite(ops: readonly FeedOp[]): { body: { add: Array<Omit<FeedOp, "op">>; remove: Array<Omit<FeedOp, "op">> }; sent: FeedOp[] } | null {
  const sent: FeedOp[] = [];
  for (const o of ops.slice(0, MAX_CHANGES)) {
    if (o.op === "remove" && sent.some((s) => s.op === "add" && s.item === o.item && s.kind === o.kind)) break;
    sent.push(o);
  }
  if (!sent.length) return null;
  const of = (op: FeedOp["op"]) => sent.filter((s) => s.op === op).map(({ item, kind, day }) => ({ item, kind, ...(day ? { day } : {}) }));
  return { body: { add: of("add"), remove: of("remove") }, sent };
}

const asEvent = (v: unknown): FeedEvent | null => (Array.isArray(v) && typeof v[0] === "string" && typeof v[1] === "string" && isMemoryDay(v[2]) ? [v[0], v[1], v[2]] : null);
const asOp = (v: unknown): FeedOp | null => {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || typeof o.item !== "string" || typeof o.kind !== "string") return null;
  const day = isMemoryDay(o.day) ? o.day : undefined;
  if (o.op === "remove") return { op: "remove", item: o.item, kind: o.kind, ...(day ? { day } : {}) };
  return o.op === "add" && day ? { op: "add", item: o.item, kind: o.kind, day } : null;
};
const listOf = <T>(v: unknown, one: (x: unknown) => T | null): T[] => (Array.isArray(v) ? v.map(one).filter((x): x is NonNullable<typeof x> => x !== null) : []) as T[];

/** What the browser kept, tolerating anything stored there. */
export function parseStoredFeed(raw: string | null): { events: FeedEvent[]; ops: FeedOp[] } {
  try {
    const v = JSON.parse(raw ?? "null") as Record<string, unknown> | null;
    return { events: listOf(v?.events, asEvent), ops: listOf(v?.ops, asOp) };
  } catch {
    return { events: [], ops: [] };
  }
}

// ---- The store ----------------------------------------------------------------------------------

let data: OwnFeedData = { status: "loading", highlights: [], events: [], saved: "browser" };
/** The record as the database last gave it, without the changes in `ops`. */
let base: readonly FeedEvent[] = [];
let ops: FeedOp[] = [];
let configured = false;
let reading: Promise<void> | null = null;
let sending = false;
let timer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

const set = (patch: Partial<OwnFeedData>) => {
  data = { ...data, ...patch };
  for (const l of [...listeners]) l();
};
const keep = () => {
  try {
    localStorage.setItem(OWN_FEED_KEY, JSON.stringify({ events: base, ops }));
  } catch {
    // Storage full or blocked: what is not sent yet lives for this visit only.
  }
};
const kept = () => {
  try {
    return parseStoredFeed(localStorage.getItem(OWN_FEED_KEY));
  } catch {
    return parseStoredFeed(null);
  }
};

/** Reads the feed's material again. What is on screen stays until the answer is here. */
export function loadOwnFeed(): Promise<void> {
  reading ??= (async () => {
    if (data.status !== "ready") {
      const stored = kept();
      base = stored.events;
      ops = stored.ops;
      set({ status: "loading", events: applyFeedOps(base, ops) });
    }
    if (!isLiveDataSource()) return set({ status: "ready" });
    try {
      const res = await fetch("/api/own-feed", { signal: timeoutSignal(30000) });
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const kind = classifyGet(res.status, body);
      if (kind === "unconfigured") return set({ status: "ready" });
      if (kind === "failed" || !body) throw new Error("failed");
      configured = true;
      base = listOf(body.events, asEvent);
      keep();
      set({ status: "ready", highlights: Array.isArray(body.highlights) ? (body.highlights as FeedHighlight[]) : [], events: applyFeedOps(base, ops), ...(ops.length ? {} : { saved: "database" }) });
      if (ops.length) void send();
    } catch {
      // A feed that is already on screen stays.
      if (data.status !== "ready") set({ status: "error" });
    }
  })().finally(() => (reading = null));
  return reading;
}

async function send(passcode?: string, leaving = false): Promise<void> {
  if (timer) clearTimeout(timer);
  timer = null;
  if (!configured || sending) return;
  const write = nextFeedWrite(ops);
  if (!write) return;
  sending = true;
  let ok = false;
  try {
    const res = await fetch("/api/own-feed", { method: "POST", keepalive: leaving, headers: { "Content-Type": "application/json", ...syncPasscodeHeaders(passcode) }, body: JSON.stringify(write.body) });
    ok = res.ok;
    if (ok) {
      base = applyFeedOps(base, write.sent);
      ops = ops.filter((o) => !write.sent.includes(o));
      keep();
    }
    set({ saved: ok ? "database" : res.status === 401 ? "passcode" : "error" });
  } catch {
    set({ saved: "error" });
  } finally {
    sending = false;
  }
  if (ok && ops.length) void send();
}

function change(op: FeedOp): void {
  ops = queueFeedOp(ops, op);
  if (!configured) {
    // Nothing to send to: the record is kept as it is.
    if (data.status === "ready") {
      base = applyFeedOps(base, ops);
      ops = [];
    }
  } else timer ??= setTimeout(() => void send(), SEND_AFTER_MS);
  keep();
  set({ events: applyFeedOps(base, ops) });
}

/** Notes that `kind` happened to an item on `day`. */
export const addFeedEvent = (item: string, kind: string, day: string): void => change({ op: "add", item, kind, day });
/** Takes it back: on `day`, or whenever it was. */
export const removeFeedEvent = (item: string, kind: string, day?: string): void => change({ op: "remove", item, kind, ...(day ? { day } : {}) });
export const submitFeedPasscode = (passcode: string): void => void send(passcode);

if (typeof document !== "undefined")
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && ops.length) void send(undefined, true);
  });

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
const current = () => data;
export const useOwnFeed = (): OwnFeedData => useSyncExternalStore(subscribe, current, current);
