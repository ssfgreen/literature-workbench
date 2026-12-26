import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { timeoutSignal } from "./timeoutSignal";
import { classifyGet, describeFailure } from "./storeStatus";
import { isSignedOut } from "./signedOut";
import { syncPasscodeHeaders } from "./syncAuth";
import { useViewerConfig } from "./useViewerConfig";

// Client state for the reading list. The list lives in the database behind /api/reading-list, so it
// is the same on every browser and device. Where that endpoint does not exist (local dev, a static
// preview, a deployment without database settings) the list is kept in this browser instead.

export type ReadingStatus = "to_read" | "reading" | "done";

export const READING_STATUS_LABELS: Record<ReadingStatus, string> = {
  to_read: "To read",
  reading: "Reading",
  done: "Done",
};

/**
 * How deeply the owner means to read an entry: the plan. Not the paper's read_depth, which records what
 * was read and follows Zotero.
 */
export type ReadingDepth = "full_read" | "structured_skim" | "abstract";

export const READING_DEPTHS: readonly ReadingDepth[] = ["full_read", "structured_skim", "abstract"];

export const READING_DEPTH_LABELS: Record<ReadingDepth, string> = {
  full_read: "Full read",
  structured_skim: "Structured skim",
  abstract: "Abstract",
};

export const READING_DEPTH_HINTS: Record<ReadingDepth, string> = {
  full_read: "Read the whole paper",
  structured_skim: "Abstract, introduction, figures and the one section the note names",
  abstract: "The abstract only: enough to cite it for one sentence",
};

const DEPTHS = new Set<string>(READING_DEPTHS);

/** Common starter project tags offered in tag pickers alongside tags already used on the list. */
export const DEFAULT_PROJECT_TAGS = ["reading", "core"] as const;

export interface ReadingListItem {
  /** Catalogue paper id (a graph node at stage 3 or above). */
  item_id: string;
  added_at: string;
  /** Manual order: lower comes first. Fractional, so a move changes one row. */
  position: number;
  status: ReadingStatus;
  note?: string;
  /** How deeply to read it; unset when not decided. */
  depth?: ReadingDepth;
  /** Project tags such as "reading" or "core". */
  projects: string[];
}

export interface AddReadingListEntry {
  item_id: string;
  projects?: string[];
  note?: string;
  status?: ReadingStatus;
}

/** One change to the list, as the viewer makes it. */
export type ReadingListOp =
  | { type: "add"; id: string; projects?: string[]; note?: string }
  | { type: "remove"; id: string }
  | { type: "status"; id: string; status: ReadingStatus }
  | { type: "note"; id: string; note: string }
  | { type: "depth"; id: string; depth: ReadingDepth | null }
  | { type: "projects"; id: string; projects: string[] }
  | { type: "move"; id: string; ref: string; side: "before" | "after" };

export interface ReadingList {
  /** Rows in manual order. */
  items: ReadingListItem[];
  ids: Set<string>;
  /** Quick lookup by catalogue paper id. */
  byId: Map<string, ReadingListItem>;
  /** Project tags by catalogue paper id, for the "reading list tag" filter. */
  tagsById: Map<string, string[]>;
  /** Distinct project tags in use across the reading list, plus starter defaults. */
  allProjects: string[];
  /** "database": saved for every device. "browser": kept in this browser only. */
  mode: "loading" | "database" | "browser" | "error";
  /** Goes up when notes changed elsewhere (an edit made in Zotero, another device) come in: an editor with nothing unsaved shows them. */
  outside: number;
  /** True while a change is on its way to the database. */
  saving: boolean;
  error?: string;
  /** Set when the deployment has a database that could not be reached: shown until the page is reloaded. */
  loadError?: string;
  /** The last change was refused for want of the sync passcode and waits for it. */
  needPasscode: boolean;
  add: (id: string, projects?: string[], note?: string) => void;
  toggle: (id: string) => void;
  remove: (id: string) => void;
  setStatus: (id: string, status: ReadingStatus) => void;
  setNote: (id: string, note: string) => void;
  /** Set how deeply to read an entry; null clears it. */
  setDepth: (id: string, depth: ReadingDepth | null) => void;
  setProjects: (id: string, projects: string[]) => void;
  /** Add a project tag to a paper (also adding the paper to the reading list if it isn't on it yet). */
  addProject: (id: string, project: string) => void;
  /** Remove a project tag from a reading list item. */
  removeProject: (id: string, project: string) => void;
  /** Toggle a project tag: adds the paper with that tag if not on the list, else toggles the tag on/off. */
  toggleProject: (id: string, project: string) => void;
  /** Put `id` directly before or after the row `ref` in the manual order. */
  move: (id: string, ref: string, side: "before" | "after") => void;
  submitPasscode: (code: string) => void;
  dismissError: () => void;
  /** Load the list again after a failed load. */
  retryLoad: () => void;
  /** Load the list again from the database (after a reading list sync has written to it). */
  reload: () => void;
}

