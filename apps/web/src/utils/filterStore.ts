// The shared filter state behind every view's sidebar, kept in this browser.
// One module-level store, so Library, Graph, Screening, Triage and the Reading List
// all read and write the same filters.

import { useSyncExternalStore } from "react";
import { EMPTY_UNIFIED_FILTERS, parseUnifiedFilters, type UnifiedFilters } from "./unifiedFilters";
import { parseAgentFilters } from "./agentScore";

const KEY = "lit.filters.v1";
/** Screening kept its agent filters here before the filters were shared. */
const OLD_SCREENING_KEY = "lit.screening.agentFilters";

function load(): UnifiedFilters {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return parseUnifiedFilters(JSON.parse(raw));
    const old = localStorage.getItem(OLD_SCREENING_KEY);
    if (old) {
      const parsed = JSON.parse(old);
      return { ...EMPTY_UNIFIED_FILTERS, agent: parseAgentFilters(parsed?.filters ?? parsed) };
    }
  } catch {
    /* private mode or malformed */
  }
  return EMPTY_UNIFIED_FILTERS;
}

let state: UnifiedFilters | null = null;
const listeners = new Set<() => void>();

const get = (): UnifiedFilters => (state ??= load());

export function setUnifiedFilters(next: UnifiedFilters | ((prev: UnifiedFilters) => UnifiedFilters)) {
  const value = typeof next === "function" ? next(get()) : next;
  if (value === state) return;
  state = value;
  try {
    localStorage.setItem(KEY, JSON.stringify(value));
  } catch {
    /* private mode */
  }
  for (const l of listeners) l();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export function getUnifiedFilters(): UnifiedFilters {
  return get();
}

export function useUnifiedFilters(): [UnifiedFilters, typeof setUnifiedFilters] {
  const f = useSyncExternalStore(subscribe, get, get);
  return [f, setUnifiedFilters];
}
