// The project model: effective priority and status, the visible queue in order, progress and "next up".
// Pure: no network, no storage. Both views read the queue from here.
import type { PaperNode } from "../types.ts";
import { availabilityOf, firstSurname, type Availability, type CatalogueLink } from "./projectMatch.ts";
import type { Priority, ProjectEntry, ProjectSeed, Relation } from "./projectTypes.ts";

export type Status = "to_read" | "reading" | "done";
export type OrderMode = "list" | "deepest" | "ranked";

/** the owner's saved state for one entry; absent fields mean "as the list says". */
export interface EntryState {
  status?: Status | null;
  priority?: Priority | null;
  notes?: string | null;
}
export type StateMap = ReadonlyMap<string, EntryState>;
/** Reading list statuses by catalogue node id. */
export type ListStatuses = ReadonlyMap<string, Status>;

export const PRIORITIES: readonly Priority[] = ["key", "full", "skim", "cite", "aside"];
export const PRIORITY_LABELS: Record<Priority, string> = {
  key: "Key: read in full",
  full: "Read in full",
  skim: "Skim",
  cite: "Cite only",
  aside: "Set aside",
};
/** One letter per priority, where there is no room for words. */
export const PRIORITY_LETTERS: Record<Priority, string> = { key: "K", full: "F", skim: "S", cite: "C", aside: "A" };
export const RELATION_LABELS: Record<Relation, string> = { extends: "Extends", against: "Pushes against", needs: "Needs" };
/** Both kinds of full read. */
export const isFullRead = (p: Priority): boolean => p === "key" || p === "full";
export const STATUSES: readonly Status[] = ["to_read", "reading", "done"];
export const STATUS_LABELS: Record<Status, string> = { to_read: "To read", reading: "Reading", done: "Done" };

export interface Filters {
  priorities: readonly Priority[];
  statuses: readonly Status[];
  availability: readonly Availability[];
  find: string;
}
export const NO_FILTERS: Filters = { priorities: [], statuses: [], availability: [], find: "" };

export interface QueueItem {
  entry: ProjectEntry;
  priority: Priority;
  /** True when the owner's priority differs from the list's. */
  changed: boolean;
  status: Status;
  availability: Availability;
  link?: CatalogueLink;
}

const rank = (p: Priority) => PRIORITIES.indexOf(p);

export function effectivePriority(entry: ProjectEntry, state: StateMap): Priority {
  return state.get(entry.id)?.priority ?? entry.priority;
}

/** the owner's own status; else the reading list row's status when the work is on the list; else "to_read". */
export function effectiveStatus(
  entry: ProjectEntry,
  state: StateMap,
  link?: CatalogueLink | null,
  listStatuses?: ListStatuses,
): Status {
  const own = state.get(entry.id)?.status;
  if (own) return own;
  return (link && listStatuses?.get(link.node.id)) || "to_read";
}

/**
 * Rank of a read first work: the order in which the reading order note names its first author.
 * Infinity for anything else, so the work sorts by its number.
 */
function readFirstRank(seed: ProjectSeed, e: ProjectEntry, priority: Priority): number {
  if (!e.read_first || !isFullRead(priority)) return Infinity;
  const at = seed.reading_order.indexOf(firstSurname(e.authors));
  return at < 0 ? Number.MAX_SAFE_INTEGER : at;
}

function describe(seed: ProjectSeed, e: ProjectEntry, state: StateMap, links: ReadonlyMap<string, CatalogueLink>, listStatuses?: ListStatuses): QueueItem {
  const priority = effectivePriority(e, state);
  const link = links.get(e.id);
  return {
    entry: e,
    priority,
    changed: priority !== e.priority,
    status: effectiveStatus(e, state, link, listStatuses),
    availability: availabilityOf(link),
    ...(link ? { link } : {}),
  };
}

const fold = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

function matchesFind(item: QueueItem, state: StateMap, find: string): boolean {
  const q = fold(find).trim();
  if (!q) return true;
  const e = item.entry;
  const hay = fold([e.title, e.authors, e.container ?? "", ...e.notes.map((n) => n.text), state.get(e.id)?.notes ?? ""].join("\n"));
  return q.split(/\s+/).every((w) => hay.includes(w));
}

