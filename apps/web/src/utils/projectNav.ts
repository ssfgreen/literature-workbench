import { useSyncExternalStore } from "react";
import type { Availability } from "./projectMatch.ts";
import type { OrderMode, Status } from "./projectModel.ts";
import type { Priority } from "./projectTypes.ts";

// Where the owner is in the projects view: a small module level store, so it survives the Reading List tab
// unmounting when a paper page opens. Saved to localStorage so a device reopens where it was left.
// (URL parameters are a separate, later task.)

export interface ProjectNav {
  project: string | null;
  view: "table" | "read" | "desk" | "feed";
  entry: string | null;
  /** The theme id the owner picked in the sidebar tree, or null for the whole project. */
  section: string | null;
  priorities: Priority[];
  statuses: Status[];
  availability: Availability[];
  order: OrderMode;
  /** Show each book's chapters to get, or the papers that stand in for it, in place of the book. */
  hideBooks: boolean;
  /** Section ids the owner has collapsed (true) or expanded (false). Set aside starts collapsed. */
  collapsed: Record<string, boolean>;
  /** Project ids whose node in the sidebar tree the owner has folded (true) or opened (false). Open by default. */
  treeFolded: Record<string, boolean>;
  /** The Read section's left sidebar is closed (gone, reopened from the header's menu button). */
  sideClosed: boolean;
  /** The sidebar's Filter block is folded away. */
  filterFolded: boolean;
  /** Not saved: the text of the Find box. */
  find: string;
  /** Not saved: the full screen, distraction free reader is open over the Read view. */
  focusMode: boolean;
  /** Not saved: the view focus mode was opened from, to go back to on leaving it. */
  focusFrom: "table" | "read" | "desk" | "feed";
  /** Not saved: what the next screen should do on arrival. */
  focus: "editor" | null;
  scrollTo: string | null;
}

const KEY = "lit_project_nav_v1";
const PERSISTED = ["project", "view", "entry", "section", "priorities", "statuses", "availability", "order", "hideBooks", "collapsed", "treeFolded", "sideClosed", "filterFolded"] as const;

const DEFAULTS: ProjectNav = {
  project: null,
  view: "table",
  entry: null,
  section: null,
  priorities: [],
  statuses: [],
  availability: [],
  order: "list",
  hideBooks: false,
  collapsed: {},
  treeFolded: {},
  sideClosed: false,
  filterFolded: false,
  find: "",
  focusMode: false,
  focusFrom: "read",
  focus: null,
  scrollTo: null,
};

const pick = <T extends string>(raw: unknown, allowed: readonly T[]): T[] =>
  Array.isArray(raw) ? allowed.filter((a) => raw.includes(a)) : [];

const boolMap = (raw: unknown): Record<string, boolean> => {
  const out: Record<string, boolean> = {};
  if (raw && typeof raw === "object") for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (typeof v === "boolean") out[k] = v;
  return out;
};

/** The saved section if it names one of the project's themes, else null (the whole project). */
export function resolveSection(section: string | null | undefined, themeIds: readonly string[]): string | null {
  return section && themeIds.includes(section) ? section : null;
}

/** Reads saved navigation, tolerating anything stored there. */
export function parseNav(raw: string | null): ProjectNav {
  if (!raw) return DEFAULTS;
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    return {
      ...DEFAULTS,
      project: typeof o.project === "string" ? o.project : null,
      view: o.view === "read" ? "read" : o.view === "desk" ? "desk" : o.view === "feed" ? "feed" : "table",
      entry: typeof o.entry === "string" ? o.entry : null,
      priorities: pick(o.priorities, ["key", "full", "skim", "cite", "aside"] as const),
      statuses: pick(o.statuses, ["to_read", "reading", "done"] as const),
      availability: pick(o.availability, ["library", "candidate", "none"] as const),
      order: o.order === "deepest" || o.order === "ranked" ? o.order : "list",
      hideBooks: o.hideBooks === true,
      section: typeof o.section === "string" && o.section ? o.section : null,
      collapsed: boolMap(o.collapsed),
      treeFolded: boolMap(o.treeFolded),
      sideClosed: o.sideClosed === true,
      filterFolded: o.filterFolded === true,
    };
  } catch {
    return DEFAULTS;
  }
}

/** The sidebar's open or closed state was once kept under its own key: carried over until the nav is saved with it. */
const LEGACY_SIDEBAR_KEY = "lit_reading_sidebar_hidden";

function load(): ProjectNav {
  try {
    if (typeof localStorage === "undefined") return DEFAULTS;
    const raw = localStorage.getItem(KEY);
    const nav = parseNav(raw);
    if (!raw || !raw.includes('"sideClosed"')) return { ...nav, sideClosed: localStorage.getItem(LEGACY_SIDEBAR_KEY) === "1" };
    return nav;
  } catch {
    return DEFAULTS;
  }
}

let current: ProjectNav = load();
const listeners = new Set<() => void>();

export function getProjectNav(): ProjectNav {
  return current;
}

export function setProjectNav(patch: Partial<ProjectNav>): void {
  current = { ...current, ...patch };
  try {
    const saved: Record<string, unknown> = {};
    for (const k of PERSISTED) saved[k] = current[k];
    localStorage.setItem(KEY, JSON.stringify(saved));
  } catch {
    // Storage may be full or blocked: the view still works for this visit.
  }
  for (const l of [...listeners]) l();
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

export function useProjectNav(): ProjectNav {
  return useSyncExternalStore(subscribe, getProjectNav, getProjectNav);
}

/** How many of the project filters are set (the order and the books choice are ways of showing, not filters). */
export function activeFilterCount(nav: Pick<ProjectNav, "priorities" | "statuses" | "availability" | "find">): number {
  return nav.priorities.length + nav.statuses.length + nav.availability.length + (nav.find.trim() ? 1 : 0);
}

export function clearFilters(): void {
  setProjectNav({ priorities: [], statuses: [], availability: [], find: "" });
}

export function toggleIn<T>(list: readonly T[], value: T): T[] {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
}
