// The owner's own highlights and comments on a paper's full text (paper marks, utils/paperMarks.ts), with
// the same colour bar and editor as on an abstract: select words and pick a colour (or press 1 to 8);
// click a highlight (or Tab to it and press Enter) to change its colour, add a comment or remove it.
// The bar's Prompt button (or P) and the editor's "Write a prompt" open the memory composer instead.
//
// Used by the full text read from the PDF (learn/PdfPane.tsx) and by the stored Markdown text
// (FocusReading.tsx). The host says how a selection becomes a mark (its page and words), and draws the
// marks; this file reads the selection and shows the bar and the editor.
//
// On a touch screen the browser puts its own menu (Copy, Look Up) by the selection and fires no mouse
// events, so the selection is read as it changes and the colours come up as a bar docked to the edge
// of the screen, as on an abstract.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { EDITOR_ROOM, HighlightEditor, Popover, Toolbar, dockFor, useCoarsePointer, type Dock, promptAfter, promptable, type HighlightActions } from "./HighlightableAbstract";
import { labelOf, paletteOf, type PaletteEntry } from "../utils/abstractHighlights";
import type { PaperMark, PaperMarks } from "../utils/paperMarks";

/** What a selection is as a mark: the page it is on and its words. */
export interface PickedText {
  page: number;
  quote: string;
  /** Where the paragraph it is in starts, as an offset of the stored reader text; only when that text is what is read. */
  at?: number;
}

interface Offer {
  pick: PickedText;
  rect: DOMRect;
  dock?: Dock;
}

interface Editing {
  id: string;
  rect: DOMRect;
  focusComment?: boolean;
  keyboard?: boolean;
  opener?: HTMLElement | null;
}

/** The longest quotation a mark may hold (MAX_QUOTE in api/_routes/paper-marks.js). */
const MAX_QUOTE = 4000;

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** The words of a range, with their white space squashed: what a mark quotes. */
export const quoteOf = (range: Range): string => squash(range.toString());

export interface OwnMarksUi {
  /** Spread on the element that holds the text: reads a mouse selection when the button is let go. */
  scope: { className: string; onPointerDown: (e: React.PointerEvent) => void };
  /** Open the editor on a mark the owner clicked or pressed Enter on. */
  open: (id: string, el: HTMLElement, keyboard?: boolean) => void;
  /** The bar and the editor, to render anywhere in the host (they are portalled to the page). */
  panels: React.ReactNode;
  /** The id of the mark whose editor is open, for drawing it as active. */
  active: string | null;
}

/**
 * The selection bar and the mark editor for the text inside `root`. `read` turns a selection (a copy
 * of it, which may be changed) into a mark's page and words, or null when it cannot be one. Memory
 * prompts are written about `paperId`, the catalogue's id of the paper, else about the marks' work.
 */
