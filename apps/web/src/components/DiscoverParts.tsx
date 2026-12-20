// Discover (Screening, Triage and the search Log): the parts its pages share. As Read and Browse: one quiet
// header row under the top bar (☰ when the sidebar is closed, a serif title, a summary, the page's actions at
// the right), the filters in the sidebar's "Filter ▾" block, and help kept behind a "?" or a link.

import React, { createContext, useContext, useId } from "react";
import { createPortal } from "react-dom";
import { FilterBlock } from "./BrowseParts";
import { SearchBox } from "./FilterSidebar";
import { SideOpenButton } from "./projects/ProjectScopeBar";

/** What a Discover page needs from the sidebar around it. */
export interface DiscoverChrome {
  /** The sidebar shows (on a phone: the drawer is open). */
  sideOpen: boolean;
  sideId: string;
  openSide: () => void;
  /** Where a page puts its Filter block, under the sidebar's pages; null until the sidebar has mounted. */
  filterSlot: HTMLElement | null;
}

export const DiscoverChromeContext = createContext<DiscoverChrome | null>(null);

/**
 * The page's one header row: (with the sidebar closed) ☰ with the amber dot, the serif title, a quiet summary,
 * anything that belongs beside them (`after`), "Filtered" while filters are set and hidden; `children` sit at
 * the right.
 */
export const DiscoverHead: React.FC<{
  title: React.ReactNode;
  summary?: React.ReactNode;
  after?: React.ReactNode;
  filtered?: boolean;
  children?: React.ReactNode;
}> = ({ title, summary, after, filtered = false, children }) => {
  const chrome = useContext(DiscoverChromeContext);
  const closed = !!chrome && !chrome.sideOpen;
  return (
    <div className="discover-head">
      <div className="discover-head-left">
        {closed && (
          <SideOpenButton
            className="discover-side-open"
            controls={chrome.sideId}
            dot={filtered}
            title="Open the sidebar: pages and filters"
            onOpen={chrome.openSide}
          />
        )}
        <h2 className="discover-title">{title}</h2>
        {summary != null && summary !== "" && (
          <span className="browse-summary discover-summary" aria-live="polite">
            {summary}
          </span>
        )}
        {after}
        {closed && filtered && (
          <button type="button" className="proj-side-filtered browse-filtered" onClick={chrome.openSide} title="Filters are set: open the sidebar to see or clear them">
            <span className="proj-side-dot-inline" aria-hidden="true" />
            Filtered
          </button>
        )}
      </div>
      {children && <div className="discover-head-right">{children}</div>}
    </div>
  );
};

/** The page's filters, put into the sidebar's Filter block (Discover keeps its own folded setting). */
export const DiscoverFilter: React.FC<{ count: number; onClear: () => void; children: React.ReactNode }> = ({ count, onClear, children }) => {
  const chrome = useContext(DiscoverChromeContext);
  if (!chrome?.filterSlot) return null;
  return createPortal(
    <FilterBlock storeKey="lit.discoverFilterFolded" count={count} onClear={onClear}>
      {children}
    </FilterBlock>,
    chrome.filterSlot
  );
};

/** A small "?" that shows its text on hover and discloses it in place on a click. */
export const HelpButton: React.FC<{ open: boolean; onToggle: () => void; controls: string; text: string; label?: string }> = ({
  open,
  onToggle,
  controls,
  text,
  label = "How this works",
}) => (
  <button type="button" className="discover-help" aria-expanded={open} aria-controls={controls} aria-label={label} title={text} onClick={onToggle}>
    ?
  </button>
);

/** The search field with a glass in front, as Browse's. */
export const DiscoverSearch: React.FC<{ value: string; onChange: (v: string) => void; placeholder: string }> = ({ value, onChange, placeholder }) => (
  <span className="discover-find">
    <svg className="gf-glass" width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="7" cy="7" r="4.6" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M10.4 10.4L14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
    <SearchBox value={value} onChange={onChange} placeholder={placeholder} />
  </span>
);

/** Text tabs (Undecided / Decided / All, To fetch / ...): the current one underlined. */
export function TextTabs<K extends string>({ label, items, value, onChange }: { label: string; items: { key: K; label: React.ReactNode; title?: string }[]; value: K; onChange: (k: K) => void }) {
  return (
    <div className="proj-viewtabs discover-tabs" role="group" aria-label={label}>
      {items.map((it) => (
        <button key={it.key} type="button" className={`proj-viewtab ${value === it.key ? "active" : ""}`} aria-pressed={value === it.key} title={it.title} onClick={() => onChange(it.key)}>
          {it.label}
        </button>
      ))}
    </div>
  );
}

/** A small on/off switch with its label ("Zotero first"). */
export const SmallSwitch: React.FC<{ on: boolean; onChange: (v: boolean) => void; label: string; title?: string }> = ({ on, onChange, label, title }) => (
  <button type="button" role="switch" aria-checked={on} className={`discover-switch ${on ? "on" : ""}`} title={title} onClick={() => onChange(!on)}>
    <span className="discover-switch-track" aria-hidden="true">
      <span className="discover-switch-knob" />
    </span>
    {label}
  </button>
);

/** A disclosure id for a page's "?" or "How this works" text. */
export const useHelpId = () => useId();
