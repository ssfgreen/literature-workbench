import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import { isCitedWorkId } from "@lit-workbench/core/citedWork";
import { MEMORY_LIMITS } from "@lit-workbench/core/memory";
import {
  ABSTRACT_PALETTE,
  MAX_COMMENT,
  MAX_QUOTE,
  PALETTE_BY_KEY,
  anchor,
  labelOf,
  newHighlightId,
  paletteOf,
  segments,
  toMarkdown,
  trimRange,
  zoteroText,
  type AbstractHighlight,
  type PaletteEntry,
} from "../utils/abstractHighlights";
import { useAbstractHighlights, type AbstractHighlightStore } from "../utils/abstractHighlightStore";
import type { PromptSource } from "../utils/memoryTypes";
import { composePrompt } from "../utils/memoryStore";
import { PaperPrompts } from "./memory/PaperPrompts";

// An abstract the owner can highlight in the colours of their Zotero scheme. Select text and pick a colour
// (or press 1 to 8); click a highlight (or Tab to it and press Enter) to change its colour, add a
// comment, or remove it. On a touch screen the browser puts its own menu (Copy, Look Up) by the
// selection, so the colours come up as a bar docked to the edge of the screen instead, clear of that
// menu, and stay for as long as the selection does. Each highlight carries a letter chip and, for the colours most easily
// confused, an underline, so colour is never the only cue. The bar's last button (or P) writes a memory
// prompt about the selected words instead, and leaves no highlight. Outside AbstractHighlightsContext it is
// plain text.

interface Props {
  paperId: string;
  /** Kept with the highlights and prompts, for a work the library has no record of. */
  paperTitle?: string;
  text: string;
  /** Class of the paragraph, so each view keeps its own type style. */
  className?: string;
  style?: React.CSSProperties;
  /** List the highlights, their comments and the paper's memory prompts under the abstract (paper page, Read view). */
  showList?: boolean;
}

/** The edge of the screen a touch screen's bar is docked to. */
export type Dock = "bottom" | "top";

type Pop =
  | { kind: "new"; start: number; end: number; rect: DOMRect; dock?: Dock }
  | { kind: "edit"; id: string; rect: DOMRect; focusComment?: boolean; keyboard?: boolean; opener?: HTMLElement | null; others?: string[] };

/** The offset of (node, offset) in the text of `root`. Chips are CSS content, so they do not count. */
function offsetIn(root: HTMLElement, node: Node, offset: number): number {
  const r = document.createRange();
  r.setStart(root, 0);
  r.setEnd(node, offset);
  return r.toString().length;
}

/** Touched rather than pointed at (a phone or tablet): the panels dock to the edge of the screen. */
const COARSE = "(pointer: coarse)";

export function useCoarsePointer(): boolean {
  const [on, setOn] = useState(() => typeof matchMedia === "function" && matchMedia(COARSE).matches);
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const m = matchMedia(COARSE);
    const sync = () => setOn(m.matches);
    sync();
    if (m.addEventListener) m.addEventListener("change", sync);
    else m.addListener(sync);
    return () => (m.removeEventListener ? m.removeEventListener("change", sync) : m.removeListener(sync));
  }, []);
  return on;
}

/** Roughly the height of the docked colour bar: a selection this near the bottom gets the bar at the top. */
export const BAR_ROOM = 220;
/** Roughly the height of the docked highlight editor (colours, comment, buttons). */
export const EDITOR_ROOM = 340;

/** Memory keeps the whole quotation, so words too long for it get no Prompt button. */
export const promptable = (quote: string): boolean => quote.trim().length > 0 && quote.length <= MEMORY_LIMITS.quote;

/** Close the bar or a highlight's editor first (which saves its comment and gives focus back), then ask for the composer. */
export function promptAfter(close: () => void, source: PromptSource): void {
  flushSync(close);
  composePrompt(source);
}

export const dockFor = (rect: DOMRect, room = BAR_ROOM): Dock => {
  const vv = window.visualViewport;
  const top = vv?.offsetTop ?? 0;
  const vh = vv?.height ?? window.innerHeight;
  return rect.bottom - top > vh - room && rect.top - top > room ? "top" : "bottom";
};

