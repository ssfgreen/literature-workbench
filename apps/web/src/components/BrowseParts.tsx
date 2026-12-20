// Browse (the library's works and authors, as a graph or a table): the header row, the stage row, the
// sidebar's Filter block, and the graph's Key card. The Read section's pattern: text tabs, one quiet summary,
// filters only in the sidebar, and the legend docked on the canvas.

import React, { useId, useState } from "react";
import { SIZE_THRESHOLDS, SIZE_TIERS, type SizeBy } from "./graph/layout";
import { SideOpenButton } from "./projects/ProjectScopeBar";
import { SideGroup } from "./AuthorControls";
import type { GraphView } from "../utils/urlRouter";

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

/** A flag kept in localStorage under `key`. */
export function useStoredFlag(key: string, fallback: boolean): [boolean, (v: boolean) => void] {
  const [value, setValue] = useState(() => readFlag(key, fallback));
  const set = (v: boolean) => {
    setValue(v);
    writeFlag(key, v);
  };
  return [value, set];
}

/**
 * One row under the top bar: (with the sidebar closed) the menu button, Papers and Authors as text tabs, the
 * count summary as quiet text and "Filtered" when filters are set; at the right, Graph and Table.
 */
export const BrowseHeader: React.FC<{
  view: GraphView;
  onView: (v: GraphView) => void;
  isTable: boolean;
  onDisplay: (d: "graph" | "table") => void;
  summary: string;
  /** The sidebar is closed (or is a closed drawer on a phone): show the button that opens it. */
  sideClosed: boolean;
  sideId: string;
  onOpenSide: () => void;
  filtered: boolean;
}> = ({ view, onView, isTable, onDisplay, summary, sideClosed, sideId, onOpenSide, filtered }) => (
  <div className="browse-head">
    <div className="browse-head-left">
      {sideClosed && (
        <SideOpenButton
          className="browse-side-open"
          controls={sideId}
          title="Open the sidebar: search, controls and filters"
          onOpen={onOpenSide}
        />
      )}
      <div className="proj-viewtabs" role="group" aria-label="Browse">
        {(["papers", "authors"] as const).map((v) => (
          <button key={v} type="button" className={`proj-viewtab ${view === v ? "active" : ""}`} aria-pressed={view === v} onClick={() => onView(v)}>
            {v === "papers" ? "Papers" : "Authors"}
          </button>
        ))}
      </div>
      <span className="browse-summary" aria-live="polite">
        {summary}
      </span>
      {sideClosed && filtered && (
        <button type="button" className="proj-side-filtered browse-filtered" onClick={onOpenSide} title="Filters are set: open the sidebar to see or clear them">
          <span className="proj-side-dot-inline" aria-hidden="true" />
          Filtered
        </button>
      )}
    </div>
    <div className="proj-viewtabs browse-head-right" role="group" aria-label="Show as">
      {(["graph", "table"] as const).map((d) => {
        const on = (d === "table") === isTable;
        return (
          <button key={d} type="button" className={`proj-viewtab ${on ? "active" : ""}`} aria-pressed={on} onClick={() => onDisplay(d)}>
            {d === "graph" ? "Graph" : "Table"}
          </button>
        );
      })}
    </div>
  </div>
);

export interface StageItem {
  stage: number;
  label: string;
  description: string;
  in_graph: number;
}

/** The pipeline stages as small text toggles with their ring glyphs; the chosen one in an outline. */
export const StageRow: React.FC<{
  stages: StageItem[];
  minStage: number;
  stageOnly: boolean;
  onPick: (stage: number) => void;
  glyph: (stage: number) => React.ReactNode;
}> = ({ stages, minStage, stageOnly, onPick, glyph }) => (
  <div className="browse-stages" role="group" aria-label="Pipeline stage">
    {stages.map((p) => {
      const included = stageOnly ? p.stage === minStage : p.stage >= minStage;
      return (
        <button
          key={p.stage}
          type="button"
          className={`browse-stage ${p.stage === minStage ? "active" : ""} ${included ? "" : "is-out"}`}
          aria-pressed={p.stage === minStage}
          onClick={() => onPick(p.stage)}
          title={`${p.description} (${p.in_graph.toLocaleString()} in graph)${p.stage === minStage ? (stageOnly ? ". Showing this stage only: click for it and later stages" : ". Showing this stage and later ones: click for this stage only") : ""}`}
        >
          {glyph(p.stage)}
          {p.label}
        </button>
      );
    })}
  </div>
);

/**
 * The sidebar's "Filter ▾" block: folds away (remembered under `storeKey`), with a quiet Clear while any
 * filter is set. Browse and Discover each keep their own folded setting.
 */
