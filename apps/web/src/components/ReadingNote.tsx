import React, { useCallback, useEffect, useRef, useState } from "react";
import type { ReadingList } from "../utils/readingListStore";
import type { NotedHighlight } from "../utils/highlightNotes";
import { HighlightNotes } from "./HighlightNotes";
import { RichNotes } from "./projects/RichNotes";
import { MAX_LIST_NOTE } from "./ReadingListFocus";
import "./projects/projects.css";
import { useDropStaleDraft } from "../utils/staleDraft";

const SAVE_AFTER_MS = 900;
const WAITING_KEY = "lit_reading_note_waiting_v1";

// Notes typed while the sync passcode was being asked for, by paper id. Sending one then would drop the
// change already waiting for the passcode, so they are kept here (and in this browser, so closing the
// panel or the page does not lose them) and sent once the passcode is in.
function readWaiting(): Record<string, string> {
  try {
    const v = JSON.parse(localStorage.getItem(WAITING_KEY) || "{}");
    return v && typeof v === "object" ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
}
function writeWaiting(w: Record<string, string>): void {
  try {
    if (Object.keys(w).length) localStorage.setItem(WAITING_KEY, JSON.stringify(w));
    else localStorage.removeItem(WAITING_KEY);
  } catch {
    // Storage full or off: the note stays on screen as "Not saved".
  }
}

interface Props {
  list: ReadingList;
  paperId: string;
  title: string;
  /** The paper's Zotero item, if any: the note is copied there as a child note on the next Zotero sync. */
  zoteroItemKey?: string | null;
  compact?: boolean;
  /** Shows the passage of one of the owner's commented highlights, which are then listed at the end of the note. */
  onOpenMark?: (h: NotedHighlight) => void;
}

/**
 * The owner's note on a paper in the Reading list (the one written in focus mode), shown and editable
 * on the paper's page and in the graph's side panel. Nothing is shown for a paper not on the list.
 */
export const ReadingNote: React.FC<Props> = ({ list, paperId, title, zoteroItemKey, compact, onOpenMark }) => {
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
    const p = pending.current;
    if (listRef.current.needPasscode) {
      // Kept until the passcode is in, even if this panel closes first.
      if (p) writeWaiting({ ...readWaiting(), [p.id]: p.note });
      return;
    }
    pending.current = null;
    if (p) {
      listRef.current.setNote(p.id, p.note);
      const w = readWaiting();
      if (p.id in w) {
        delete w[p.id];
        writeWaiting(w);
      }
    }
    setSent((n) => n + 1);
  }, []);
  // Send what is waiting when the paper changes or the panel closes.
  useEffect(() => () => flush(), [paperId, flush]);
  // A note left waiting for the passcode on this paper comes back into the editor.
  useEffect(() => {
    const w = readWaiting()[paperId];
    if (w !== undefined && !pending.current) {
      setDraft({ id: paperId, text: w });
      pending.current = { id: paperId, note: w };
    }
  }, [paperId]);
  // Once the passcode is in: this note, then any others left waiting.
  useEffect(() => {
    if (list.needPasscode || list.mode !== "database") return;
    if (pending.current) flush();
    const w = readWaiting();
    const ids = Object.keys(w);
    if (!ids.length) return;
    for (const id of ids) if (listRef.current.byId.has(id)) listRef.current.setNote(id, w[id]);
    writeWaiting({});
  }, [list.needPasscode, list.mode, flush]);
  // A newer note saved elsewhere (focus mode, another panel, Zotero) replaces an idle draft here.
  const stored = row?.note ?? "";
  useDropStaleDraft(list, draft, () => setDraft(null), pending);

  if (!row) return null;
  const value = draft?.id === paperId ? draft.text : stored;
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
    // The first words of a note on a paper still to read start it, as in focus mode.
    if (md.trim() && row.status === "to_read" && !list.needPasscode) list.setStatus(paperId, "reading");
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
        after={onOpenMark && <HighlightNotes work={paperId} paperId={paperId} onOpen={onOpenMark} />}
      />
      <p className="reading-note-where">
        {list.mode === "browser"
          ? "Kept in this browser only, so it is not copied to Zotero."
          : zoteroItemKey
          ? "Copied to Zotero as a note on this item at the next Zotero sync."
          : "Goes to Zotero once this paper is in your Zotero library."}
      </p>
    </div>
  );
};
