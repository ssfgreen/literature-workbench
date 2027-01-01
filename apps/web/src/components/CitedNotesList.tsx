// The owner's notes on cited works, in Highlights under the follow-ups: written on a citation's card
// (PaperNote.tsx), they are found again here. A work that is not in the library opens as that card.
import React, { useCallback, useEffect, useRef, useState } from "react";
import type { Reference } from "../utils/citations";
import { listNotes, type ListedNote } from "../utils/paperNotes";
import { notesPlain } from "../utils/notesText";
import { useCitedPaper } from "./CitedPaper";

const NO_CITATIONS: never[] = [];

/** The entry a card is looked up by: as it was printed, or else what the note's row says of the work. */
const referenceOf = (n: ListedNote): Reference => ({ noteId: n.id, text: n.printed ?? [n.title, n.doi && `doi:${n.doi}`].filter(Boolean).join(". ") });

export const CitedNotesList: React.FC<{ inLibrary: (id: string) => string | undefined; onOpenPaper: (id: string) => void }> = ({ inLibrary, onOpenPaper }) => {
  const [rows, setRows] = useState<ListedNote[]>([]);
  const [failed, setFailed] = useState(false);
  const live = useRef(true);
  const asked = useRef(0);
  const load = useCallback(async () => {
    const me = ++asked.current;
    const r = await listNotes();
    if (!live.current || me !== asked.current) return;
    setFailed(r === null);
    if (r) setRows(r);
  }, []);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  // The references the open card goes by stay as they were when it was opened.
  const [refs, setRefs] = useState<Reference[]>([]);
  const { openAt, panel } = useCitedPaper(refs, NO_CITATIONS);
  const isOpen = panel !== null;
  // At first, and when a card is closed: its note may have been changed.
  useEffect(() => {
    if (!isOpen) void load();
  }, [isOpen, load]);

  if (!rows.length && !failed && !isOpen) return null;
  return (
    <section className="hl-section" aria-label="Your notes on cited works">
      <h3>Your notes on cited works {rows.length > 0 && `(${rows.length})`}</h3>
      {failed && (
        <div className="hl-notice">
          Your notes on cited works could not be loaded.{" "}
          <button type="button" className="hl-link" onClick={() => void load()}>
            Try again
          </button>
        </div>
      )}
      {rows.map((n) => {
        const title = inLibrary(n.id);
        return (
          <div key={n.id} className="hl-row">
            <div className="hl-card">
              <div className="hl-card-meta">
                <button
                  type="button"
                  className="hl-link"
                  onClick={(e) => {
                    if (title !== undefined) return onOpenPaper(n.id);
                    setRefs([referenceOf(n)]);
                    openAt(0, e.currentTarget);
                  }}
                >
                  {title ?? n.title ?? n.printed ?? n.id}
                </button>
              </div>
              <div className="hl-comment">{notesPlain(n.note)}</div>
            </div>
            <div className={`hl-status hl-status-${title !== undefined ? "in_library" : "missing"}`}>{title !== undefined ? "In library" : "Not in library"}</div>
          </div>
        );
      })}
      {panel}
    </section>
  );
};
