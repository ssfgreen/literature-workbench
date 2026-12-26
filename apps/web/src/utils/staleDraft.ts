import { useEffect, useRef, type MutableRefObject } from "react";
import type { ReadingList } from "./readingListStore.ts";

/**
 * True when what is in a note editor should give way to the note as the list now has it: the note was
 * changed elsewhere (an edit made in Zotero, another panel or device), and the editor holds only what the
 * list had before. Text that is still to be saved, or whose save failed, stays.
 */
export function givesWay(draft: string, before: string, now: string, unsaved: boolean): boolean {
  return !unsaved && before !== now && draft.trim() === before.trim() && draft.trim() !== now.trim();
}

/** Clears a note editor's draft when it gives way (see givesWay). */
export function useDropStaleDraft(
  list: ReadingList,
  draft: { id: string; text: string } | null,
  drop: () => void,
  pending: MutableRefObject<{ id: string; note: string } | null>
): void {
  const seen = useRef<{ id: string; note: string } | null>(null);
  const dropRef = useRef(drop);
  dropRef.current = drop;
  const stored = draft ? (list.byId.get(draft.id)?.note ?? "") : "";
  // A failed save takes the list back to its last saved note: that is not a change made elsewhere.
  const failed = Boolean(list.error) || list.needPasscode || list.mode === "error";
  useEffect(() => {
    const was = seen.current;
    seen.current = draft ? { id: draft.id, note: stored } : null;
    if (draft && was?.id === draft.id && givesWay(draft.text, was.note, stored, Boolean(pending.current) || failed)) dropRef.current();
  }, [draft, stored, failed, pending]);
}
