import React, { useCallback, useEffect, useMemo, useState } from "react";
import type { PaperNode } from "../../types";
import { loadProjectIndex, loadProjectSeed } from "../../utils/projectLoad";
import { nextUp, projectQueue, orderedItems } from "../../utils/projectModel";
import { resolveSection, setProjectNav, useProjectNav } from "../../utils/projectNav";
import { scopeToSection } from "../../utils/projectTree";
import type { ProjectModel } from "./bridge";
import type { ProjectIndexItem, ProjectSeed } from "../../utils/projectTypes";
import type { ReadingList } from "../../utils/readingListStore";
import { retryProjectLoads, useLoadAttempt, useModel } from "./bridge";
import { AboutList } from "./AboutList";
import type { ProjectCtx } from "./ctx";
import { ProjectHeader } from "./ProjectHeader";
import { SideOpener, useSideAvailable } from "./ProjectScopeBar";
import { FocusReader } from "./FocusReader";
import { ProjectReader, ReadHeaderSlot } from "./ProjectReader";
import { ProjectTable, TableHeaderSlot } from "./ProjectTable";
import { DeskHeaderSlot, DeskView } from "./DeskView";
import { FeedHeaderSlot, FeedView } from "./FeedView";
import "./projects.css";

interface Props {
  list: ReadingList;
  nodes: Map<string, PaperNode>;
  papersPending: boolean;
  onOpenPage: (id: string, markId?: string) => void;
  onSelectPaper: (id: string) => void;
  /** Opens a paper's full text, at a character offset when one is given (the Desk's "Open in full text"). */
  onOpenReader?: (id: string, at?: number | null, markId?: string) => void;
}

/** One project of the Reading List tab: its header row, and the Table, Read, Desk or Feed view (the filters are in the sidebar). */
export const ProjectView: React.FC<Props> = ({ list, nodes, papersPending, onOpenPage, onSelectPaper, onOpenReader }) => {
  const nav = useProjectNav();
  const [item, setItem] = useState<ProjectIndexItem | null>(null);
  const [seed, setSeed] = useState<ProjectSeed | null>(null);
  const [failed, setFailed] = useState(false);
  const attempt = useLoadAttempt();

  useEffect(() => {
    let live = true;
    setSeed(null);
    setFailed(false);
    void loadProjectIndex().then((idx) => {
      if (!live) return;
      // The index could not be loaded: keep the saved choice of project and offer to try again.
      if (!idx) return setFailed(true);
      const found = idx.find((p) => p.id === nav.project);
      // An unknown project falls back to the plain list.
      if (!found) return setProjectNav({ project: null });
      setItem(found);
      loadProjectSeed(found).then(
        (s) => live && setSeed(s),
        () => live && setFailed(true)
      );
    });
    return () => {
      live = false;
    };
  }, [nav.project, attempt]);

  if (failed)
    return (
      <div className="queue-view proj-root">
        <WaitingOpener />
        <div className="proj-empty" role="alert">
          <p>The project {item ? "file" : "list"} could not be loaded.</p>
          <button className="tab-btn" onClick={retryProjectLoads}>
            Try again
          </button>
        </div>
      </div>
    );
  if (!seed || !item)
    return (
      <div className="queue-view proj-root">
        <WaitingOpener />
        <p className="proj-faint" role="status">
          Loading {item?.title ?? "the project"}...
        </p>
      </div>
    );
  return <Loaded seed={seed} list={list} nodes={nodes} papersPending={papersPending} onOpenPage={onOpenPage} onSelectPaper={onSelectPaper} onOpenReader={onOpenReader} />;
};

/** The way back to a closed sidebar while there is no project header to hold it (loading, or the load failed). */
const WaitingOpener: React.FC = () => {
  const nav = useProjectNav();
  const side = useSideAvailable();
  return side && nav.sideClosed ? <SideOpener /> : null;
};

const Loaded: React.FC<Props & { seed: ProjectSeed }> = ({ seed, list, nodes, papersPending, onOpenPage, onSelectPaper, onOpenReader }) => {
  // The sidebar owns the owner's saved state and the catalogue links, so its counts and this view agree.
  const model = useModel(seed.id);
  if (!model)
    return (
      <div className="queue-view proj-root">
        <WaitingOpener />
        <p className="proj-faint" role="status">
          Loading {seed.title}...
        </p>
      </div>
    );
  return <Shown model={model} seed={seed} list={list} nodes={nodes} papersPending={papersPending} onOpenPage={onOpenPage} onSelectPaper={onSelectPaper} onOpenReader={onOpenReader} />;
};

const Shown: React.FC<Props & { seed: ProjectSeed; model: ProjectModel }> = ({ seed, model, list, nodes, papersPending, onOpenPage, onSelectPaper, onOpenReader }) => {
  const nav = useProjectNav();
  const { store, links, listStatuses } = model;
  const [about, setAbout] = useState(false);
  const section = resolveSection(nav.section, seed.themes.map((t) => t.id));

  const entries = useMemo(() => new Map(seed.entries.map((e) => [e.id, e])), [seed]);
  const filters = useMemo(
    () => ({ priorities: nav.priorities, statuses: nav.statuses, availability: nav.availability, find: nav.find }),
    [nav.priorities, nav.statuses, nav.availability, nav.find]
  );
  const state = store.rows;
  const all = useMemo(() => orderedItems(seed, state, links, nav.order, listStatuses), [seed, state, links, nav.order, listStatuses]);
  const queue = useMemo(() => scopeToSection(projectQueue(seed, state, links, filters, nav.order, listStatuses), section), [seed, state, links, filters, nav.order, listStatuses, section]);
  const scoped = useMemo(() => scopeToSection(all, section), [all, section]);
  const next = nextUp(queue)?.entry.id ?? null;
  const locked = store.mode === "loading" || store.mode === "error";

  const openRead = useCallback((entryId: string, focus?: boolean) => setProjectNav({ view: "read", entry: entryId, focus: focus ? "editor" : null }), []);

  const ctx: ProjectCtx = { seed, store, nav, list, links, entries, state, listStatuses, filters, section, queue, all, scoped, next, locked, nodes, papersPending, onOpenPage, onSelectPaper, onOpenReader, openRead };

  return (
    <div className={`proj-root ${nav.view === "read" ? "is-read" : nav.view === "desk" ? "is-desk" : ""}`}>
      <ProjectHeader ctx={ctx} onAbout={() => setAbout(true)} Slot={nav.view === "read" ? ReadHeaderSlot : nav.view === "desk" ? DeskHeaderSlot : nav.view === "feed" ? FeedHeaderSlot : TableHeaderSlot} ownsTitle={nav.view === "table"} />
      {nav.view === "read" && nav.focusMode ? <FocusReader ctx={ctx} /> : nav.view === "read" ? <ProjectReader ctx={ctx} /> : nav.view === "desk" ? <DeskView ctx={ctx} /> : nav.view === "feed" ? <FeedView key={seed.notes_from ?? seed.id} ctx={ctx} /> : <ProjectTable ctx={ctx} />}
      {about && <AboutList seed={seed} onClose={() => setAbout(false)} />}
    </div>
  );
};
