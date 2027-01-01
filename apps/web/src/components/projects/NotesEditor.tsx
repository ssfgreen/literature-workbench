import React, { forwardRef, useState } from "react";
import { MAX_NOTES } from "../../utils/projectStore";
import { PRIORITY_LABELS, STATUSES, STATUS_LABELS, type QueueItem } from "../../utils/projectModel";
import type { ProjectCtx } from "./ctx";
import { PopMenu } from "./ProjectHeader";
import type { NotedHighlight } from "../../utils/highlightNotes";
import { HighlightNotes } from "../HighlightNotes";
import { shortLabel } from "./parts";
import { RichNotes, type RichNotesHandle } from "./RichNotes";

const clock = (at: string) => {
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
};

interface Props {
  ctx: ProjectCtx;
  item: QueueItem;
  /** Ctrl or Cmd with Enter: save, mark done, go on. */
  onFinish: () => void;
  onEscape: () => void;
  onFocusChange: (focused: boolean) => void;
  /** Focus mode: only the editor and its save line, without the status. */
  bare?: boolean;
  placeholder?: string;
  /** The Read view's footer row: what goes before the save line and status (Prev), and after them (Next). */
  footStart?: React.ReactNode;
  footEnd?: React.ReactNode;
  /** Shows the passage of one of the owner's commented highlights, which are listed at the end of the notes. */
  onOpenMark: (h: NotedHighlight) => void;
  /** List them as one line to open (focus mode on a phone). */
  foldMarks?: boolean;
}

/**
 * the owner's free text notes for one work: the editor, the conflict bar, and a footer row with the save
 * line and the status (with the caller's Prev and Next either side). Bare (focus mode): the save line above.
 */
export const NotesEditor = forwardRef<RichNotesHandle, Props>(({ ctx, item, onFinish, onEscape, onFocusChange, bare, placeholder, footStart, footEnd, onOpenMark, foldMarks }, ref) => {
  const { store } = ctx;
  const id = item.entry.id;
  const text = store.notesFor(id);
  const state = store.noteState(id);
  const [showTheirs, setShowTheirs] = useState(false);
  const [taken, setTaken] = useState<"copied" | "failed" | null>(null);
  const locked = ctx.locked;
  const label = shortLabel(item.entry);

  const change = (value: string) => {
    store.setNotes(id, value);
    // The first character of a note on a "To read" work starts it.
    if (text === "" && value !== "" && item.status === "to_read") store.setStatus(id, "reading");
  };

  let line: React.ReactNode = "";
  switch (state.kind) {
    case "loading":
      line = "Loading your notes...";
      break;
    case "saved":
      line = `Saved ${clock(state.at)}`.trim();
      break;
    case "typing":
    case "saving":
      line = "Saving...";
      break;
    case "browser":
      line = "Kept in this browser only";
      break;
    case "unsaved":
      line = (
        <>
          Not saved ·{" "}
          <button className="proj-linkbtn" onClick={() => store.retryNotes(id)}>
            Retry
          </button>
        </>
      );
      break;
    case "conflict":
      line = "Changed on another device";
      break;
  }
  if (store.mode === "error" && store.unsavedIds.includes(id)) line = "Not saved";
  const conflict = state.kind === "conflict" ? state.conflict : undefined;
  const saveline = (
    <span className={`proj-saveline ${state.kind === "unsaved" || state.kind === "conflict" || (store.mode === "error" && store.unsavedIds.includes(id)) ? "bad" : ""}`} role="status" aria-live="polite">
      {line}
    </span>
  );

  return (
    <div className={`proj-notes ${bare ? "is-bare" : ""}`}>
      {bare && <div className="proj-notes-head">{saveline}</div>}
      {conflict && (
        <div className="proj-conflict" role="alert">
          <p>These notes were changed on another device.</p>
          <div className="proj-conflict-actions">
            <button className="tab-btn" onClick={() => store.keepMine(id)}>
              Keep mine
            </button>
            <button
              className="tab-btn"
              onClick={() => {
                setShowTheirs(false);
                void store.takeTheirs(id).then((ok) => setTaken(ok ? "copied" : "failed"));
              }}
            >
              Take theirs
            </button>
            <button className="tab-btn" aria-pressed={showTheirs} onClick={() => setShowTheirs(!showTheirs)}>
              {showTheirs ? "Hide theirs" : "Show theirs"}
            </button>
          </div>
          {showTheirs && <textarea className="proj-theirs" readOnly aria-label="The notes on the other device" value={conflict.theirs} />}
        </div>
      )}
      {taken && (
        <p className="proj-faint" role="status">
          {taken === "copied" ? "Your text was copied to the clipboard before it was replaced." : "Your text could not be copied. It is kept in this browser."}
        </p>
      )}
      <RichNotes
        ref={ref}
        value={text}
        ariaLabel={`Your notes on ${label}`}
        placeholder={placeholder ?? "Your notes on this work. Saved as you type."}
        maxLength={MAX_NOTES}
        disabled={locked}
        onChange={change}
        onFocus={() => onFocusChange(true)}
        onBlur={() => {
          onFocusChange(false);
          store.flushNotes(id);
        }}
        onEscape={onEscape}
        onFinish={onFinish}
        after={<HighlightNotes work={id} paperId={item.link?.node.id} onOpen={onOpenMark} folded={foldMarks} />}
      />
      {text.length >= 18000 && (
        <p className="proj-faint" aria-live="polite">
          {text.length.toLocaleString("en-GB")} of {MAX_NOTES.toLocaleString("en-GB")} characters
        </p>
      )}
      {!bare && (
        <div className="proj-readfoot">
          <div className="proj-readfoot-start">{footStart}</div>
          <div className="proj-readfoot-mid">
            {saveline}
            <PopMenu
              className={`proj-statusmenu is-${item.status}`}
              align="right"
              disabled={locked}
              ariaLabel={`Status: ${STATUS_LABELS[item.status]}`}
              title="Change the status (d toggles done)"
              label={
                <>
                  {STATUS_LABELS[item.status]}
                  <span className="proj-caret" aria-hidden="true">
                    ▾
                  </span>
                </>
              }
              items={STATUSES.map((st) => ({ label: STATUS_LABELS[st], checked: item.status === st, disabled: locked, onSelect: () => store.setStatus(id, st) }))}
            />
          </div>
          <div className="proj-readfoot-end">{footEnd}</div>
        </div>
      )}
      <span className="proj-sr">Priority is {PRIORITY_LABELS[item.priority]}.</span>
    </div>
  );
});
NotesEditor.displayName = "NotesEditor";
