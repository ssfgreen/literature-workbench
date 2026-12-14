import React, { useCallback, useEffect, useRef, useState } from "react";
import type { ReadingList } from "../utils/readingListStore";
import { RichNotes } from "./projects/RichNotes";
import { MAX_LIST_NOTE } from "./ReadingListFocus";
import "./projects/projects.css";

const SAVE_AFTER_MS = 900;

interface Props {
  list: ReadingList;
  paperId: string;
  title: string;
  /** The paper's Zotero item, if any: the note is copied there as a child note on the next Zotero sync. */
  zoteroItemKey?: string | null;
  compact?: boolean;
}

/**
 * The owner's note on a paper in the Reading list (the one written in focus mode), shown and editable
 * on the paper's page and in the graph's side panel. Nothing is shown for a paper not on the list.
 */
export const ReadingNote: React.FC<Props> = ({ list, paperId, title, zoteroItemKey, compact }) => {
  const row = list.byId.get(paperId);
  // What is being typed: kept here while the list's own copy catches up.
  const [draft, setDraft] = useState<{ id: string; text: string } | null>(null);
  const pending = useRef<{ id: string; note: string } | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const listRef = useRef(list);
  listRef.current = list;
  const [, setSent] = useState(0);

  const flush = useCallback(() => {
    window.clearTimeout(timer.current);
    if (listRef.current.needPasscode) return;
    const p = pending.current;
    pending.current = null;
    if (p) listRef.current.setNote(p.id, p.note);
    setSent((n) => n + 1);
  }, []);
  // Send what is waiting when the paper changes or the panel closes.
  useEffect(() => () => flush(), [paperId, flush]);
  useEffect(() => {
    if (!list.needPasscode && pending.current) flush();
  }, [list.needPasscode, flush]);

  if (!row) return null;
  const value = draft?.id === paperId ? draft.text : (row.note ?? "");
  const locked = list.mode === "loading" || list.mode === "error";
  const saveLine =
    list.mode === "browser"
      ? "Kept in this browser only"
      : list.error || list.mode === "error" || list.needPasscode
        ? "Not saved"
        : pending.current || list.saving
          ? "Saving..."
          : value
            ? "Saved"
            : "";

  const change = (md: string) => {
    setDraft({ id: paperId, text: md });
    pending.current = { id: paperId, note: md };
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(flush, SAVE_AFTER_MS);
  };

  return (
    <div className={`reading-note ${compact ? "is-compact" : ""}`}>
      <div className="proj-notes-head">
        <span className={`proj-saveline ${saveLine === "Not saved" ? "bad" : ""}`} role="status" aria-live="polite">
          {saveLine}
        </span>
      </div>
      <RichNotes
        key={paperId}
        value={value}
        ariaLabel={`Your reading note on ${title}`}
        placeholder="Your note on this paper. Saved as you type, as in focus mode."
        maxLength={MAX_LIST_NOTE}
        disabled={locked}
        onChange={change}
        onFocus={() => {}}
        onBlur={flush}
        onEscape={() => (document.activeElement as HTMLElement | null)?.blur()}
        onFinish={flush}
      />
      <p className="reading-note-where">
        {zoteroItemKey
          ? "Copied to Zotero as a note on this item at the next Zotero sync."
          : "Goes to Zotero once this paper is in your Zotero library."}
      </p>
    </div>
  );
};