export function useOwnMarks(marks: PaperMarks | undefined, root: React.RefObject<HTMLElement | null>, read: (range: Range) => PickedText | null, paperId?: string): OwnMarksUi {
  const touch = useCoarsePointer();
  const enabled = !!marks;
  const [offer, setOffer] = useState<Offer | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const pointerDown = useRef(false);
  /** A finger is on the docked bar: the selection it cleared must not take the bar away with it. */
  const pressing = useRef(false);
  const readRef = useRef(read);
  readRef.current = read;
  const marksRef = useRef(marks);
  marksRef.current = marks;

  /** True when the selection covers some of the text. */
  const selectionHere = useCallback(() => {
    const sel = window.getSelection();
    const el = root.current;
    if (!sel || !el || sel.isCollapsed || !sel.rangeCount) return false;
    const r = sel.getRangeAt(0);
    return el.contains(r.startContainer) || el.contains(r.endContainer);
  }, [root]);

  const readSelection = useCallback(() => {
    // The docked bar never outlives the selection it was offered for (it has no click outside to close it).
    const none = () => {
      if (touch) setOffer(null);
    };
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount || !selectionHere()) return none();
    // A copy: the host may cut it to one paragraph, and the reader's own selection must stay as it is.
    const range = sel.getRangeAt(0).cloneRange();
    const pick = readRef.current(range);
    if (!pick || pick.quote.length < 2 || pick.quote.length > MAX_QUOTE) return none();
    const rect = range.getBoundingClientRect();
    setEditing(null);
    setOffer((prev) => {
      if (prev && prev.pick.page === pick.page && prev.pick.quote === pick.quote && prev.pick.at === pick.at) return prev;
      // The bar keeps its edge while the handles are dragged, so it does not jump about.
      const dock = touch ? prev?.dock || dockFor(rect) : undefined;
      return { pick, rect, dock };
    });
  }, [touch, selectionHere]);

  // Touch and keyboard selection: read once the selection settles. Mouse: read on release, wherever
  // the button is let go. On a touch screen the bar follows the selection and goes when it does, unless
  // a finger on the bar is what cleared it.
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onChange = () => {
      clearTimeout(timer);
      if (pointerDown.current) return;
      timer = setTimeout(
        () => {
          if (selectionHere()) readSelection();
          else if (touch && !pressing.current) setOffer(null);
        },
        touch ? 150 : 350
      );
    };
    document.addEventListener("selectionchange", onChange);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("selectionchange", onChange);
    };
  }, [enabled, readSelection, selectionHere, touch]);

  // A press on the docked bar clears the selection on some phones before the tap lands. Hold the bar
  // until the finger is up and the tap has had its turn, then let it go if nothing was picked.
  const pressTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(pressTimer.current), []);
  const onBarPress = useCallback(() => {
    pressing.current = true;
    clearTimeout(pressTimer.current);
    const up = () => {
      document.removeEventListener("pointerup", up, true);
      document.removeEventListener("pointercancel", up, true);
      clearTimeout(pressTimer.current);
      pressTimer.current = setTimeout(() => {
        pressing.current = false;
        if (!selectionHere()) setOffer(null);
      }, 400);
    };
    document.addEventListener("pointerup", up, true);
    document.addEventListener("pointercancel", up, true);
  }, [selectionHere]);

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (e.pointerType !== "mouse" || !enabled) return;
      // A press in the bar or the editor (portalled, but inside the host in React's tree) is not a selection.
      if ((e.target as Element | null)?.closest?.(".ah-pop")) return;
      pointerDown.current = true;
      const up = () => {
        pointerDown.current = false;
        setTimeout(readSelection, 0);
      };
      document.addEventListener("pointerup", up, { once: true, capture: true });
    },
    [enabled, readSelection]
  );

  const closeOffer = useCallback(() => setOffer(null), []);
  const closeEditor = useCallback(() => setEditing(null), []);

  const create = (p: PaletteEntry, o: Offer) => {
    const m = marksRef.current;
    if (!m) return;
    const id = m.add(o.pick.page, o.pick.quote, p.cls);
    // Measured now: the text may have scrolled since the selection was read.
    const sel = window.getSelection();
    const live = sel && sel.rangeCount ? sel.getRangeAt(0).getBoundingClientRect() : null;
    const rect = live && (live.width || live.height) ? live : o.rect;
    sel?.removeAllRanges();
    setOffer(null);
    setEditing(p.askComment ? { id, rect, focusComment: true } : null);
  };

  const promptPaper = paperId ?? marks?.work ?? null;
  /** A memory prompt about the selected words. No mark is made. */
  const prompt = (paper: string, { pick }: Offer) => {
    window.getSelection()?.removeAllRanges();
    promptAfter(() => setOffer(null), { kind: "text", paper_id: paper, quote: pick.quote, page: pick.page, at: pick.at });
  };

  const open = useCallback((id: string, el: HTMLElement, keyboard?: boolean) => {
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    setOffer(null);
    setEditing({ id, rect: el.getBoundingClientRect(), keyboard, opener: el });
  }, []);

  const byId = useMemo(() => new Map((marks?.marks ?? []).map((m) => [m.id, m])), [marks?.marks]);
  const mark = editing ? byId.get(editing.id) : undefined;
  // The mark was removed (here, or on another device): close its editor.
  useEffect(() => {
    if (editing && !byId.has(editing.id)) setEditing(null);
  }, [editing, byId]);

  const editRect = editing?.rect ?? null;
  const editDock = useMemo(() => (touch && editRect ? dockFor(editRect, EDITOR_ROOM) : undefined), [touch, editRect]);

  const panels = !marks ? null : (
    <>
      {offer && (
        <Popover rect={offer.rect} onClose={closeOffer} label="Highlight the selection" dock={touch ? (offer.dock ?? "bottom") : undefined} followsSelection onPress={onBarPress}>
          <Toolbar onPick={(p) => create(p, offer)} onPrompt={promptPaper && promptable(offer.pick.quote) ? () => prompt(promptPaper, offer) : undefined} onClose={closeOffer} />
        </Popover>
      )}
      {editing && mark && (
        <Popover rect={editing.rect} onClose={closeEditor} label={`${labelOf({ colour: mark.color as never })} highlight`} dock={editDock} focusFirst={editing.keyboard && !editing.focusComment} returnTo={editing.opener}>
          <MarkEditor key={mark.id} mark={mark} marks={marks} promptPaper={promptPaper} focusComment={editing.focusComment} onClose={closeEditor} />
        </Popover>
      )}
    </>
  );

  return { scope: { className: "ah-scope", onPointerDown }, open, panels, active: editing?.id ?? null };
}

