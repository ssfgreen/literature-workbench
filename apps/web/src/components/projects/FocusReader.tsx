import React, { useCallback, useEffect, useMemo } from "react";
import { focusStep, orderedItems, projectQueue } from "../../utils/projectModel";
import { getProjectNav, setProjectNav } from "../../utils/projectNav";
import { currentItem, scopeToSection } from "../../utils/projectTree";
import type { ProjectCtx } from "./ctx";
import { FocusFrame, leaveFullScreen, requestFullScreen } from "./FocusFrame";
import { NotesEditor } from "./NotesEditor";
import { SaveNotices } from "./ProjectHeader";
import { workOf } from "./parts";

/** Leaves focus mode, and the browser's full screen with it. */
export function exitFocusMode(): void {
  setProjectNav({ focusMode: false, view: getProjectNav().focusFrom });
  leaveFullScreen();
}

/** Opens focus mode at a work, asking the browser for full screen (it needs the click or key press that called this). */
export function enterFocusMode(entry: string | null, from: "table" | "read" | "desk" | "feed" = "read"): void {
  setProjectNav({ view: "read", focusMode: true, focusFrom: from, ...(entry ? { entry } : {}) });
  requestFullScreen();
}

/**
 * Focus mode for a project: one abstract and the owner's notes on it. "Next" goes to the next work not yet
 * done in priority order (every Key, then Read in full, then Skim, then Cite only, then Set aside), under the
 * filters and section already chosen.
 */
export const FocusReader: React.FC<{ ctx: ProjectCtx }> = ({ ctx }) => {
  const { seed, store, nav } = ctx;

  // Priority order, whatever order the Table and Read view use.
  const all = useMemo(
    () => scopeToSection(orderedItems(seed, ctx.state, ctx.links, "deepest", ctx.listStatuses), ctx.section),
    [seed, ctx.state, ctx.links, ctx.listStatuses, ctx.section]
  );
  const queue = useMemo(
    () => scopeToSection(projectQueue(seed, ctx.state, ctx.links, ctx.filters, "deepest", ctx.listStatuses), ctx.section),
    [seed, ctx.state, ctx.links, ctx.filters, ctx.listStatuses, ctx.section]
  );
  const current = useMemo(() => currentItem(all, queue, nav.entry, ctx.section) ?? all[0], [all, queue, nav.entry, ctx.section]);
  const id = current?.entry.id;
  const nextId = focusStep(all, queue, id, 1)?.entry.id;
  const prevId = focusStep(all, queue, id, -1)?.entry.id;
  const index = id ? queue.findIndex((q) => q.entry.id === id) : -1;
  const left = queue.filter((q) => q.status !== "done").length;

  // Send a waiting note on the way out.
  useEffect(() => () => store.flushNotes(), [store.flushNotes]);
  // A cursor request meant for the Read view does not carry over into focus mode, or back out of it.
  useEffect(() => {
    if (getProjectNav().focus) setProjectNav({ focus: null });
  }, []);

  const move = useCallback(
    (target: string) => {
      if (id) store.flushNotes(id);
      setProjectNav({ entry: target });
    },
    [id, store.flushNotes]
  );

  const e = current?.entry;
  const node = current?.link?.node;

  return (
    <FocusFrame
      work={
        e
          ? {
              id: e.id,
              title: node?.title ?? e.title,
              authors: node ? node.authors.join(", ") : e.authors,
              year: node?.year ?? e.year,
              venue: node?.venue ?? e.container,
              paperId: node?.id,
              abstract: node?.abstract,
              noAbstract: node ? "No abstract held for this work." : "No abstract held: this work is not in the catalogue yet.",
              work: node ?? workOf(e),
            }
          : null
      }
      nextId={nextId}
      prevId={prevId}
      onMove={move}
      onExit={exitFocusMode}
      position={index >= 0 ? `${index + 1} of ${queue.length}` : `${queue.length} in queue`}
      positionTitle={`${left} not done in this queue`}
      notices={<SaveNotices ctx={ctx} />}
      keysPaused={store.needPasscode}
      notes={(slot) =>
        current && (
          <NotesEditor
            key={current.entry.id}
            ref={slot.editorRef}
            ctx={ctx}
            item={current}
            bare
            placeholder="Notes. Saved as you type."
            onFocusChange={() => {}}
            onEscape={slot.onEscape}
            onOpenMark={slot.openMark}
            foldMarks={slot.phone}
            onFinish={() => {
              store.flushNotes(current.entry.id);
              store.setStatus(current.entry.id, "done");
              slot.next();
            }}
          />
        )
      }
    />
  );
};
