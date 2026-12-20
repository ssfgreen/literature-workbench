import React, { useEffect, useMemo, useRef, useState } from "react";
import { orderedItems, PRIORITY_LABELS, projectQueue, themeProgress, type QueueItem } from "../../utils/projectModel";
import { setProjectNav, useProjectNav, resolveSection } from "../../utils/projectNav";
import { currentItem, isTypingTarget, scopeToSection, treeMove, type TreeRow } from "../../utils/projectTree";
import type { ProjectIndexItem } from "../../utils/projectTypes";
import { useModels, type ProjectModel } from "./bridge";
import { shortLabel } from "./parts";

const MARK = { to_read: "○", reading: "◐", done: "●" } as const;
const STATUS_WORD = { to_read: "to read", reading: "reading", done: "done" } as const;
const LETTER = { full: "F", skim: "S", cite: "C", aside: "A" } as const;

interface NodeProps {
  id: string;
  level: number;
  selected?: boolean;
  current?: boolean;
  expanded?: boolean;
  onToggle?: () => void;
  onSelect: (e?: React.MouseEvent) => void;
  className?: string;
  children?: React.ReactNode;
  group?: React.ReactNode;
}

/** One treeitem: the row (what is clicked) and, when open, its group of children. */
const Node: React.FC<NodeProps> = ({ id, level, selected, current, expanded, onToggle, onSelect, className, children, group }) => (
  <li role="none">
    <div
      role="treeitem"
      data-node={id}
      aria-level={level}
      aria-expanded={expanded}
      aria-selected={selected !== undefined ? selected : undefined}
      aria-current={current ? "true" : undefined}
      tabIndex={-1}
      className={`proj-node lv${level} ${selected ? "selected" : ""} ${current ? "current" : ""} ${className ?? ""}`}
      onClick={(e) => onSelect(e)}
    >
      {onToggle ? (
        <span
          className="proj-twisty"
          aria-hidden="true"
          onClick={(e) => {
            e.stopPropagation();
            onToggle();
          }}
        >
          {expanded ? "▾" : "▸"}
        </span>
      ) : (
        <span className="proj-twisty" aria-hidden="true" />
      )}
      {children}
    </div>
    {group && expanded && <ul role="group">{group}</ul>}
  </li>
);

const Count: React.FC<{ children: React.ReactNode; label?: string }> = ({ children, label }) => (
  <span className="proj-node-count" aria-label={label}>
    {children}
  </span>
);

const ProjectBranch: React.FC<{ item: ProjectIndexItem; model: ProjectModel | undefined; pick: () => void; inSheet: boolean }> = ({ item, model, pick, inSheet }) => {
  const nav = useProjectNav();
  const here = nav.project === item.id;
  const folded = nav.treeFolded[item.id] ?? false;
  const seed = model?.seed;
  const section = seed ? resolveSection(nav.section, seed.themes.map((t) => t.id)) : null;
  const rows = model?.store.rows;
  const all = useMemo(() => (model && rows ? orderedItems(model.seed, rows, model.links, nav.order, model.listStatuses) : []), [model, rows, nav.order]);
  const queue = useMemo(
    () =>
      model && rows
        ? projectQueue(model.seed, rows, model.links, { priorities: nav.priorities, statuses: nav.statuses, availability: nav.availability, find: nav.find }, nav.order, model.listStatuses)
        : [],
    [model, rows, nav.priorities, nav.statuses, nav.availability, nav.find, nav.order]
  );
  const reading = here && nav.view === "read";
  const cur = reading ? currentItem(all, scopeToSection(queue, section), nav.entry, section) : undefined;
  const worksTheme = reading ? (section ?? cur?.entry.theme ?? null) : null;

  const selectProject = () => {
    setProjectNav({ project: item.id, section: null });
    pick();
  };
  const selectSection = (theme: string) => {
    setProjectNav({ project: item.id, section: theme });
    pick();
  };
  // The Read view lists the works of the project: keep the project open there, or the list is out of reach.
  useEffect(() => {
    if (reading && folded) setProjectNav({ treeFolded: { ...nav.treeFolded, [item.id]: false } });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reading, item.id]);
  const selectWork = (entryId: string, e?: React.MouseEvent) => {
    setProjectNav({ project: item.id, view: "read", entry: entryId, focus: null });
    pick();
    // After a mouse pick the reader has the focus (not the notes editor), so j, k and n work at once.
    // A key pick keeps the focus in the tree, and the phone sheet hands it back to its button.
    if (e && e.detail > 0 && !inSheet) requestAnimationFrame(() => document.querySelector<HTMLElement>(".proj-paper")?.focus());
  };

  const themeNodes = seed?.themes.map((t) => {
    const p = model && rows ? themeProgress(seed, rows, model.links, t.id, model.listStatuses) : null;
    const open = worksTheme === t.id;
    const works: QueueItem[] = open ? queue.filter((q) => q.entry.theme === t.id) : [];
    const label = t.code === t.title ? t.title : `${t.code} ${t.title}`;
    return (
      <Node
        key={t.id}
        id={`s:${item.id}:${t.id}`}
        level={3}
        selected={here && section === t.id}
        expanded={reading ? open : undefined}
        onSelect={() => selectSection(t.id)}
        className={t.id === "set-aside" ? "is-aside" : ""}
        group={
          open && (
            <>
              {works.length === 0 && (
                <li role="none" className="proj-faint proj-node-none">
                  No works match these filters.
                </li>
              )}
              {works.map((w) => (
                <Node key={w.entry.id} id={`w:${item.id}:${w.entry.id}`} level={4} current={cur?.entry.id === w.entry.id} onSelect={(e) => selectWork(w.entry.id, e)} className={`proj-work ${w.priority === "aside" ? "is-aside" : ""}`}>
                  <span className="proj-mark" role="img" aria-label={STATUS_WORD[w.status]}>
                    {MARK[w.status]}
                  </span>
                  <span className="proj-node-label">{shortLabel(w.entry)}</span>
                  {model!.store.notesFor(w.entry.id).trim() && (
                    <span title="You have notes on this work" role="img" aria-label="has notes">
                      ✎
                    </span>
                  )}
                  {model!.store.failedIds.includes(w.entry.id) && (
                    <span className="proj-unsaved-mark" title="Your notes on this work are not saved" role="img" aria-label="notes not saved">
                      !
                    </span>
                  )}
                  <span className={`proj-letter ${w.changed ? "changed" : ""}`} role="img" aria-label={PRIORITY_LABELS[w.priority]}>{LETTER[w.priority]}</span>
                </Node>
              ))}
            </>
          )
        }
      >
        <span className="proj-node-label">{label}</span>
        {p && <Count label={`${p.done} of ${p.total} done`}>{p.done} of {p.total}</Count>}
      </Node>
    );
  });

  return (
    <Node
      id={`p:${item.id}`}
      level={2}
      selected={here && section === null}
      expanded={!folded}
      onToggle={() => setProjectNav({ treeFolded: { ...nav.treeFolded, [item.id]: !folded } })}
      onSelect={selectProject}
      className="proj-project"
      group={themeNodes}
    >
      <span className="proj-node-label">{item.title}</span>
      <Count>({item.works})</Count>
    </Node>
  );
};

