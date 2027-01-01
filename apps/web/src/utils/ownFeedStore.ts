// The owner's feed: its highlights and the record of what was shown and answered, from /api/own-feed.
// A change shows at once, is kept in the browser until the database has it, and is sent shortly after.
// With no database the browser's copy of the record is all there is. One store for the app, kept while
// the page lives, so coming back from a paper finds the feed as it was left.
import { useSyncExternalStore } from "react";
import { isMemoryDay } from "@lit-workbench/core/memory";
import { isLiveDataSource } from "./dataSource.ts";
import type { FeedHighlight } from "./ownFeed.ts";
import { isSignedOut } from "./signedOut.ts";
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
  /** There is no database, so there are no highlights to read. */
  noDatabase?: boolean;
}

export const OWN_FEED_KEY = "lit_own_feed_v1";
/** Changes with every write the database took, in any tab, so that a read begun before one is known to be old. */
const REV_KEY = "lit_own_feed_rev_v1";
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
export function nextFeedWrite(ops: readonly FeedOp[], max = MAX_CHANGES): { body: { add: Array<Omit<FeedOp, "op">>; remove: Array<Omit<FeedOp, "op">> }; sent: FeedOp[] } | null {
  const sent: FeedOp[] = [];
  for (const o of ops.slice(0, max)) {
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
/** How many changes go in one request: fewer while looking for one that the server refuses. */
let limit = MAX_CHANGES;
/** The browser does not take what is stored: this tab's own copy is then the one that counts. */
let blocked = false;
let writes = 0;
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
    blocked = true;
  }
};
/** Takes up what another tab stored meanwhile: the browser has one record, shared by its tabs. */
const takeStored = () => {
  if (blocked) return;
  try {
    const raw = localStorage.getItem(OWN_FEED_KEY);
    if (raw !== null) ({ events: base, ops } = parseStoredFeed(raw));
  } catch {
    blocked = true;
  }
};
const revision = (): string => {
  try {
    return `${writes}|${localStorage.getItem(REV_KEY) ?? ""}`;
  } catch {
    return String(writes);
  }
};
const wrote = () => {
  writes++;
  try {
    localStorage.setItem(REV_KEY, Math.random().toString(36).slice(2));
  } catch {
    // This tab's own count is enough for its own reads.
  }
};

async function readFeed(): Promise<void> {
  const got = async (url: string) => {
    const res = await fetch(url, { signal: timeoutSignal(30000) });
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    const kind = classifyGet(res.status, body);
    if (kind === "failed" || (kind === "ok" && !body)) throw new Error("failed");
    return kind === "ok" ? body : null;
  };
  let rev = revision();
  const body = await got("/api/own-feed");
  if (!body) return set({ status: "ready", noDatabase: true });
  let events = body.events;
  // An answer saved while this was read may not be in it.
  for (let i = 0; i < 3 && rev !== revision(); i++) {
    rev = revision();
    events = (await got("/api/own-feed?events=1"))?.events;
  }
  configured = true;
  takeStored();
  if (rev === revision()) base = listOf(events, asEvent);
  keep();
  set({ status: "ready", highlights: Array.isArray(body.highlights) ? (body.highlights as FeedHighlight[]) : [], events: applyFeedOps(base, ops), ...(ops.length ? {} : { saved: "database" }) });
  if (ops.length) void send();
}

/** Reads the feed's material again. What is on screen stays until the answer is here. */
export function loadOwnFeed(): Promise<void> {
  reading ??= (async () => {
    if (data.status !== "ready") {
      takeStored();
      set({ status: "loading", events: applyFeedOps(base, ops) });
    }
    if (!isLiveDataSource()) return set({ status: "ready", noDatabase: true });
    try {
      await readFeed();
    } catch {
      // A feed that is already on screen stays.
      if (data.status !== "ready") set({ status: "error" });
    }
  })().finally(() => (reading = null));
  return reading;
}

const sameOp = (a: FeedOp, b: FeedOp) => a.op === b.op && a.item === b.item && a.kind === b.kind && a.day === b.day;

async function send(passcode?: string, leaving = false): Promise<void> {
  if (timer) clearTimeout(timer);
  timer = null;
  if (!configured || sending) return;
  takeStored();
  const write = nextFeedWrite(ops, limit);
  if (!write) return;
  sending = true;
  let again = false;
  try {
    const res = await fetch("/api/own-feed", { method: "POST", signal: timeoutSignal(15000), keepalive: leaving, headers: { "Content-Type": "application/json", ...syncPasscodeHeaders(passcode) }, body: JSON.stringify(write.body) });
    // One change it will never take must not hold up the rest: halve until it is alone, then drop it.
    const refused = res.status === 400;
    if (refused && write.sent.length > 1) {
      limit = Math.ceil(write.sent.length / 2);
      again = true;
    } else if (res.ok || refused) {
      takeStored();
      if (res.ok) {
        base = applyFeedOps(base, write.sent);
        wrote();
      } else limit = MAX_CHANGES;
      ops = ops.filter((o) => !write.sent.some((s) => sameOp(s, o)));
      if (!ops.length) limit = MAX_CHANGES;
      keep();
      again = ops.length > 0;
      set({ saved: "database", events: applyFeedOps(base, ops) });
    } else set({ saved: res.status === 401 && !isSignedOut(res) ? "passcode" : "error" });
  } catch {
    set({ saved: "error" });
  } finally {
    sending = false;
  }
  if (again) void send();
}

function change(op: FeedOp): void {
  takeStored();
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

if (typeof window !== "undefined")
  window.addEventListener("storage", (e) => {
    if (e.key !== OWN_FEED_KEY || data.status === "loading") return;
    takeStored();
    set({ events: applyFeedOps(base, ops) });
  });

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
const current = () => data;
export const useOwnFeed = (): OwnFeedData => useSyncExternalStore(subscribe, current, current);