const isTyping = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  return Boolean(el && (el.tagName === "TEXTAREA" || el.tagName === "INPUT" || el.tagName === "SELECT" || el.isContentEditable));
};

/** True when a key pressed with focus on `t` may be taken as a highlight shortcut. */
const shortcutTarget = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  if (!el || el === document.body || el === document.documentElement) return true;
  if (el.closest?.(".ah-pop, .ah-mark, .ah-scope")) return true;
  // Chrome moves focus to the nearest focusable ancestor of where a drag starts (the reader's pane,
  // a scroller with a tabindex), so with text just selected the key lands there, not on the body.
  // Take it when that element holds the selection and is not itself a control.
  const sel = window.getSelection();
  const at = sel && !sel.isCollapsed ? sel.anchorNode : null;
  return Boolean(at && el.contains(at) && !el.matches("button, a, select, summary, [role=button], [role=menuitem], [role=option]"));
};

export function HighlightableAbstract({ paperId, paperTitle, text, className, style, showList }: Props) {
  const store = useAbstractHighlights();
  if (!store) return <p className={className} style={style}>{text}</p>;
  return <Highlightable store={store} paperId={paperId} paperTitle={paperTitle} text={text} className={className} style={style} showList={showList} />;
}

function Highlightable({ store, paperId, paperTitle, text, className, style, showList }: Props & { store: AbstractHighlightStore }) {
  const highlights = store.forPaper(paperId);
  const { anchored, detached } = useMemo(() => anchor(text, highlights), [text, highlights]);
  const segs = useMemo(() => segments(text, anchored), [text, anchored]);
  const byId = useMemo(() => new Map(highlights.map((h) => [h.id, h])), [highlights]);
  const rootRef = useRef<HTMLParagraphElement>(null);
  const [pop, setPop] = useState<Pop | null>(null);
  const [tooLong, setTooLong] = useState(false);
  const pointerDown = useRef(false);
  const touch = useCoarsePointer();
  /** A finger is on the docked bar: the selection it cleared must not take the bar away with it. */
  const pressing = useRef(false);
  const uid = useId();
  const editable = store.mode === "database" || store.mode === "browser";

  /** Read the selection: a toolbar when it touches this abstract and covers some text. */
  const readSelection = useCallback(() => {
    const root = rootRef.current;
    const sel = window.getSelection();
    // The docked bar never outlives the selection it was offered for (it has no click outside to close it).
    const none = () => {
      if (touch) setPop((p) => (p?.kind === "new" ? null : p));
    };
    if (!root || !sel || sel.rangeCount === 0 || sel.isCollapsed) return none();
    const range = sel.getRangeAt(0);
    const startIn = root.contains(range.startContainer);
    const endIn = root.contains(range.endContainer);
    if (!startIn && !endIn) return none();
    // A selection that runs past either end of the abstract (a triple click, a drag past the last
    // line) is clipped to it.
    const a = startIn ? offsetIn(root, range.startContainer, range.startOffset) : 0;
    const b = endIn ? offsetIn(root, range.endContainer, range.endOffset) : text.length;
    const t = trimRange(text, a, b);
    if (!t) return none();
    if (t.end - t.start > MAX_QUOTE) {
      setTooLong(true);
      setPop(null);
      return;
    }
    setTooLong(false);
    const rect = range.getBoundingClientRect();
    setPop((prev) => {
      if (prev?.kind === "new" && prev.start === t.start && prev.end === t.end) return prev;
      // The bar keeps its edge while the handles are dragged, so it does not jump about.
      const dock = touch ? (prev?.kind === "new" && prev.dock) || dockFor(rect) : undefined;
      return { kind: "new", start: t.start, end: t.end, rect, dock };
    });
  }, [text, touch]);

  /** True when the selection covers some of this abstract. */
  const selectionHere = useCallback(() => {
    const sel = window.getSelection();
    const root = rootRef.current;
    if (!sel || !root || sel.isCollapsed || !sel.rangeCount) return false;
    const r = sel.getRangeAt(0);
    return root.contains(r.startContainer) || root.contains(r.endContainer);
  }, []);

  // Touch and keyboard selection: read once the selection settles. Mouse: read on release, wherever
  // the button is let go. On a touch screen the bar follows the selection: it moves with the handles
  // and goes when the selection does (a tap elsewhere), unless a finger on the bar is what cleared it.
  useEffect(() => {
    if (!editable) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onChange = () => {
      clearTimeout(timer);
      if (pointerDown.current) return;
      timer = setTimeout(
        () => {
          if (selectionHere()) readSelection();
          else if (touch && !pressing.current) setPop((p) => (p?.kind === "new" ? null : p));
        },
        touch ? 150 : 350
      );
    };
    document.addEventListener("selectionchange", onChange);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("selectionchange", onChange);
    };
  }, [editable, readSelection, selectionHere, touch]);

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
        if (!selectionHere()) setPop((p) => (p?.kind === "new" ? null : p));
      }, 400);
    };
    document.addEventListener("pointerup", up, true);
    document.addEventListener("pointercancel", up, true);
  }, [selectionHere]);

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.pointerType !== "mouse" || !editable) return;
    pointerDown.current = true;
    const up = () => {
      pointerDown.current = false;
      setTimeout(readSelection, 0);
    };
    document.addEventListener("pointerup", up, { once: true, capture: true });
  };

  const close = useCallback(() => setPop(null), []);

  const create = (p: PaletteEntry, start: number, end: number) => {
    const id = newHighlightId();
    store.save({ id, paper_id: paperId, ...(paperTitle ? { paper_title: paperTitle } : {}), start, end, quote: text.slice(start, end), colour: p.cls });
    // Measured now: the abstract may have scrolled since the selection was read.
    const sel = window.getSelection();
    const live = sel && sel.rangeCount ? sel.getRangeAt(0).getBoundingClientRect() : null;
    const rect = live && (live.width || live.height) ? live : pop?.rect;
    sel?.removeAllRanges();
    setPop(p.askComment && rect ? { kind: "edit", id, rect, focusComment: true } : null);
  };

  /** A memory prompt about the selected words. No highlight is made. */
  const prompt = (start: number, end: number) => {
    window.getSelection()?.removeAllRanges();
    promptAfter(() => setPop(null), { kind: "abstract", paper_id: paperId, paper_title: paperTitle, quote: text.slice(start, end) });
  };

  const open = (h: AbstractHighlight, el: HTMLElement, others: AbstractHighlight[], keyboard: boolean) =>
    setPop({ kind: "edit", id: h.id, rect: el.getBoundingClientRect(), keyboard, opener: el, others: others.map((o) => o.id) });

  const onMarkClick = (e: React.MouseEvent, top: AbstractHighlight, covering: AbstractHighlight[]) => {
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    e.stopPropagation();
    if (editable) open(top, e.currentTarget as HTMLElement, covering.filter((c) => c.id !== top.id), false);
  };

  const onMarkKey = (e: React.KeyboardEvent, top: AbstractHighlight, covering: AbstractHighlight[]) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    e.stopPropagation();
    if (editable) open(top, e.currentTarget as HTMLElement, covering.filter((c) => c.id !== top.id), true);
  };

  const editing = pop?.kind === "edit" ? byId.get(pop.id) : undefined;
  // The highlight was removed (here, in another tab or on another device): close its editor.
  useEffect(() => {
    if (pop?.kind === "edit" && !byId.has(pop.id)) setPop(null);
  }, [pop, byId]);

  const coloursUsed = useMemo(() => [...new Set(highlights.map((h) => h.colour))], [highlights]);
  // A touch screen's editor docks clear of the highlight, chosen once when it opens: the keyboard coming
  // up for the comment must not move it to the other edge.
  const editRect = pop?.kind === "edit" ? pop.rect : null;
  const editDock = useMemo(() => (touch && editRect ? dockFor(editRect, EDITOR_ROOM) : undefined), [touch, editRect]);

  return (
    <div className="ah-wrap" onClick={(e) => (pop || window.getSelection()?.isCollapsed === false ? e.stopPropagation() : undefined)}>
      <p ref={rootRef} className={`ah-text ${className ?? ""}`} style={style} onPointerDown={onPointerDown}>
        {segs.map((s) =>
          s.top ? (
            <mark
              key={s.start}
              className={`ah-mark ah-${s.top.colour}${s.top.comment && s.first ? " ah-has-comment" : ""}${pop?.kind === "edit" && pop.id === s.top.id ? " ah-active" : ""}`}
              data-ah={s.covering.map((h) => h.id).join(" ")}
              data-chip={s.first ? paletteOf(s.top.colour).chip : undefined}
              title={`${labelOf(s.top)}${s.top.comment ? `: ${s.top.comment}` : ""}${s.covering.length > 1 ? ` (and ${s.covering.length - 1} more under it)` : ""}`}
              tabIndex={s.first && editable ? 0 : undefined}
              aria-describedby={s.first ? `${uid}-${s.top.colour}${s.top.comment ? ` ${uid}-comment` : ""}` : undefined}
              onClick={(e) => onMarkClick(e, s.top!, s.covering)}
              onKeyDown={(e) => onMarkKey(e, s.top!, s.covering)}
            >
              {s.text}
            </mark>
          ) : (
            <React.Fragment key={s.start}>{s.text}</React.Fragment>
          )
        )}
      </p>
      {/* What a screen reader announces on a focused highlight; the words themselves stay readable. */}
      {coloursUsed.length > 0 && (
        <span hidden>
          {coloursUsed.map((c) => (
            <span key={c} id={`${uid}-${c}`}>
              {labelOf({ colour: c })} highlight. Press Enter to change.
            </span>
          ))}
          <span id={`${uid}-comment`}>Has a comment.</span>
        </span>
      )}
      {tooLong && <p className="ah-faint">That selection is too long to highlight (at most {MAX_QUOTE.toLocaleString("en-GB")} characters).</p>}
      {store.mode === "error" && store.loadError && (
        <p className="ah-problem" role="status">
          Highlights unavailable: {store.loadError} ·{" "}
          <button type="button" className="proj-linkbtn" onClick={store.retryLoad}>
            Retry
          </button>
        </p>
      )}
      {(store.error || store.needPasscode) && highlights.length > 0 && <SaveProblem store={store} />}
      {showList && highlights.length > 0 && (
        <HighlightList
          text={text}
          anchored={anchored.map((a) => a.h)}
          detached={detached}
          onOpen={(h, el) => editable && setPop({ kind: "edit", id: h.id, rect: el.getBoundingClientRect(), keyboard: true, opener: el })}
        />
      )}
      {showList && <PaperPrompts paperId={paperId} />}
      {pop?.kind === "new" && editable && (
        <Popover rect={pop.rect} onClose={close} label="Highlight the selection" dock={touch ? (pop.dock ?? "bottom") : undefined} followsSelection onPress={onBarPress}>
          <Toolbar
            onPick={(p) => create(p, pop.start, pop.end)}
            onPrompt={promptable(text.slice(pop.start, pop.end)) ? () => prompt(pop.start, pop.end) : undefined}
            onClose={close}
          />
        </Popover>
      )}
      {pop?.kind === "edit" && editing && (
        <Popover rect={pop.rect} onClose={close} label={`${labelOf(editing)} highlight`} dock={editDock} focusFirst={pop.keyboard && !pop.focusComment} returnTo={pop.opener}>
          <Editor
            key={editing.id}
            h={editing}
            store={store}
            others={(pop.others ?? []).map((id) => byId.get(id)).filter((x): x is AbstractHighlight => Boolean(x))}
            onSwitch={(o) => setPop({ ...pop, id: o.id, others: [editing.id, ...(pop.others ?? []).filter((x) => x !== o.id)] })}
            focusComment={pop.focusComment}
            onClose={close}
          />
        </Popover>
      )}
    </div>
  );
}

