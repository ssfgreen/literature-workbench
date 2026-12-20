// The collapsible filter sidebar shared by Library, Graph, Screening, Triage and Reading List.
//
// On a wide screen it sits to the left of the table and stays open or closed as you last left it
// (one setting for every view). On a phone it is a drawer over the page, closed until you
// open it with the Filters button.

import React, { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";

const OPEN_KEY = "lit.filterSidebarOpen";
const PHONE_QUERY = "(max-width: 760px)";

const isPhoneNow = () => typeof window !== "undefined" && !!window.matchMedia?.(PHONE_QUERY).matches;

const readFlag = (key: string, fallback: boolean): boolean => {
  try {
    const v = localStorage.getItem(key);
    return v == null ? fallback : v === "1";
  } catch {
    return fallback;
  }
};

const writeFlag = (key: string, value: boolean) => {
  try {
    localStorage.setItem(key, value ? "1" : "0");
  } catch {
    /* private mode */
  }
};

export interface FilterSidebarState {
  open: boolean;
  toggle: () => void;
  close: () => void;
  /** Shared by the toggle button and the sidebar, for aria-controls. */
  id: string;
}

// One open flag per key on a wide screen (by default one for every view), held in a store so that a view
// that stays mounted (the graph) follows a change made in another. A phone's drawer is per view and starts closed.
interface OpenStore {
  value: boolean | null;
  listeners: Set<() => void>;
}
const stores = new Map<string, OpenStore>();
const storeOf = (key: string): OpenStore => {
  let st = stores.get(key);
  if (!st) stores.set(key, (st = { value: null, listeners: new Set() }));
  return st;
};
const getOpen = (key: string, fallbackKey?: string): boolean => {
  const st = storeOf(key);
  return (st.value ??= readFlag(key, fallbackKey ? readFlag(fallbackKey, true) : true));
};
const setOpen = (key: string, next: boolean, fallbackKey?: string) => {
  if (next === getOpen(key, fallbackKey)) return;
  const st = storeOf(key);
  st.value = next;
  writeFlag(key, next);
  for (const l of [...st.listeners]) l();
};

/**
 * Open on a wide screen unless you closed it last time; always closed at first on a phone. `key` names the
 * remembered wide-screen setting (shared by every view that uses the same key); `fallbackKey` is read when
 * `key` has never been saved, to carry an older setting over.
 */
export function useFilterSidebar(key: string = OPEN_KEY, fallbackKey?: string): FilterSidebarState & { phone: boolean; show: () => void } {
  const id = useId();
  const [phone, setPhone] = useState(isPhoneNow);
  const subscribe = useCallback(
    (l: () => void) => {
      const st = storeOf(key);
      st.listeners.add(l);
      return () => {
        st.listeners.delete(l);
      };
    },
    [key]
  );
  const read = useCallback(() => getOpen(key, fallbackKey), [key, fallbackKey]);
  const wide = useSyncExternalStore(subscribe, read, read);
  const [phoneOpen, setPhoneOpen] = useState(false);
  const phoneRef = useRef(phone);
  phoneRef.current = phone;

  useEffect(() => {
    const mq = window.matchMedia?.(PHONE_QUERY);
    if (!mq) return;
    const onChange = () => {
      phoneRef.current = mq.matches;
      setPhone(mq.matches);
      setPhoneOpen(false);
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  // Stable callbacks: they read the current layout through a ref, so a memoised caller never acts on a stale one.
  const close = useCallback(() => {
    if (phoneRef.current) setPhoneOpen(false);
    else setOpen(key, false, fallbackKey);
  }, [key, fallbackKey]);
  const show = useCallback(() => {
    if (phoneRef.current) setPhoneOpen(true);
    else setOpen(key, true, fallbackKey);
  }, [key, fallbackKey]);
  const toggle = useCallback(() => {
    if (phoneRef.current) setPhoneOpen((v) => !v);
    else setOpen(key, !getOpen(key, fallbackKey), fallbackKey);
  }, [key, fallbackKey]);
  return { open: phone ? phoneOpen : wide, toggle, close, show, id, phone };
}

const SlidersIcon = () => (
  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
    <path d="M2 4h7M13 4h1M2 8h2M8 8h6M2 12h8M14 12h0" />
    <circle cx="11" cy="4" r="1.6" />
    <circle cx="6" cy="8" r="1.6" />
    <circle cx="12" cy="12" r="1.6" />
  </svg>
);

/** The header button that opens and closes the sidebar. Shows how many filters are set. */
export const FilterToggle: React.FC<{ state: FilterSidebarState; activeCount: number }> = ({ state, activeCount }) => (
  <button
    type="button"
    className={`pill fs-toggle ${state.open ? "active" : ""}`}
    aria-expanded={state.open}
    aria-controls={state.id}
    onClick={state.toggle}
    title={state.open ? "Hide the filters" : "Show the filters"}
  >
    <SlidersIcon />
    Filters
    {activeCount > 0 && <span className="fs-count">{activeCount}</span>}
  </button>
);

const SECTIONS_KEY = "lit.filterSectionsOpen";
let sectionsOpen: Record<string, boolean> | null = null;
const readSections = (): Record<string, boolean> => {
  if (sectionsOpen) return sectionsOpen;
  try {
    sectionsOpen = JSON.parse(localStorage.getItem(SECTIONS_KEY) || "{}") ?? {};
  } catch {
    sectionsOpen = {};
  }
  return sectionsOpen!;
};

/**
 * A labelled group of filters inside the sidebar. With an `id` it folds: it starts open or closed as
 * `defaultOpen` says, then as you last left it (one setting across every view). A folded section
 * shows how many of its filters are set.
 */
export const FilterSection: React.FC<{
  title: string;
  hint?: string;
  id?: string;
  defaultOpen?: boolean;
  count?: number;
  children: React.ReactNode;
}> = ({ title, hint, id, defaultOpen = true, count = 0, children }) => {
  const [open, setOpen] = useState(() => (id ? readSections()[id] ?? defaultOpen : true));
  const bodyId = useId();
  if (!id) {
    return (
      <section className="fs-sec">
        <h3 title={hint}>{title}</h3>
        {children}
      </section>
    );
  }
  const toggle = () => {
    const next = !open;
    setOpen(next);
    const all = { ...readSections(), [id]: next };
    sectionsOpen = all;
    try {
      localStorage.setItem(SECTIONS_KEY, JSON.stringify(all));
    } catch {
      /* private mode */
    }
  };
  return (
    <section className={`fs-sec fs-fold ${open ? "open" : ""}`}>
      <h3 title={hint}>
        <button type="button" className="fs-fold-btn" aria-expanded={open} aria-controls={bodyId} onClick={toggle}>
          <span className="fs-caret" aria-hidden="true">
            {open ? "▾" : "▸"}
          </span>
          {title}
          {!open && count > 0 && <span className="fs-count">{count}</span>}
        </button>
      </h3>
      <div id={bodyId} hidden={!open}>
        {children}
      </div>
    </section>
  );
};

/** The score key at the foot of the sidebar: folded away unless you opened it last time. */
export const FilterKey: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <FilterSection id="key" title="How the scores work" defaultOpen={false}>
    {children}
  </FilterSection>
);

/**
 * The sidebar beside its table. `sidebar` holds the FilterSections; `children` is the main column.
 * `resultLabel` (for example "Show 240 works") labels the button that closes the phone drawer.
 */
export const FilterLayout: React.FC<{
  state: FilterSidebarState;
  activeCount: number;
  onClear: () => void;
  sidebar: React.ReactNode;
  resultLabel?: string;
  children: React.ReactNode;
}> = ({ state, activeCount, onClear, sidebar, resultLabel, children }) => {
  const closeRef = useRef<HTMLButtonElement>(null);
  const { open, close } = state;

  // Move focus into the drawer once, when it opens on a phone (not on every re-render while open).
  useEffect(() => {
    if (open && isPhoneNow()) closeRef.current?.focus();
  }, [open]);
  useEffect(() => {
    if (!open || !isPhoneNow()) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, close]);

  return (
    <div className={`fs-layout ${open ? "open" : "closed"}`}>
      {open && <div className="fs-backdrop" onClick={close} aria-hidden="true" />}
      <aside id={state.id} className="fs-side" aria-label="Filters" hidden={!open}>
        <div className="fs-head">
          <strong>Filters</strong>
          {activeCount > 0 ? (
            <button type="button" className="as-link fs-clear" onClick={onClear}>
              Clear {activeCount}
            </button>
          ) : (
            <span className="fs-none">none set</span>
          )}
          <button type="button" ref={closeRef} className="fs-close" onClick={close} aria-label="Hide the filters" title="Hide the filters">
            ×
          </button>
        </div>
        <div className="fs-body">{sidebar}</div>
        <div className="fs-foot">
          <button type="button" className="tab-btn" onClick={close}>
            {resultLabel ?? "Done"}
          </button>
        </div>
      </aside>
      <div className="fs-main">{children}</div>
    </div>
  );
};

/** The search box beside the Filters button: the same wording everywhere, with a clear button (Escape clears too). */
export const SearchBox: React.FC<{ value: string; onChange: (v: string) => void; placeholder: string; label?: string; className?: string }> = ({
  value,
  onChange,
  placeholder,
  label = "Search",
  className = "",
}) => (
  <span className={`fs-searchbox ${className}`}>
    <input
      className="search-input"
      placeholder={placeholder}
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Escape" && value) {
          e.stopPropagation();
          onChange("");
        }
      }}
    />
    {value && (
      <button type="button" className="fs-searchbox-clear" onClick={() => onChange("")} aria-label="Clear the search" title="Clear the search">
        ×
      </button>
    )}
  </span>
);