/** The tree: All works (the plain reading list), then a Projects heading and each project with its sections. */
export const ProjectTree: React.FC<{ index: ProjectIndexItem[]; listCount: number; onPick?: () => void; autoFocus?: boolean }> = ({ index, listCount, onPick, autoFocus }) => {
  const nav = useProjectNav();
  const models = useModels();
  const root = useRef<HTMLUListElement>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const pick = () => onPick?.();

  const selectedId = (() => {
    if (!nav.project) return "list";
    const m = models.get(nav.project);
    const sec = m ? resolveSection(nav.section, m.seed.themes.map((t) => t.id)) : null;
    return sec ? `s:${nav.project}:${sec}` : `p:${nav.project}`;
  })();

  const items = () => [...(root.current?.querySelectorAll<HTMLElement>("[role=treeitem]") ?? [])];
  // One node is in the tab order: the one last focused, else the selected one, else the first.
  useEffect(() => {
    const all = items();
    const active = all.find((e) => e.dataset.node === focusId) ?? all.find((e) => e.dataset.node === selectedId) ?? all[0];
    for (const e of all) e.tabIndex = e === active ? 0 : -1;
  });
  useEffect(() => {
    if (autoFocus) (items().find((e) => e.dataset.node === selectedId) ?? items()[0])?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (isTypingTarget(e.target as HTMLElement) || e.ctrlKey || e.metaKey || e.altKey) return;
    const el = (e.target as HTMLElement).closest<HTMLElement>("[role=treeitem]");
    if (!el?.dataset.node) return;
    const all = items();
    const rows: TreeRow[] = all.map((n) => ({
      id: n.dataset.node!,
      parent: n.parentElement?.closest<HTMLElement>("[role=group]")?.parentElement?.querySelector<HTMLElement>(":scope > [role=treeitem]")?.dataset.node ?? null,
      expanded: n.hasAttribute("aria-expanded") ? n.getAttribute("aria-expanded") === "true" : undefined,
    }));
    const act = treeMove(rows, el.dataset.node, e.key);
    if (!act) return;
    // These keys belong to the tree: keep the Read view's shortcuts (arrows step through works) out of it.
    e.preventDefault();
    e.stopPropagation();
    if ("focus" in act) all.find((n) => n.dataset.node === act.focus)?.focus();
    else if ("select" in act) all.find((n) => n.dataset.node === act.select)?.click();
    else {
      const id = "expand" in act ? act.expand : act.collapse;
      if (id.startsWith("p:")) {
        setProjectNav({ treeFolded: { ...nav.treeFolded, [id.slice(2)]: "collapse" in act } });
      } else if ("expand" in act) {
        // A section opens by being picked: its works show in the Read view.
        all.find((n) => n.dataset.node === id)?.click();
      } else {
        // A section closes by going back to its project.
        const parent = rows.find((r) => r.id === id)?.parent;
        all.find((n) => n.dataset.node === parent)?.focus();
      }
    }
  };

  return (
    <nav className="proj-tree-wrap" aria-label="Projects and sections">
      <ul ref={root} role="tree" aria-label="Projects and sections" className="proj-tree" onKeyDown={onKeyDown} onFocus={(e) => setFocusId((e.target as HTMLElement).dataset.node ?? null)}>
        <Node
          id="list"
          level={1}
          selected={nav.project === null}
          onSelect={() => {
            setProjectNav({ project: null, section: null });
            pick();
          }}
        >
          <span className="proj-node-label">All works</span>
          <Count>({listCount})</Count>
        </Node>
        <li role="presentation" className="proj-tree-heading">
          Projects
        </li>
        {index.map((p) => (
          <ProjectBranch key={p.id} item={p} model={models.get(p.id)} pick={pick} inSheet={!!onPick} />
        ))}
      </ul>
    </nav>
  );
};