function MarkEditor({ mark, marks, promptPaper, focusComment, onClose }: { mark: PaperMark; marks: PaperMarks; promptPaper: string | null; focusComment?: boolean; onClose: () => void }) {
  const latest = useRef(marks);
  latest.current = marks;
  const id = mark.id;
  const actions = useMemo<HighlightActions>(
    () => ({
      current: () => {
        const m = latest.current.marks.find((x) => x.id === id);
        return m ? { colour: m.color, comment: m.comment || undefined } : undefined;
      },
      update: (patch) =>
        latest.current.update(id, {
          ...(patch.colour ? { color: patch.colour } : {}),
          ...("comment" in patch ? { comment: patch.comment ?? "" } : {}),
        }),
      remove: () => latest.current.remove(id),
    }),
    [id]
  );
  return (
    <HighlightEditor
      colour={mark.color}
      comment={mark.comment || undefined}
      actions={actions}
      focusComment={focusComment}
      onClose={onClose}
      onPrompt={
        promptPaper && promptable(mark.quote)
          ? (note) => promptAfter(onClose, { kind: "text", paper_id: promptPaper, ref: id, quote: mark.quote, page: mark.page, note: note || undefined })
          : undefined
      }
      foot={<SavedWhere marks={marks} />}
    />
  );
}

/** Where the marks are kept, when that is anywhere but the database, and the passcode when it is wanted. */
export function SavedWhere({ marks }: { marks: PaperMarks }) {
  const [code, setCode] = useState("");
  if (marks.saved === "passcode")
    return (
      <form
        className="ah-problem"
        onSubmit={(e) => {
          e.preventDefault();
          if (code) marks.submitPasscode(code);
          setCode("");
        }}
      >
        <span>Kept in this browser until the sync passcode is entered.</span>
        <input type="password" aria-label="Sync passcode" value={code} onChange={(e) => setCode(e.target.value)} placeholder="Passcode" autoComplete="current-password" />
        <button type="submit" className="tab-btn">
          Save
        </button>
      </form>
    );
  if (marks.saved === "error") return <p className="ah-faint">Kept in this browser: the database could not be reached.</p>;
  if (marks.saved === "browser") return <p className="ah-faint">Kept in this browser only.</p>;
  return null;
}

/** The look of one of the owner's marks: the abstract's colour, and its letter chip at the start. `all`: every mark over these words. */
export function ownMarkProps(m: PaperMark, first: boolean, active: boolean, all: readonly string[]): React.HTMLAttributes<HTMLElement> & { "data-mark": string; "data-marks": string; "data-chip"?: string } {
  const p = paletteOf(m.color);
  return {
    className: `ah-mark ah-${p.cls} own-mark${m.comment && first ? " ah-has-comment" : ""}${active ? " ah-active" : ""}`,
    "data-mark": m.id,
    "data-marks": all.join(" "),
    "data-chip": first ? p.chip : undefined,
    title: `${p.label}${m.comment ? `: ${m.comment}` : ""}`,
  };
}