const LOCAL_KEY = "lit_reading_list_v1";
const STATUSES = new Set<string>(["to_read", "reading", "done"]);
const TAG_PATTERN = /^[\w .:/+-]{1,40}$/;
const MAX_PROJECTS = 20;

const byPosition = (a: ReadingListItem, b: ReadingListItem) =>
  a.position - b.position || a.added_at.localeCompare(b.added_at) || a.item_id.localeCompare(b.item_id);

export function normalizeProjects(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const tag = item.trim().replace(/\s+/g, " ");
    if (!tag || !TAG_PATTERN.test(tag)) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= MAX_PROJECTS) break;
  }
  return out;
}

export function mergeProjects(existing: string[], added: string[]): string[] {
  return normalizeProjects([...existing, ...added]);
}

function sameProjects(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

function cleanItems(raw: unknown): ReadingListItem[] {
  if (!Array.isArray(raw)) return [];
  const out: ReadingListItem[] = [];
  for (const r of raw as Array<Record<string, unknown>>) {
    if (!r || typeof r.item_id !== "string" || !STATUSES.has(String(r.status))) continue;
    out.push({
      item_id: r.item_id,
      added_at: typeof r.added_at === "string" ? r.added_at : "",
      position: Number(r.position) || 0,
      status: r.status as ReadingStatus,
      ...(typeof r.note === "string" && r.note ? { note: r.note } : {}),
      ...(typeof r.depth === "string" && DEPTHS.has(r.depth) ? { depth: r.depth as ReadingDepth } : {}),
      projects: normalizeProjects(r.projects),
    });
  }
  return out.sort(byPosition);
}

function readLocal(): ReadingListItem[] {
  try {
    return cleanItems(JSON.parse(localStorage.getItem(LOCAL_KEY) || "[]"));
  } catch {
    return [];
  }
}

function writeLocal(items: ReadingListItem[]): void {
  try {
    localStorage.setItem(LOCAL_KEY, JSON.stringify(items));
  } catch {
    // ignore storage quota errors
  }
}

/** The request body that carries out `op` on `items` (the list before the change); null when it changes nothing. */
export function requestFor(items: ReadingListItem[], op: ReadingListOp): Record<string, unknown> | null {
  const index = items.findIndex((it) => it.item_id === op.id);
  if (op.type === "add") {
    const projects = normalizeProjects(op.projects ?? []);
    const note = op.note?.trim() || undefined;
    if (index === -1) {
      if (projects.length === 0 && !note) return { add: [op.id] };
      return { add: [{ item_id: op.id, ...(projects.length ? { projects } : {}), ...(note ? { note } : {}) }] };
    }
    const merged = mergeProjects(items[index].projects, projects);
    if (sameProjects(merged, items[index].projects)) return null;
    return { add: [{ item_id: op.id, projects }] };
  }
  if (index === -1) return null;
  if (op.type === "remove") return { remove: [op.id] };
  if (op.type === "status") return items[index].status === op.status ? null : { update: [{ item_id: op.id, status: op.status }] };
  if (op.type === "note") return (items[index].note ?? "") === op.note.trim() ? null : { update: [{ item_id: op.id, note: op.note.trim() }] };
  if (op.type === "depth") return (items[index].depth ?? null) === op.depth ? null : { update: [{ item_id: op.id, depth: op.depth }] };
  if (op.type === "projects") {
    const cleaned = normalizeProjects(op.projects);
    return sameProjects(items[index].projects, cleaned) ? null : { update: [{ item_id: op.id, projects: cleaned }] };
  }

  // A move: one new position between the row's new neighbours.
  const rest = items.filter((_, i) => i !== index);
  const refIndex = rest.findIndex((it) => it.item_id === op.ref);
  if (refIndex === -1) return null;
  const target = op.side === "before" ? refIndex : refIndex + 1;
  if (target === index) return null;
  const before = rest[target - 1]?.position;
  const after = rest[target]?.position;
  const position = before === undefined ? (after as number) - 1 : after === undefined ? before + 1 : (before + after) / 2;
  if ((before !== undefined && position <= before) || (after !== undefined && position >= after)) {
    // The gap between the neighbours is used up (or positions tie): number the whole list afresh.
    const reordered = [...rest.slice(0, target), items[index], ...rest.slice(target)];
    return { update: reordered.map((it, i) => ({ item_id: it.item_id, position: i + 1 })) };
  }
  return { update: [{ item_id: op.id, position }] };
}

/** What the list looks like once `body` has been carried out: the same rules as the server. */
export function applyRequest(items: ReadingListItem[], body: Record<string, unknown>, now: string): ReadingListItem[] {
  let next = items.map((it) => ({ ...it, projects: [...it.projects] }));
  const removed = new Set((body.remove as string[] | undefined) ?? []);
  next = next.filter((it) => !removed.has(it.item_id));
  for (const rawEntry of (body.add as Array<string | AddReadingListEntry> | undefined) ?? []) {
    const entry: AddReadingListEntry = typeof rawEntry === "string" ? { item_id: rawEntry } : rawEntry;
    const projects = normalizeProjects(entry.projects ?? []);
    const existing = next.find((it) => it.item_id === entry.item_id);
    if (existing) {
      if (projects.length > 0) existing.projects = mergeProjects(existing.projects, projects);
      continue;
    }
    next.push({
      item_id: entry.item_id,
      added_at: now,
      position: next.reduce((m, it) => Math.max(m, it.position), 0) + 1,
      status: entry.status ?? "to_read",
      ...(entry.note?.trim() ? { note: entry.note.trim() } : {}),
      projects,
    });
  }
  for (const u of (body.update as Array<Partial<ReadingListItem> & { item_id: string }> | undefined) ?? []) {
    const it = next.find((x) => x.item_id === u.item_id);
    if (!it) continue;
    if (u.status !== undefined) it.status = u.status;
    if (u.position !== undefined) it.position = u.position;
    if (u.note !== undefined) {
      if (u.note) it.note = u.note;
      else delete it.note;
    }
    if (u.projects !== undefined) {
      it.projects = normalizeProjects(u.projects);
    }
    const depth = (u as { depth?: ReadingDepth | null }).depth;
    if (depth !== undefined) {
      if (depth) it.depth = depth;
      else delete it.depth;
    }
  }
  return next.sort(byPosition);
}

async function readJson(res: Response): Promise<Record<string, unknown> | null> {
  if (!(res.headers.get("content-type") || "").includes("application/json")) return null;
  return (await res.json()) as Record<string, unknown>;
}

export async function loadReadingList(): Promise<{ available: boolean; failed?: boolean; items: ReadingListItem[]; error?: string }> {
  try {
    const res = await fetch("/api/reading-list", { signal: timeoutSignal(20000) });
    const data = await readJson(res);
    const kind = classifyGet(res.status, data);
    if (kind === "unconfigured") return { available: false, items: [] };
    if (kind === "failed") return { available: false, failed: true, items: [], error: describeFailure("the reading list", String(data?.error ?? `HTTP ${res.status}`), res.status) };
    return { available: true, items: cleanItems(data?.items) };
  } catch (err) {
    return { available: false, failed: true, items: [], error: describeFailure("the reading list", err instanceof Error ? err.message : String(err)) };
  }
}

export async function postReadingList(
  body: Record<string, unknown>,
  passcodeOverride?: string
): Promise<{ ok: boolean; passcodeRequired?: boolean; items?: ReadingListItem[]; error?: string }> {
  try {
    const res = await fetch("/api/reading-list", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...syncPasscodeHeaders(passcodeOverride) },
      body: JSON.stringify(body),
    });
    const data = await readJson(res);
    if (isSignedOut(res)) return { ok: false, error: "Signed out: sign in again to change the reading list." };
    if (res.status === 401) return { ok: false, passcodeRequired: true, error: "Passcode needed to change the reading list." };
    if (!res.ok || !data) return { ok: false, error: String(data?.error ?? `Save failed (HTTP ${res.status})`) };
    return { ok: true, items: cleanItems(data.items) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * The reading list for the whole app: loaded once, changed optimistically. A change shows at once;
 * if the database refuses it the list goes back to what the database last confirmed and `error` says why.
 */
export function useReadingList(): ReadingList {
  const [items, setItems] = useState<ReadingListItem[]>([]);
  const [mode, setMode] = useState<ReadingList["mode"]>("loading");
  const [pendingCount, setPendingCount] = useState(0);
  const [error, setError] = useState<string | undefined>();
  const [needPasscode, setNeedPasscode] = useState(false);
  const [loadError, setLoadError] = useState<string | undefined>();

  const modeRef = useRef<ReadingList["mode"]>("loading");
  /** What is on screen (confirmed rows plus changes still in flight). */
  const shownRef = useRef<ReadingListItem[]>([]);
  /** What the database last confirmed: the state to fall back to. */
  const confirmedRef = useRef<ReadingListItem[]>([]);
  /** Requests waiting to be sent, oldest first; they go one at a time so their order is kept. */
  const queueRef = useRef<Array<Record<string, unknown>>>([]);
  const sendingRef = useRef(false);
  /** The request that was refused for want of a passcode, kept so it can be sent again. */
  const refusedRef = useRef<Record<string, unknown> | null>(null);

  const show = (next: ReadingListItem[]) => {
    shownRef.current = next;
    setItems(next);
  };

  const drain = useCallback(async (passcode?: string) => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    while (queueRef.current.length > 0) {
      const body = queueRef.current[0];
      const result = await postReadingList(body, passcode);
      if (!result.ok) {
        // Roll back: drop everything not yet confirmed and show the last confirmed list again.
        queueRef.current = [];
        refusedRef.current = result.passcodeRequired ? body : null;
        show(confirmedRef.current);
        setNeedPasscode(Boolean(result.passcodeRequired));
        setError(result.passcodeRequired ? undefined : `Reading list not saved: ${result.error ?? "unknown error"}`);
        break;
      }
      queueRef.current.shift();
      confirmedRef.current = result.items ?? [];
      // Later changes are still in flight: keep showing them on top of the confirmed list.
      const now = new Date().toISOString();
      show(queueRef.current.reduce((list, b) => applyRequest(list, b, now), confirmedRef.current));
    }
    sendingRef.current = false;
    setPendingCount(queueRef.current.length);
  }, []);

  const [loadAttempt, setLoadAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    void loadReadingList().then((remote) => {
      if (cancelled) return;
      if (remote.failed) {
        modeRef.current = "error";
        setMode("error");
        setLoadError(remote.error);
        show([]);
        return;
      }
      setLoadError(undefined);
      if (!remote.available) {
        modeRef.current = "browser";
        setMode("browser");
        show(readLocal());
        return;
      }
      modeRef.current = "database";
      setMode("database");
      confirmedRef.current = remote.items;
      show(remote.items);
      if (remote.error) setError(remote.error);
    });
    return () => {
      cancelled = true;
    };
  }, [loadAttempt]);

  // Shown again, or back from another window (Zotero, say): take in what changed elsewhere, so that a note
  // is not typed on from an older text.
  const [outside, setOutside] = useState(0);
  const refreshedAtRef = useRef(0);
  useEffect(() => {
    const again = () => {
      if (document.visibilityState !== "visible" || modeRef.current !== "database") return;
      if (sendingRef.current || queueRef.current.length || refusedRef.current || Date.now() - refreshedAtRef.current < 5000) return;
      refreshedAtRef.current = Date.now();
      const before = confirmedRef.current;
      void loadReadingList().then((remote) => {
        // Something was saved meanwhile: its answer is newer than this one.
        if (!remote.available || confirmedRef.current !== before || sendingRef.current || queueRef.current.length || refusedRef.current) return;
        const notes = new Map(before.map((it) => [it.item_id, it.note ?? ""]));
        confirmedRef.current = remote.items;
        show(remote.items);
        if (remote.items.some((it) => notes.has(it.item_id) && notes.get(it.item_id) !== (it.note ?? ""))) setOutside((n) => n + 1);
      });
    };
    document.addEventListener("visibilitychange", again);
    window.addEventListener("focus", again);
    return () => {
      document.removeEventListener("visibilitychange", again);
      window.removeEventListener("focus", again);
    };
  }, []);

  const perform = useCallback(
    (op: ReadingListOp) => {
      if (modeRef.current === "loading" || modeRef.current === "error") return;
      const body = requestFor(shownRef.current, op);
      if (!body) return;
      const next = applyRequest(shownRef.current, body, new Date().toISOString());
      show(next);
      setError(undefined);
      if (modeRef.current === "browser") {
        writeLocal(next);
        return;
      }
      setNeedPasscode(false);
      refusedRef.current = null;
      queueRef.current.push(body);
      setPendingCount(queueRef.current.length);
      void drain();
    },
    [drain]
  );

  const submitPasscode = useCallback(
    (code: string) => {
      const body = refusedRef.current;
      if (!body || !code) return;
      refusedRef.current = null;
      setNeedPasscode(false);
      show(applyRequest(shownRef.current, body, new Date().toISOString()));
      queueRef.current.push(body);
      setPendingCount(queueRef.current.length);
      void drain(code);
    },
    [drain]
  );

  const viewerConfig = useViewerConfig();
  const ids = useMemo(() => new Set(items.map((it) => it.item_id)), [items]);
  const byId = useMemo(() => new Map(items.map((it) => [it.item_id, it])), [items]);
  const tagsById = useMemo(() => new Map(items.map((it) => [it.item_id, it.projects])), [items]);
  const allProjects = useMemo(() => {
    const seen = new Map<string, string>();
    for (const tag of viewerConfig.defaultProjectTags) seen.set(tag.toLowerCase(), tag);
    for (const it of items) {
      for (const tag of it.projects) {
        const key = tag.toLowerCase();
        if (!seen.has(key)) seen.set(key, tag);
      }
    }
    return [...seen.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
  }, [items, viewerConfig.defaultProjectTags]);

  return {
    items,
    ids,
    byId,
    tagsById,
    allProjects,
    mode,
    outside,
    saving: pendingCount > 0,
    error,
    loadError,
    needPasscode,
    add: (id, projects, note) => perform({ type: "add", id, projects, note }),
    toggle: (id) => perform(shownRef.current.some((it) => it.item_id === id) ? { type: "remove", id } : { type: "add", id }),
    remove: (id) => perform({ type: "remove", id }),
    setStatus: (id, status) => perform({ type: "status", id, status }),
    setNote: (id, note) => perform({ type: "note", id, note }),
    setDepth: (id, depth) => perform({ type: "depth", id, depth }),
    setProjects: (id, projects) => perform({ type: "projects", id, projects }),
    addProject: (id, project) => {
      const cleaned = normalizeProjects([project]);
      if (cleaned.length === 0) return;
      const existing = shownRef.current.find((it) => it.item_id === id);
      if (!existing) perform({ type: "add", id, projects: cleaned });
      else perform({ type: "projects", id, projects: mergeProjects(existing.projects, cleaned) });
    },
    removeProject: (id, project) => {
      const existing = shownRef.current.find((it) => it.item_id === id);
      if (!existing) return;
      const key = project.trim().toLowerCase();
      perform({ type: "projects", id, projects: existing.projects.filter((p) => p.toLowerCase() !== key) });
    },
    toggleProject: (id, project) => {
      const cleaned = normalizeProjects([project]);
      if (cleaned.length === 0) return;
      const existing = shownRef.current.find((it) => it.item_id === id);
      if (!existing) {
        perform({ type: "add", id, projects: cleaned });
        return;
      }
      const key = cleaned[0].toLowerCase();
      const has = existing.projects.some((p) => p.toLowerCase() === key);
      const next = has ? existing.projects.filter((p) => p.toLowerCase() !== key) : mergeProjects(existing.projects, cleaned);
      perform({ type: "projects", id, projects: next });
    },
    move: (id, ref, side) => perform({ type: "move", id, ref, side }),
    submitPasscode,
    retryLoad: () => {
      modeRef.current = "loading";
      setMode("loading");
      setLoadError(undefined);
      setLoadAttempt((n) => n + 1);
    },
    // A quiet reload: the rows stay on screen until the fresh ones arrive.
    reload: () => setLoadAttempt((n) => n + 1),
    dismissError: () => {
      setError(undefined);
      setNeedPasscode(false);
      refusedRef.current = null;
    },
  };
}