/**
 * A floating panel by the selection or the highlight, kept on screen; closes on Escape or a click
 * outside. Docked (touch screens), it is a bar across the top or bottom edge of what is visible,
 * above the keyboard when that is up, and scrolling the page leaves it be.
 */
export function Popover({
  rect,
  onClose,
  label,
  focusFirst,
  returnTo,
  dock,
  followsSelection,
  onPress,
  children,
}: {
  rect: DOMRect;
  onClose: () => void;
  label: string;
  focusFirst?: boolean;
  returnTo?: HTMLElement | null;
  dock?: Dock;
  /** Docked for a selection: it closes when the selection goes, not on a touch outside (the handles). */
  followsSelection?: boolean;
  onPress?: () => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  /** Docked: how far the visible part of the page is from the edge of the layout (keyboard, zoom). */
  const [edge, setEdge] = useState(0);
  /** Docked: the most room the visible part of the page has for it (little, with the keyboard up). */
  const [room, setRoom] = useState<number | undefined>(undefined);
  const place = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    if (dock) {
      const vv = window.visualViewport;
      const off = !vv ? 0 : dock === "top" ? vv.offsetTop : window.innerHeight - vv.offsetTop - vv.height;
      setEdge(Math.max(0, Math.round(off)));
      setRoom(vv ? Math.max(120, Math.round(vv.height - 12)) : undefined);
      return;
    }
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let top = rect.bottom + 8;
    if (top + h > vh - 8 && rect.top - h - 8 > 8) top = rect.top - h - 8;
    top = Math.max(8, Math.min(top, vh - h - 8));
    const left = Math.max(8, Math.min(vw - w - 8, rect.left + rect.width / 2 - w / 2));
    setPos((p) => (p && p.top === top && p.left === left ? p : { top, left }));
  }, [rect, dock]);
  useLayoutEffect(place, [place]);
  // The panel grows (a save problem, a longer comment): keep it on screen.
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => place());
    ro.observe(el);
    return () => ro.disconnect();
  }, [place]);
  useEffect(() => {
    const panel = ref.current;
    if (focusFirst) panel?.querySelector<HTMLElement>("button, textarea")?.focus();
    return () => {
      if (returnTo && document.contains(returnTo) && (!document.activeElement || document.activeElement === document.body || panel?.contains(document.activeElement))) {
        returnTo.focus();
      }
    };
  }, [focusFirst, returnTo]);
  useEffect(() => {
    const typingInside = () => Boolean(ref.current?.contains(document.activeElement) && isTyping(document.activeElement));
    const down = (e: PointerEvent) => {
      if (dock && followsSelection) return;
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    // The page moved under a fixed panel: close it, unless the owner is typing in it.
    const scrolled = (e: Event) => {
      if (dock || typingInside()) return;
      if (ref.current && e.target instanceof Node && ref.current.contains(e.target)) return;
      onClose();
    };
    // The window changed size (on a phone, often the keyboard opening): move the panel, don't close it.
    const resized = () => place();
    document.addEventListener("pointerdown", down, true);
    window.addEventListener("scroll", scrolled, true);
    window.addEventListener("resize", resized);
    // The keyboard coming up or going away moves the visible part of the page, not the window.
    const vv = dock ? window.visualViewport : null;
    vv?.addEventListener("resize", resized);
    vv?.addEventListener("scroll", resized);
    return () => {
      vv?.removeEventListener("resize", resized);
      vv?.removeEventListener("scroll", resized);
      document.removeEventListener("pointerdown", down, true);
      window.removeEventListener("scroll", scrolled, true);
      window.removeEventListener("resize", resized);
    };
  }, [onClose, place, dock, followsSelection]);
  if (dock)
    return createPortal(
      <div ref={ref} className={`ah-pop ah-sheet ah-sheet-${dock}`} role="dialog" aria-label={label} style={{ [dock]: edge, maxHeight: room }} onPointerDown={onPress}>
        {children}
      </div>,
      document.body
    );
  return createPortal(
    <div ref={ref} className="ah-pop" role="dialog" aria-label={label} style={pos ? { top: pos.top, left: pos.left } : { top: -9999, left: -9999 }}>
      {children}
    </div>,
    document.body
  );
}

