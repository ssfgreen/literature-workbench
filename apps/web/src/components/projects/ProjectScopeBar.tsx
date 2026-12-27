import React, { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { PaperNode } from "../../types";
import { loadProjectIndex, loadProjectSeed } from "../../utils/projectLoad";
import { resolveEntries } from "../../utils/projectMatch";
import type { ListStatuses, Status } from "../../utils/projectModel";
import { activeFilterCount, setProjectNav, useProjectNav } from "../../utils/projectNav";
import { useProjectState, type ProjectState } from "../../utils/projectStore";
import { stateForList, stateIdOf } from "../../utils/sharedState";
import type { ProjectIndexItem, ProjectSeed } from "../../utils/projectTypes";
import type { ReadingList } from "../../utils/readingListStore";
import type { TabKey } from "../../utils/urlRouter";
import { ReadSwitch } from "../ReadSwitch";
import { publishModel, retryProjectLoads, useLoadAttempt, useModels, withdrawModel } from "./bridge";
import { ProjectTree } from "./ProjectTree";
import { SideFilters } from "./SideFilters";
import "./projects.css";

// Whether the wide sidebar can be shown beside the page (a wide screen, and projects to list). The page's
// header reads it to offer the menu button that reopens a closed sidebar, and the Read switch to know it
// lives in the sidebar.
let sideAvailable = false;
const sideListeners = new Set<() => void>();
function setSideAvailable(v: boolean) {
  if (sideAvailable === v) return;
  sideAvailable = v;
  for (const l of [...sideListeners]) l();
}
const subscribeSide = (fn: () => void) => {
  sideListeners.add(fn);
  return () => {
    sideListeners.delete(fn);
  };
};
export const useSideAvailable = (): boolean => useSyncExternalStore(subscribeSide, () => sideAvailable, () => false);

// On a phone the sidebar is a sheet instead. `sheetAvailable` says the sheet is there to open (a phone, and
// projects to list): the Read switch then lives at the top of the sheet, as it does at the top of the wide
// sidebar, and a project's header opens the sheet from its own row, so the page keeps one row of chrome.
let sheetAvailable = false;
let sheetOpen = false;
const setSheetState = (next: { available?: boolean; open?: boolean }) => {
  const available = next.available ?? sheetAvailable;
  const open = (next.open ?? sheetOpen) && available;
  if (available === sheetAvailable && open === sheetOpen) return;
  sheetAvailable = available;
  sheetOpen = open;
  for (const l of [...sideListeners]) l();
};
export const useSheetAvailable = (): boolean => useSyncExternalStore(subscribeSide, () => sheetAvailable, () => false);
export const useSheetOpen = (): boolean => useSyncExternalStore(subscribeSide, () => sheetOpen, () => false);
/** Opens the phone's sheet of lists, projects, sections and filters. */
export const openScopeSheet = (): void => setSheetState({ open: true });

/** Opens or closes the wide sidebar, and puts the focus on the button that undoes it. */
export function setSideClosed(closed: boolean): void {
  setProjectNav({ sideClosed: closed });
  requestAnimationFrame(() => document.querySelector<HTMLElement>(closed ? ".proj-side-open" : ".proj-side-close")?.focus());
}

/**
 * The ☰ button that reopens a closed sidebar. `dot` adds the amber mark that says filters are set. Shared by
 * the Read and Browse headers.
 */
export const SideOpenButton: React.FC<{ controls: string; dot?: boolean; title: string; onOpen: () => void; className?: string }> = ({ controls, dot = false, title, onOpen, className = "" }) => (
  <button
    type="button"
    className={`proj-side-open ${className}`}
    aria-expanded={false}
    aria-controls={controls}
    aria-label={dot ? "Open the sidebar (filters are set)" : "Open the sidebar"}
    title={title}
    onClick={onOpen}
  >
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2 4h12M2 8h12M2 12h12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
    {dot && <span className="proj-side-dot" aria-hidden="true" />}
  </button>
);

/**
 * The menu button that reopens the closed sidebar, at the left of the page's header. When filters are set
 * it says so, so they are not hidden state.
 */
export const SideOpener: React.FC = () => {
  const nav = useProjectNav();
  const filtered = !!nav.project && activeFilterCount(nav) > 0;
  return (
    <span className="proj-side-opener">
      <SideOpenButton controls="proj-side" dot={filtered} title="Open the sidebar: lists, projects and filters" onOpen={() => setSideClosed(false)} />
      {filtered && (
        <button type="button" className="proj-side-filtered" onClick={() => setSideClosed(false)} title="Filters are set: open the sidebar to see or clear them">
          Filtered
        </button>
      )}
    </span>
  );
};

/**
 * Holds one project's data for the sidebar and the project view: loads the seed, owns the owner's saved
 * state and the catalogue links, and publishes them (see bridge.ts). Renders nothing.
 */
const ProjectHost: React.FC<{ item: ProjectIndexItem; shared: ProjectState; nodes: Map<string, PaperNode>; list: ReadingList }> = ({ item, shared, nodes, list }) => {
  const [seed, setSeed] = useState<ProjectSeed | null>(null);
  const store = useMemo(() => stateForList(shared, item), [shared, item]);
  const attempt = useLoadAttempt();
  useEffect(() => {
    let live = true;
    loadProjectSeed(item).then(
      (s) => live && setSeed(s),
      () => undefined // The project view shows its own "could not be loaded"; its Try again bumps `attempt`.
    );
    return () => {
      live = false;
    };
  }, [item, attempt]);
  const nodesArr = useMemo(() => [...nodes.values()], [nodes]);
  const links = useMemo(() => (seed ? resolveEntries(seed, nodesArr) : null), [seed, nodesArr]);
  const listStatuses = useMemo<ListStatuses>(() => new Map(list.items.map((i) => [i.item_id, i.status as Status])), [list.items]);
  useLayoutEffect(() => {
    if (seed && links) publishModel(item.id, { seed, store, links, listStatuses });
  }, [item.id, seed, store, links, listStatuses]);
  useEffect(() => () => withdrawModel(item.id), [item.id]);
  return null;
};

/** Owns one saved state and hands it to every list that uses it, so an edit in one shows in the others. */
const StateHost: React.FC<{ stateId: string; items: ProjectIndexItem[]; nodes: Map<string, PaperNode>; list: ReadingList }> = ({ stateId, items, nodes, list }) => {
  const shared = useProjectState(stateId);
  return (
    <>
      {items.map((p) => (
        <ProjectHost key={p.id} item={p} shared={shared} nodes={nodes} list={list} />
      ))}
    </>
  );
};

const usePhone = (): boolean => {
  const q = "(max-width: 760px)";
  const [phone, setPhone] = useState(() => typeof matchMedia === "function" && matchMedia(q).matches);
  useEffect(() => {
    const m = matchMedia(q);
    const on = () => setPhone(m.matches);
    on();
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return phone;
};

/** Where the reader is, in words, for the phone button. */
const Where: React.FC<{ index: ProjectIndexItem[] }> = ({ index }) => {
  const nav = useProjectNav();
  const models = useModels();
  const item = index.find((p) => p.id === nav.project);
  if (!item) return <span className="proj-faint">All works</span>;
  const theme = models.get(item.id)?.seed.themes.find((t) => t.id === nav.section);
  return <span className="proj-faint">{theme ? `${item.title} · ${theme.code}` : item.title}</span>;
};

/**
 * The left sidebar of the Reading List tab: the plain list, then each project with its sections (and, in
 * the Read view, the works of one section) as a tree. On a phone it is a button that opens the tree as a sheet.
 */
export const ProjectScopeBar: React.FC<{ listCount: number; nodes: Map<string, PaperNode>; list: ReadingList; onTab: (t: TabKey) => void }> = ({ listCount, nodes, list, onTab }) => {
  const [index, setIndex] = useState<ProjectIndexItem[]>([]);
  const [indexFailed, setIndexFailed] = useState(false);
  const sheet = useSheetOpen();
  const setSheet = (open: boolean) => setSheetState({ open });
  const nav = useProjectNav();
  const attempt = useLoadAttempt();
  const sheetEl = useRef<HTMLDivElement>(null);
  const phone = usePhone();
  const opener = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    let live = true;
    void loadProjectIndex().then((i) => {
      if (!live) return;
      setIndexFailed(!i);
      setIndex(i ?? []);
    });
    return () => {
      live = false;
    };
  }, [attempt]);
  // No projects: no sidebar, and the tab is as it was. But if the index failed while a project is chosen,
  // say so and offer to try again, or the sidebar would stay away for good.
  const shown = !(index.length === 0 && !(indexFailed && nav.project));
  const available = shown && !phone;
  // The sheet is a phone thing: widening the window closes it.
  useLayoutEffect(() => {
    setSideAvailable(available);
    setSheetState({ available: shown && phone });
  }, [available, shown, phone]);
  useEffect(
    () => () => {
      setSideAvailable(false);
      setSheetState({ available: false });
    },
    []
  );
  if (!shown) return null;

  // The hosts sit beside the sidebar element, never inside it, so crossing the phone breakpoint (which
  // swaps <aside> for <div>) does not remount them and lose their state.
  const hosts = [...new Set(index.map(stateIdOf))].map((id) => (
    <StateHost key={id} stateId={id} items={index.filter((p) => stateIdOf(p) === id)} nodes={nodes} list={list} />
  ));
  // Back to the button that opened the sheet: the project header's, when it has one, or this row's.
  const close = () => {
    setSheet(false);
    // After the re-render: a pick can swap the header's button for this row's, or hide this row's.
    requestAnimationFrame(() => {
      const shown = [...document.querySelectorAll<HTMLElement>(".proj-scope-open, .proj-side-btn")].find((el) => el.offsetParent !== null);
      shown?.focus();
    });
  };
  // Keep Tab inside the open sheet.
  const trap = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") return close();
    if (e.key !== "Tab" || !sheetEl.current) return;
    const items = [...sheetEl.current.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')].filter((el) => !el.hasAttribute("disabled"));
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    const at = document.activeElement;
    if (e.shiftKey && (at === first || !sheetEl.current.contains(at))) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (at === last || !sheetEl.current.contains(at))) {
      e.preventDefault();
      first.focus();
    }
  };
  const failure = (
    <div className="proj-empty" role="alert">
      <p>The project list could not be loaded.</p>
      <button className="tab-btn" onClick={retryProjectLoads}>
        Try again
      </button>
    </div>
  );
  const tree = index.length === 0 ? failure : null;
  if (!phone)
    return (
      <>
        {hosts}
        {/* Closed, the sidebar is gone; the page's header has the button that brings it back. */}
        {!nav.sideClosed && (
          <aside id="proj-side" className="proj-side" aria-label="Read sidebar">
            <div className="proj-side-top">
              <button type="button" className="proj-side-close" aria-expanded={true} aria-controls="proj-side" title="Close the sidebar" aria-label="Close the sidebar" onClick={() => setSideClosed(true)}>
                «
              </button>
              <ReadSwitch tab="reading" onTab={onTab} />
            </div>
            {tree ?? <ProjectTree index={index} listCount={listCount} />}
            {nav.project && <SideFilters />}
          </aside>
        )}
      </>
    );
  return (
    <>
      {hosts}
      <div className="proj-side proj-side-phone">
        {/* Hidden by CSS while a project's header carries the same button in its own row. */}
        <button ref={opener} className="proj-side-btn" aria-haspopup="dialog" aria-expanded={sheet} onClick={() => setSheet(true)} title="Lists, projects and sections; Highlights and Learn">
          <span>Read</span>
          <Where index={index} />
          <span aria-hidden="true">▾</span>
        </button>
        {sheet && (
          <>
            <div className="proj-sheet-back" onClick={close} />
            <div ref={sheetEl} className="proj-sheet" role="dialog" aria-modal="true" aria-label="Read: lists, projects and sections" onKeyDown={trap}>
              <div className="proj-sheet-head">
                <ReadSwitch
                  tab="reading"
                  onTab={(t) => {
                    setSheet(false);
                    onTab(t);
                  }}
                />
                <button className="tab-btn" onClick={close}>
                  Close
                </button>
              </div>
              <div className="proj-sheet-body">
                {tree ?? <ProjectTree index={index} listCount={listCount} onPick={close} autoFocus />}
                {nav.project && <SideFilters idSuffix="-sheet" />}
              </div>
            </div>
          </>
        )}
      </div>
    </>
  );
};