export const FilterBlock: React.FC<{ count: number; onClear: () => void; children: React.ReactNode; storeKey?: string; className?: string }> = ({
  count,
  onClear,
  children,
  storeKey = "lit.browseFilterFolded",
  className = "",
}) => {
  const [folded, setFolded] = useStoredFlag(storeKey, false);
  const bodyId = useId();
  return (
    <section className={`proj-sidefilter browse-filter ${className}`} aria-label="Filter">
      <div className="proj-sidefilter-head">
        <button type="button" className="proj-sidefilter-toggle" aria-expanded={!folded} aria-controls={bodyId} onClick={() => setFolded(!folded)}>
          Filter{count ? ` (${count})` : ""} <span aria-hidden="true">{folded ? "▸" : "▾"}</span>
        </button>
        {count > 0 && (
          <button type="button" className="proj-linkbtn proj-sidefilter-clear" onClick={onClear} title={`Clear ${count} filter${count === 1 ? "" : "s"}`}>
            Clear
          </button>
        )}
      </div>
      <div id={bodyId} className="browse-filter-body" hidden={folded}>
        {children}
      </div>
    </section>
  );
};

const SIZE_LABELS: Record<SizeBy, string> = { local: "In-library citations", global: "Global citations", prox: "Proximity" };
const SIZE_TITLES: Record<SizeBy, string> = {
  local: "Size by citations from other works in the library",
  global: "Size by global citation counts (OpenAlex)",
  prox: "Size by the agent proximity score, 0 to 10 (agent draft). Unscored works are smallest.",
};

/** "Size by" in the sidebar of the papers graph. */
export const PaperSizeBy: React.FC<{ sizeBy: SizeBy; onSizeBy: (s: SizeBy) => void }> = ({ sizeBy, onSizeBy }) => (
  <SideGroup label="Size by" title="What a node's size shows">
    {(["local", "global", "prox"] as const).map((v) => (
      <button key={v} type="button" className={`pill ${sizeBy === v ? "active" : ""}`} aria-pressed={sizeBy === v} title={SIZE_TITLES[v]} onClick={() => onSizeBy(v)}>
        {SIZE_LABELS[v]}
      </button>
    ))}
  </SideGroup>
);

/** The papers graph's Key: the size steps and what they show. */
export const PaperKeyRows: React.FC<{ sizeBy: SizeBy }> = ({ sizeBy }) => (
  <li
    title={
      sizeBy === "prox"
        ? "Ten size steps by agent proximity, 0 to 10"
        : `Ten size steps. ${sizeBy === "global" ? "Global citations" : "Citations within the library"} at least: ${SIZE_THRESHOLDS[sizeBy].join(", ")}`
    }
  >
    <svg width="62" height="12" viewBox="0 0 92 16" role="img" aria-label={`Ten size steps by ${SIZE_LABELS[sizeBy].toLowerCase()}`}>
      {Array.from({ length: SIZE_TIERS }, (_, i) => {
        const r = 1 + i * 0.6;
        let cx = 2;
        for (let j = 0; j < i; j++) cx += 2 * (1 + j * 0.6) + 1.6;
        return <circle key={i} cx={cx + r - 1} cy={15 - r} r={r} fill="#a8a29e" />;
      })}
    </svg>
    <span>size: {SIZE_LABELS[sizeBy].toLowerCase()}</span>
  </li>
);

/**
 * The Key, docked at the bottom left of the graph beside its count: what sizes, widths and marks mean, then
 * how to move about. "Key ▾" folds it away (remembered; open at first).
 */
export const GraphKey: React.FC<{ children: React.ReactNode; hintPointer: string; hintTouch: string }> = ({ children, hintPointer, hintTouch }) => {
  // Open at first, except on a phone, where the canvas is small (the toggle stays, and is remembered).
  const [open, setOpen] = useStoredFlag("lit.browseKeyOpen", !(typeof window !== "undefined" && window.matchMedia?.("(max-width: 760px)").matches));
  const bodyId = useId();
  return (
    <div className={`graph-key ${open ? "open" : ""}`}>
      <button type="button" className="graph-key-toggle" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}>
        Key <span aria-hidden="true">{open ? "▾" : "▸"}</span>
      </button>
      <ul id={bodyId} className="graph-key-body" hidden={!open}>
        {children}
        <li className="graph-key-selected">
          <span className="dot" style={{ background: "#dc2626" }} aria-hidden="true" />
          <span>Selected</span>
        </li>
        <li className="graph-key-hint">
          <span className="hint-pointer">{hintPointer}</span>
          <span className="hint-touch">{hintTouch}</span>
        </li>
      </ul>
    </div>
  );
};