export function Swatch({ p }: { p: PaletteEntry }) {
  return (
    <span className={`ah-swatch ah-${p.cls}`} aria-hidden="true">
      {p.chip}
    </span>
  );
}

/** A highlight's colour, name and what the colour means: the head of every highlight pop-up. */
export function HighlightHead({ p, children }: { p: PaletteEntry; children?: React.ReactNode }) {
  return (
    <div className="ah-editor-head">
      <Swatch p={p} />
      <strong>{p.label}</strong>
      <span className="ah-faint">{p.meaning}</span>
      {children}
    </div>
  );
}

/** The colours for a new highlight, then Prompt when given. 1 to 8 pick a colour, P writes a prompt, Escape closes. */
export function Toolbar({ onPick, onPrompt, onClose }: { onPick: (p: PaletteEntry) => void; onPrompt?: () => void; onClose: () => void }) {
  const pick = useRef(onPick);
  pick.current = onPick;
  const prompt = useRef(onPrompt);
  prompt.current = onPrompt;
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target) || !shortcutTarget(e.target)) return;
      const p = PALETTE_BY_KEY.get(e.key);
      if (p) {
        e.preventDefault();
        e.stopPropagation();
        pick.current(p);
      } else if (e.key.toLowerCase() === "p" && prompt.current) {
        e.preventDefault();
        e.stopPropagation();
        prompt.current();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [onClose]);
  return (
    <div className="ah-toolbar">
      {ABSTRACT_PALETTE.map((p) => (
        <button key={p.cls} type="button" className="ah-colour" title={`${p.meaning} (${p.key})`} onClick={() => onPick(p)}>
          <Swatch p={p} />
          <span>{p.label}</span>
          <kbd>{p.key}</kbd>
        </button>
      ))}
      {onPrompt && (
        <button type="button" className="ah-colour ah-prompt" title="Write a prompt about these words (P)" onClick={onPrompt}>
          <span>Prompt</span>
          <kbd>P</kbd>
        </button>
      )}
    </div>
  );
}

