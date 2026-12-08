import React, { useEffect, useRef } from "react";
import { PRIORITY_LABELS, type QueueItem } from "../../utils/projectModel";
import type { ProjectCtx } from "./ctx";
import { shortLabel } from "./parts";

const MARK = { to_read: "○", reading: "◐", done: "●" } as const;
const STATUS_WORD = { to_read: "to read", reading: "reading", done: "done" } as const;
const LETTER = { full: "F", skim: "S", cite: "C", aside: "A" } as const;

/** The queue under the current filters, grouped by theme (or by priority), with done counts. */
export const ReaderRail: React.FC<{ ctx: ProjectCtx; currentId: string; onPick: (id: string) => void; className?: string }> = ({ ctx, currentId, onPick, className }) => {
  const cur = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cur.current?.scrollIntoView({ block: "nearest" });
  }, [currentId]);
  const byPriority = ctx.nav.order === "deepest" || ctx.nav.order === "ranked";
  const ranked = ctx.nav.order === "ranked";
  const rankById = new Map(ctx.queue.map((it, idx) => [it.entry.id, idx + 1]));
  const groups: Array<{ id: string; title: string; items: QueueItem[] }> = [];
  for (const it of ctx.queue) {
    const id = byPriority ? it.priority : it.entry.theme;
    let g = groups.find((x) => x.id === id);
    if (!g) {
      g = { id, title: byPriority ? PRIORITY_LABELS[it.priority] : (ctx.seed.themes.find((t) => t.id === id)?.code ?? id), items: [] };
      groups.push(g);
    }
    g.items.push(it);
  }
  return (
    <nav className={`proj-rail ${className ?? ""}`} aria-label="Works in this queue">
      {groups.length === 0 && <p className="proj-faint proj-pad">No works match these filters.</p>}
      {groups.map((g) => (
        <div key={g.id} className="proj-rail-group">
          <div className="proj-rail-head">
            <b>{g.title}</b>
            <span className="proj-faint">
              {g.items.filter((i) => i.status === "done").length} of {g.items.length}
            </span>
          </div>
          {g.items.map((it) => {
            const here = it.entry.id === currentId;
            return (
              <button
                key={it.entry.id}
                ref={here ? cur : undefined}
                className={`proj-rail-item ${here ? "current" : ""} ${it.priority === "aside" ? "is-aside" : ""}`}
                aria-current={here ? "true" : undefined}
                onClick={() => onPick(it.entry.id)}
              >
                <span className="proj-mark" aria-label={STATUS_WORD[it.status]} role="img">
                  {MARK[it.status]}
                </span>
                <span className="proj-rail-label">
                  {ranked ? `${rankById.get(it.entry.id)}. ` : ""}
                  {shortLabel(it.entry)}
                </span>
                {ctx.store.notesFor(it.entry.id).trim() && <span title="You have notes on this work" aria-label="has notes" role="img">✎</span>}
                {ctx.store.failedIds.includes(it.entry.id) && (
                  <span className="proj-unsaved-mark" title="Your notes on this work are not saved" aria-label="notes not saved" role="img">
                    !
                  </span>
                )}
                <span className={`proj-letter ${it.changed ? "changed" : ""}`} title={PRIORITY_LABELS[it.priority]}>
                  {LETTER[it.priority]}
                </span>
              </button>
            );
          })}
        </div>
      ))}
    </nav>
  );
};