/** Every entry, with effective values, in the order of `order` (no filters). */
export function orderedItems(
  seed: ProjectSeed,
  state: StateMap,
  links: ReadonlyMap<string, CatalogueLink>,
  order: OrderMode,
  listStatuses?: ListStatuses,
): QueueItem[] {
  const themeIx = new Map(seed.themes.map((t, i) => [t.id, i]));
  const rows = seed.entries.map((e) => {
    const item = describe(seed, e, state, links, listStatuses);
    return { item, theme: themeIx.get(e.theme) ?? 0, rf: readFirstRank(seed, e, item.priority) };
  });
  rows.sort((a, b) => {
    const keys =
      order === "list"
        ? [a.theme - b.theme, a.rf - b.rf, rank(a.item.priority) - rank(b.item.priority)]
        : order === "ranked"
          ? [a.rf - b.rf, rank(a.item.priority) - rank(b.item.priority), a.theme - b.theme]
          : [rank(a.item.priority) - rank(b.item.priority), a.theme - b.theme, a.rf - b.rf];
    for (const k of keys) if (k !== 0 && !Number.isNaN(k)) return k;
    // Both Infinity gives NaN above: fall through to the changed flag, then the list's own order.
    if (a.item.changed !== b.item.changed) return a.item.changed ? 1 : -1;
    return a.item.entry.order - b.item.entry.order;
  });
  return rows.map((r) => r.item);
}

/** The visible works, in order. Both views use it. */
export function projectQueue(
  seed: ProjectSeed,
  state: StateMap,
  links: ReadonlyMap<string, CatalogueLink>,
  filters: Filters,
  order: OrderMode,
  listStatuses?: ListStatuses,
): QueueItem[] {
  return orderedItems(seed, state, links, order, listStatuses).filter(
    (it) =>
      (!filters.priorities.length || filters.priorities.includes(it.priority)) &&
      (!filters.statuses.length || filters.statuses.includes(it.status)) &&
      (!filters.availability.length || filters.availability.includes(it.availability)) &&
      matchesFind(it, state, filters.find),
  );
}

/** The first work in the queue that is not done, or null when everything shown is done. */
export function nextUp(queue: readonly QueueItem[]): QueueItem | null {
  return queue.find((it) => it.status !== "done") ?? null;
}

/**
 * The work Next (delta 1) or Prev (delta -1) moves to from `currentId`. Within the queue it is the
 * neighbour. When the current work has dropped out of the queue (typing a note moved it from "To read"
 * to "Reading" under a "To read" filter), it is the nearest work after (or before) its place in `all`
 * that is in the queue, so the owner carries on from where he was rather than from the start.
 */
export function stepTarget<T extends { entry: { id: string } }>(all: readonly T[], queue: readonly T[], currentId: string | undefined, delta: 1 | -1): T | undefined {
  const index = currentId === undefined ? -1 : queue.findIndex((q) => q.entry.id === currentId);
  if (index >= 0) return queue[index + delta];
  const at = currentId === undefined ? -1 : all.findIndex((a) => a.entry.id === currentId);
  if (at < 0) return delta > 0 ? queue[0] : queue[queue.length - 1];
  const inQueue = new Set(queue.map((q) => q.entry.id));
  for (let i = at + delta; i >= 0 && i < all.length; i += delta) {
    if (inQueue.has(all[i].entry.id)) return queue.find((q) => q.entry.id === all[i].entry.id);
  }
  return undefined;
}

export interface Progress {
  total: number;
  done: number;
  byPriority: Record<Priority, { total: number; done: number }>;
}

function emptyProgress(): Progress {
  const z = () => ({ total: 0, done: 0 });
  return { total: 0, done: 0, byPriority: { key: z(), full: z(), skim: z(), cite: z(), aside: z() } };
}

/**
 * The work focus mode moves to: like `stepTarget`, but going forward it passes over works marked done,
 * so Next lands on something still to read. When nothing ahead is still to read (or the queue holds only
 * done works, under a Done filter) it falls back to the plain neighbour. Going back it is the plain neighbour.
 */
export function focusStep<T extends { entry: { id: string }; status: Status }>(all: readonly T[], queue: readonly T[], currentId: string | undefined, delta: 1 | -1): T | undefined {
  const plain = stepTarget(all, queue, currentId, delta);
  if (delta < 0) return plain;
  let at = plain;
  const seen = new Set<string>();
  while (at && at.status === "done" && !seen.has(at.entry.id)) {
    seen.add(at.entry.id);
    at = stepTarget(all, queue, at.entry.id, 1);
  }
  return at && at.status !== "done" ? at : plain;
}

/** Progress by effective priority. `themeId` limits it to one theme; omit it for the whole project. */
export function themeProgress(
  seed: ProjectSeed,
  state: StateMap,
  links: ReadonlyMap<string, CatalogueLink>,
  themeId?: string,
  listStatuses?: ListStatuses,
): Progress {
  const out = emptyProgress();
  for (const e of seed.entries) {
    if (themeId && e.theme !== themeId) continue;
    const p = effectivePriority(e, state);
    const done = effectiveStatus(e, state, links.get(e.id), listStatuses) === "done";
    out.total++;
    out.byPriority[p].total++;
    if (done) {
      out.done++;
      out.byPriority[p].done++;
    }
  }
  return out;
}

/** True when the node can show an abstract and a paper page (stage 3 or above). */
export const isLibraryNode = (n: Pick<PaperNode, "stage">): boolean => (n.stage ?? 3) >= 3;