/** One highlight on an abstract: the shared editor, saving to the abstract highlights store. */
function Editor({
  h,
  store,
  others,
  onSwitch,
  focusComment,
  onClose,
}: {
  h: AbstractHighlight;
  store: AbstractHighlightStore;
  /** Older highlights under this one, which can only be reached from here. */
  others: AbstractHighlight[];
  onSwitch: (o: AbstractHighlight) => void;
  focusComment?: boolean;
  onClose: () => void;
}) {
  const latest = useRef(store);
  latest.current = store;
  const actions = useMemo<HighlightActions>(
    () => ({
      current: () => latest.current.byId.get(h.id),
      update: (patch) => {
        const now = latest.current.byId.get(h.id);
        if (!now) return;
        latest.current.save({ ...now, colour: (patch.colour ?? now.colour) as AbstractHighlight["colour"], comment: "comment" in patch ? patch.comment : now.comment });
      },
      remove: () => latest.current.remove(h.id),
    }),
    [h.id]
  );
  return (
    <HighlightEditor
      colour={h.colour}
      comment={h.comment}
      actions={actions}
      focusComment={focusComment}
      onClose={onClose}
      onPrompt={
        promptable(h.quote)
          ? (note) => promptAfter(onClose, { kind: "abstract", paper_id: h.paper_id, paper_title: h.paper_title, ref: h.id, quote: h.quote, note: note || undefined })
          : undefined
      }
      under={
        others.length > 0 && (
          <p className="ah-under">
            Also under it:{" "}
            {others.map((o) => (
              <button key={o.id} type="button" className="ah-under-btn" onClick={() => onSwitch(o)} title={o.quote}>
                <Swatch p={paletteOf(o.colour)} /> {labelOf(o)}
              </button>
            ))}
          </p>
        )
      }
      foot={
        <>
          {store.mode === "browser" ? <p className="ah-faint">Kept in this browser only.</p> : h.zotero && <p className="ah-faint ah-zotero">{isCitedWorkId(h.paper_id) ? "Kept here. It goes to Zotero once the paper is in your library with its PDF in Zotero" : zoteroText(h.zotero)}</p>}
          {(store.error || store.needPasscode) && <SaveProblem store={store} />}
        </>
      }
    />
  );
}

