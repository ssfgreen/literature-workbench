import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PaperNode } from "../types";
import { focusStep } from "../utils/projectModel";
import type { ReadingList, ReadingListItem } from "../utils/readingListStore";
import { FocusFrame } from "./projects/FocusFrame";
import { HighlightNotes } from "./HighlightNotes";
import { RichNotes } from "./projects/RichNotes";
import { ReadingListNotice } from "./ReadingListTable";
import { useDropStaleDraft } from "../utils/staleDraft";

/** The server keeps up to this many characters of a reading list note. */
export const MAX_LIST_NOTE = 2000;
const SAVE_AFTER_MS = 900;

interface Props {
  list: ReadingList;
  nodes: Map<string, PaperNode>;
  /** The rows as the Reading list shows them: its filters, in its order (manual order is the owner's priority). */
  rows: ReadingListItem[];
  startId: string | null;
  onExit: () => void;
}

/**
 * Focus mode for the plain Reading list: one abstract and the note on it. "Next" goes to the next row
 * not yet done, in the order the list is shown in.
 */
export const ReadingListFocus: React.FC<Props> = ({ list, nodes, rows, startId, onExit }) => {
  // Rows keep the order they had when focus mode opened, so a status change does not reshuffle them.
  const [order] = useState(() => rows.map((r) => r.item_id));
  const items = useMemo(
    () => order.map((id) => list.byId.get(id)).filter((r): r is ReadingListItem => !!r).map((r) => ({ entry: { id: r.item_id }, status: r.status, row: r })),
    [order, list.byId]
  );
  const [id, setId] = useState<string | null>(() => startId ?? items.find((i) => i.status !== "done")?.entry.id ?? items[0]?.entry.id ?? null);
  const current = items.find((i) => i.entry.id === id) ?? items[0];
  const nextId = focusStep(items, items, current?.entry.id, 1)?.entry.id;
  const prevId = focusStep(items, items, current?.entry.id, -1)?.entry.id;
  const index = current ? items.indexOf(current) : -1;
  const left = items.filter((i) => i.status !== "done").length;

  // The note being written: saved a moment after typing stops, and before moving on or leaving.
  // Kept per work: the list's own copy of the note comes back trimmed while the owner types.
  const [draft, setDraft] = useState<{ id: string; text: string } | null>(null);
  const value = current && draft?.id === current.entry.id ? draft.text : (current?.row.note ?? "");
  const pending = useRef<{ id: string; note: string } | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const listRef = useRef(list);
  listRef.current = list;
  // Re-renders the save line when a save goes out (the store may not change if the text did not).
  const [, setSent] = useState(0);
  const flush = useCallback(() => {
    window.clearTimeout(timer.current);
    // While the passcode prompt is up, keep the note: sending it would clear the change waiting for it.
    if (listRef.current.needPasscode) return;
    const p = pending.current;
    pending.current = null;
    if (p) listRef.current.setNote(p.id, p.note);
    setSent((n) => n + 1);
  }, []);
  useEffect(() => () => flush(), [flush]);
  // Once the passcode is in, send what was written meanwhile.
  useEffect(() => {
    if (!list.needPasscode && pending.current) flush();
  }, [list.needPasscode, flush]);
  useDropStaleDraft(list, draft, () => setDraft(null), pending);
  const started = useRef<string | null>(null);

  const change = (md: string) => {
    if (!current) return;
    setDraft({ id: current.entry.id, text: md });
    pending.current = { id: current.entry.id, note: md };
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(flush, SAVE_AFTER_MS);
    // The first words of a note on a work still to read start it.
    if (md.trim() && current.status === "to_read" && started.current !== current.entry.id) {
      started.current = current.entry.id;
      list.setStatus(current.entry.id, "reading");
    }
  };

  const move = useCallback(
    (target: string) => {
      flush();
      setId(target);
    },
    [flush]
  );

  const node = current ? nodes.get(current.entry.id) : undefined;
  const locked = list.mode === "loading" || list.mode === "error";
  const saveLine =
    list.mode === "browser"
      ? "Kept in this browser only"
      : list.mode === "error" || list.needPasscode
        ? "Not saved"
        : pending.current || list.saving
          ? "Saving..."
          : "Saved";

  return (
    <FocusFrame
      work={
        current
          ? {
              id: current.entry.id,
              title: node?.title ?? current.entry.id,
              authors: node ? node.authors.join(", ") : "",
              year: node?.year,
              venue: node?.venue,
              paperId: node?.id,
              abstract: node?.abstract,
              noAbstract: node ? "No abstract held for this work." : "This work is not in the catalogue.",
              work: node ?? { title: current.entry.id, authors: [], year: null },
            }
          : null
      }
      nextId={nextId}
      prevId={prevId}
      onMove={move}
      onExit={() => {
        flush();
        onExit();
      }}
      position={index >= 0 ? `${index + 1} of ${items.length}` : `${items.length} in list`}
      positionTitle={`${left} not done in this list`}
      notices={<ReadingListNotice list={list} />}
      keysPaused={list.needPasscode}
      notes={(slot) =>
        current && (
          <div className="proj-notes is-bare">
            <div className="proj-notes-head">
              <span className={`proj-saveline ${list.mode === "error" || list.error || list.needPasscode ? "bad" : ""}`} role="status" aria-live="polite">
                {list.error ? "Not saved" : saveLine}
              </span>
            </div>
            <RichNotes
              key={current.entry.id}
              ref={slot.editorRef}
              value={value}
              ariaLabel={`Your note on ${node?.title ?? current.entry.id}`}
              placeholder="Note. Saved as you type."
              maxLength={MAX_LIST_NOTE}
              disabled={locked}
              onChange={change}
              onFocus={() => {}}
              onBlur={flush}
              onEscape={slot.onEscape}
              after={<HighlightNotes work={current.entry.id} paperId={node?.id} onOpen={slot.openMark} folded={slot.phone} />}
              onFinish={() => {
                flush();
                list.setStatus(current.entry.id, "done");
                slot.next();
              }}
            />
          </div>
        )
      }
    />
  );
};
