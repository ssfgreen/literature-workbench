import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PaperNode } from "../../types";
import { loadProjectIndex, loadProjectSeed } from "../../utils/projectLoad";
import { resolveEntries } from "../../utils/projectMatch";
import type { ListStatuses, Status } from "../../utils/projectModel";
import { useProjectNav } from "../../utils/projectNav";
import { useProjectState } from "../../utils/projectStore";
import type { ProjectIndexItem, ProjectSeed } from "../../utils/projectTypes";
import type { ReadingList } from "../../utils/readingListStore";
import { publishModel, retryProjectLoads, useLoadAttempt, useModels, withdrawModel } from "./bridge";
import { ProjectTree } from "./ProjectTree";
import "./projects.css";

/**
 * Holds one project's data for the sidebar and the project view: loads the seed, owns the owner's saved
 * state and the catalogue links, and publishes them (see bridge.ts). Renders nothing.
 */
const ProjectHost: React.FC<{ item: ProjectIndexItem; nodes: Map<string, PaperNode>; list: ReadingList }> = ({ item, nodes, list }) => {
  const [seed, setSeed] = useState<ProjectSeed | null>(null);
  const store = useProjectState(item.id);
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
  if (!item) return <span className="proj-faint">Reading list</span>;
  const theme = models.get(item.id)?.seed.themes.find((t) => t.id === nav.section);
  return <span className="proj-faint">{theme ? `${item.title} · ${theme.code}` : item.title}</span>;
};

/**
 * The left sidebar of the Reading List tab: the plain list, then each project with its sections (and, in
 * the Read view, the works of one section) as a tree. On a phone it is a button that opens the tree as a sheet.
 */
export const ProjectScopeBar: React.FC<{ listCount: number; nodes: Map<string, PaperNode>; list: ReadingList }> = ({ listCount, nodes, list }) => {
  const [index, setIndex] = useState<ProjectIndexItem[]>([]);
  const [indexFailed, setIndexFailed] = useState(false);
  const [sheet, setSheet] = useState(false);
  const nav = useProjectNav();
  const attempt = useLoadAttempt();
  const sheetEl = useRef<HTMLDivElement>(null);
  const phone = usePhone();
  const opener = useRef<HTMLButtonElement>(null);
  // On a wide screen the sidebar can fold away to a thin rail; remembered in this browser.
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem("lit_reading_sidebar_hidden") === "1";
    } catch {
      return false;
    }
  });
  const toggleHidden = () =>
    setHidden((v) => {
      try {
        localStorage.setItem("lit_reading_sidebar_hidden", v ? "0" : "1");
      } catch {
        /* private mode */
      }
      return !v;
    });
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
  // The sheet is a phone thing: widening the window closes it.
  useEffect(() => {
    if (!phone) setSheet(false);
  }, [phone]);
  // No projects: no sidebar, and the tab is as it was. But if the index failed while a project is chosen,
  // say so and offer to try again, or the sidebar would stay away for good.
  if (index.length === 0 && !(indexFailed && nav.project)) return null;

  // The hosts sit beside the sidebar element, never inside it, so crossing the phone breakpoint (which
  // swaps <aside> for <div>) does not remount them and lose their state.
  const hosts = index.map((p) => <ProjectHost key={p.id} item={p} nodes={nodes} list={list} />);
  const close = () => {
    setSheet(false);
    opener.current?.focus();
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
        <aside className={`proj-side ${hidden ? "is-hidden" : ""}`} aria-label="Projects and sections">
          <button
            type="button"
            className="proj-side-toggle"
            aria-expanded={!hidden}
            title={hidden ? "Show the projects sidebar" : "Hide the projects sidebar"}
            aria-label={hidden ? "Show the projects sidebar" : "Hide the projects sidebar"}
            onClick={toggleHidden}
          >
            {hidden ? "»" : "«"}
          </button>
          {!hidden && (tree ?? <ProjectTree index={index} listCount={listCount} />)}
        </aside>
      </>
    );
  return (
    <>
      {hosts}
      <div className="proj-side proj-side-phone">
        <button ref={opener} className="proj-side-btn" aria-haspopup="dialog" aria-expanded={sheet} onClick={() => setSheet(true)}>
          <span>Projects and sections</span>
          <Where index={index} />
          <span aria-hidden="true">▾</span>
        </button>
        {sheet && (
          <>
            <div className="proj-sheet-back" onClick={close} />
            <div ref={sheetEl} className="proj-sheet" role="dialog" aria-modal="true" aria-label="Projects and sections" onKeyDown={trap}>
              <div className="proj-sheet-head">
                <b>Projects and sections</b>
                <button className="tab-btn" onClick={close}>
                  Close
                </button>
              </div>
              {tree ?? <ProjectTree index={index} listCount={listCount} onPick={close} autoFocus />}
            </div>
          </>
        )}
      </div>
    </>
  );
};