/** How the shared editor reads and changes the highlight it is open on, wherever that is kept. */
export interface HighlightActions {
  /** The highlight as it is now; undefined once it is gone (removed here, in another tab or on another device). */
  current: () => { colour: string; comment?: string } | undefined;
  /** A comment of undefined clears it. */
  update: (patch: { colour?: string; comment?: string }) => void;
  remove: () => void;
}

/**
 * One highlight: its colour, its comment, and Remove. Used for the abstract's highlights and for the
 * owner's marks on a paper's full text, so both read and work the same.
 */
export function HighlightEditor({
  colour,
  comment: saved,
  actions,
  focusComment,
  onClose,
  onPrompt,
  under,
  foot,
}: {
  colour: string;
  comment?: string;
  actions: HighlightActions;
  focusComment?: boolean;
  onClose: () => void;
  /** Write a memory prompt about this highlight; given the comment as it stands in the box. */
  onPrompt?: (comment: string) => void;
  /** Shown under the comment (the abstract: older highlights under this one). */
  under?: React.ReactNode;
  /** Shown at the very end (where the highlight is kept, a save problem). */
  foot?: React.ReactNode;
}) {
  const [comment, setComment] = useState(saved ?? "");
  const area = useRef<HTMLTextAreaElement>(null);
  // Refs, so the unmount commit below sees the latest of everything and runs only once.
  const latest = useRef({ comment, actions });
  latest.current = { comment, actions };
  /** The saved comment that the box started from: what the owner has not touched is never saved back. */
  const started = useRef((saved ?? "").trim());
  useEffect(() => {
    const next = (saved ?? "").trim();
    // Changed elsewhere (an edit made in Zotero, another device) while nothing was typed here: show it.
    if (latest.current.comment.trim() === started.current && next !== started.current) setComment(saved ?? "");
    started.current = next;
  }, [saved]);
  /** Set by Remove, so closing does not save the comment back onto a removed highlight. */
  const removed = useRef(false);
  const p = paletteOf(colour);

  useEffect(() => {
    if (focusComment) area.current?.focus();
  }, [focusComment]);

  /** Save the comment if it changed, onto the highlight as it is now; never onto one that is gone. */
  const commitComment = useCallback(() => {
    const { comment: c, actions: a } = latest.current;
    if (removed.current) return;
    const now = a.current();
    if (!now) return;
    if (c.trim() !== started.current && (now.comment ?? "") !== c.trim()) a.update({ comment: c.trim() || undefined });
  }, []);
  useEffect(() => commitComment, [commitComment]);

  const removeIt = useCallback(() => {
    removed.current = true;
    latest.current.actions.remove();
    onClose();
  }, [onClose]);

  const recolour = useCallback((to: PaletteEntry) => {
    const { comment: c, actions: a } = latest.current;
    if (!a.current()) return;
    a.update({ colour: to.cls, ...(c.trim() !== started.current ? { comment: c.trim() || undefined } : {}) });
  }, []);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (!shortcutTarget(e.target)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (isTyping(e.target)) return;
      const onControl = Boolean((e.target as HTMLElement | null)?.closest?.("button, a"));
      const to = PALETTE_BY_KEY.get(e.key);
      if (to) {
        e.preventDefault();
        e.stopPropagation();
        recolour(to);
      } else if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        e.stopPropagation();
        removeIt();
      } else if (e.key === "c" || (e.key === "Enter" && !onControl)) {
        e.preventDefault();
        e.stopPropagation();
        area.current?.focus();
      }
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [recolour, removeIt, onClose]);

  return (
    <div className="ah-editor">
      <HighlightHead p={p} />
      <div className="ah-toolbar ah-recolour" role="group" aria-label="Change colour">
        {ABSTRACT_PALETTE.map((q) => (
          <button
            key={q.cls}
            type="button"
            className={`ah-dot ah-${q.cls}`}
            aria-pressed={q.cls === colour}
            aria-label={`${q.label} (${q.key})`}
            title={`${q.label}: ${q.meaning} (${q.key})`}
            onClick={() => recolour(q)}
          >
            {q.chip}
          </button>
        ))}
      </div>
      <textarea
        ref={area}
        className="ah-comment"
        aria-label="Comment on this highlight"
        placeholder={p.askComment ? "Which author or source does this connect to?" : "Comment (optional)"}
        value={comment}
        maxLength={MAX_COMMENT}
        rows={3}
        onChange={(e) => setComment(e.target.value)}
        onBlur={commitComment}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            onClose();
          }
        }}
      />
      {under}
      <div className="ah-editor-foot">
        <button type="button" className="ah-remove" onClick={removeIt}>
          Remove
        </button>
        <span className="ah-faint ah-keys">1–8 colour · Del remove · ⌘↵ done</span>
        {onPrompt && (
          <button type="button" className="tab-btn" onClick={() => onPrompt(comment.trim())}>
            Write a prompt
          </button>
        )}
        <button type="button" className="tab-btn" onClick={onClose}>
          Done
        </button>
      </div>
      {foot}
    </div>
  );
}

function SaveProblem({ store }: { store: AbstractHighlightStore }) {
  const [code, setCode] = useState("");
  if (store.needPasscode) {
    return (
      <form
        className="ah-problem"
        onSubmit={(e) => {
          e.preventDefault();
          if (code) store.submitPasscode(code);
        }}
      >
        <span>Highlights not saved: passcode needed.</span>
        <input type="password" aria-label="Sync passcode" value={code} onChange={(e) => setCode(e.target.value)} placeholder="Passcode" />
        <button type="submit" className="tab-btn">
          Save
        </button>
      </form>
    );
  }
  return (
    <p className="ah-problem" role="status">
      {store.error}
      {store.pendingCount > 0 && ` (${store.pendingCount} waiting, kept in this browser)`} ·{" "}
      <button type="button" className="proj-linkbtn" onClick={store.retry}>
        {store.pendingCount > 0 ? "Retry" : "Dismiss"}
      </button>
    </p>
  );
}

/** The highlights in abstract order with their comments, and a Markdown copy for notes. */
function HighlightList({
  text,
  anchored,
  detached,
  onOpen,
}: {
  text: string;
  anchored: AbstractHighlight[];
  detached: AbstractHighlight[];
  onOpen: (h: AbstractHighlight, el: HTMLElement) => void;
}) {
  const [copied, setCopied] = useState<"yes" | "no" | null>(null);
  const all = [...anchored, ...detached];
  const detachedIds = new Set(detached.map((d) => d.id));
  const withComments = all.filter((h) => h.comment).length;
  const copy = () => {
    const md = toMarkdown(text, all);
    if (!navigator.clipboard) return setCopied("no");
    void navigator.clipboard.writeText(md).then(
      () => setCopied("yes"),
      () => setCopied("no")
    );
  };
  return (
    <details className="ah-list">
      <summary>
        My highlights ({all.length}){withComments ? `, ${withComments} with comments` : ""}
      </summary>
      <ul>
        {all.map((h) => (
          <li key={h.id}>
            <button type="button" className="ah-list-item" onClick={(e) => onOpen(h, e.currentTarget as HTMLElement)}>
              <Swatch p={paletteOf(h.colour)} />
              <span>
                <b>{labelOf(h)}</b> “{h.quote}”
                {detachedIds.has(h.id) && <span className="ah-faint"> (no longer in the abstract)</span>}
                {h.comment && <span className="ah-list-comment">{h.comment}</span>}
                {h.zotero && h.zotero.state !== "synced" && h.zotero.state !== "pending" && <span className="ah-faint ah-list-zotero">{zoteroText(h.zotero)}</span>}
              </span>
            </button>
          </li>
        ))}
      </ul>
      <button type="button" className="proj-linkbtn" onClick={copy}>
        Copy as Markdown
      </button>
      {copied && <span className="ah-faint"> {copied === "yes" ? "Copied." : "Could not copy."}</span>}
    </details>
  );
}
