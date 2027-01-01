import React, { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FindItButtons } from "../FindItLinks";
import { HighlightableAbstract } from "../HighlightableAbstract";
import { FocusReadingText } from "../FocusReading";
import { useFocusIndex } from "../../utils/focusReadingStore";
import { VenueTierBadge } from "../VenueTier";
import type { PaperNode } from "../../types";
import type { RichNotesHandle } from "./RichNotes";
import type { NotedHighlight } from "../../utils/highlightNotes";
import { cancelReveal, drawnMark, revealMark } from "../../utils/revealMark";
import { SpeedReader } from "./SpeedReader";
import { WorkBadges } from "../WorkBadges";
import { ReadingGuide } from "../ReadingGuide";

// The screen of focus mode, shared by a project's reading list and the plain Reading list: one
// abstract, the notes on it, Open in Zotero and Next. What the works are, their order and where the
// notes are kept belong to the caller.

const isTyping = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
};

/** A phone or a narrow tablet window: touched rather than pointed at, so writing brings up a keyboard. */
const TOUCH_NARROW = "(max-width: 700px) and (pointer: coarse)";
/** A phone either way up: turned, it stays one, so nothing moves from above the text to the row of the ✕. */
const TOUCH_PHONE = "(max-width: 700px) and (pointer: coarse), (max-height: 500px) and (pointer: coarse)";
/** Any touch screen, at any width: an iPad in landscape brings up a keyboard too, unless one is attached. */
const TOUCH = "(pointer: coarse)";

function useMedia(query: string): boolean {
  const [on, setOn] = useState(() => typeof matchMedia === "function" && matchMedia(query).matches);
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const m = matchMedia(query);
    const sync = () => setOn(m.matches);
    sync();
    if (m.addEventListener) m.addEventListener("change", sync);
    else m.addListener(sync);
    return () => (m.removeEventListener ? m.removeEventListener("change", sync) : m.removeListener(sync));
  }, [query]);
  return on;
}

/** Takes the focus out of the notes (the editor, or the formula box), which puts the keyboard away. */
function blurNotes(scope: HTMLElement | null): void {
  const el = document.activeElement as HTMLElement | null;
  if (el && scope?.contains(el)) el.blur();
}

// The paper's own text, from its PDF in Zotero (pdf.js), with the agent's passages: loaded only when
// it is asked for.
const FocusPdfReader = lazy(() => import("../FocusPdfReader"));

/** Leave for the paper's reading page (Read, Learn), where it opens as its PDF, as text or as its figures. */
function openReaderPage(id: string): void {
  const url = new URL(window.location.href);
  url.searchParams.set("tab", "learn");
  url.searchParams.set("lesson", `paper:${id}`);
  url.searchParams.delete("paper");
  window.history.pushState(null, "", url);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

/**
 * A touch-first screen: a phone or a tablet. An iPad reports itself as a Mac, so it is told apart by
 * its touch points. Safari's full screen there ends on a swipe and when the keyboard comes up, so on
 * these screens leaving full screen does not leave focus mode, and a Full screen button brings it back.
 */
export function isTouchFirst(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches) return true;
  const nav = typeof navigator !== "undefined" ? navigator : null;
  if (!nav) return false;
  if (/iPad|iPhone|iPod|Android/.test(nav.userAgent)) return true;
  return /Macintosh/.test(nav.userAgent) && (nav.maxTouchPoints ?? 0) > 1;
}

/** Asks the browser for full screen; it needs the click, tap or key press that opened focus mode. */
export function requestFullScreen(): void {
  const root = typeof document !== "undefined" ? document.documentElement : null;
  if (root && document.fullscreenEnabled && !document.fullscreenElement) void root.requestFullscreen?.().catch(() => {});
}

export function leaveFullScreen(): void {
  if (typeof document !== "undefined" && document.fullscreenElement) void document.exitFullscreen?.().catch(() => {});
}

import { TextHops, TextTabs, useTextViews, type TextView } from "./TextViews";
export { canReadPdf, type PdfSource } from "../../utils/pdfSource";
import { canReadPdf, type PdfSource } from "../../utils/pdfSource";
import { useZoteroLink, zoteroHint, zoteroLabel } from "../../utils/zoteroLink";

type Work = Pick<PaperNode, "title" | "authors" | "year" | "doi" | "zotero_item_key" | "zotero_status"> &
  Partial<Pick<PaperNode, "id" | "work_type" | "awards" | "reading_guide">>;

export interface FocusWork {
  /** Changes when the work does: scroll and cursor are reset then. */
  id: string;
  title: string;
  authors: string;
  year?: number | string | null;
  /** The journal or conference; left out of the line when unknown. */
  venue?: string | null;
  /** The catalogue paper, for its abstract and highlights. */
  paperId?: string;
  abstract?: string | null;
  /** Shown when there is no abstract. */
  noAbstract: string;
  /** For Open in Zotero, or the find-it buttons when it is not in Zotero. */
  work: Work;
}

/** What the notes slot gets: the ref for its editor, Esc, and a way to move on keeping the cursor. */
export interface FocusNotesSlot {
  editorRef: React.RefObject<RichNotesHandle>;
  onEscape: () => void;
  /** Ctrl or Cmd with Enter: the caller marks the work done, then calls this. */
  next: () => void;
  /** Shows the passage of a highlight listed in the notes, in the abstract or the full text beside them. */
  openMark: (h: NotedHighlight) => void;
  /** On a phone the notes have a few lines at the foot of the screen. */
  phone: boolean;
}

interface Props {
  work: FocusWork | null;
  nextId?: string;
  prevId?: string;
  /** Before moving: send waiting notes. */
  onMove: (target: string) => void;
  onExit: () => void;
  position: string;
  positionTitle?: string;
  notices?: React.ReactNode;
  /** Keys pause while something else (a passcode prompt) needs them. */
  keysPaused?: boolean;
  notes: (slot: FocusNotesSlot) => React.ReactNode;
}

export const FocusFrame: React.FC<Props> = ({ work, nextId, prevId, onMove, onExit, position, positionTitle, notices, keysPaused, notes }) => {
  const editor = useRef<RichNotesHandle>(null);
  const page = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const zotero = useRef<HTMLAnchorElement>(null);
  // Writing on a phone: the keyboard is up, so the screen is fitted to what it leaves visible.
  const narrow = useMedia(TOUCH_NARROW);
  const phone = useMedia(TOUCH_PHONE);
  // Writing on a wider touch screen (an iPad): fitted the same way, but only while an on-screen
  // keyboard is actually up. With a hardware keyboard nothing changes.
  const touch = useMedia(TOUCH);
  const [writing, setWriting] = useState(false);
  const [keyboardUp, setKeyboardUp] = useState(false);
  const blurTimer = useRef<number | undefined>(undefined);
  const typing = narrow && writing;
  const fitted = typing || (touch && writing && keyboardUp);
  // Whether the cursor was in the notes when moving on, so it goes back there on the next work.
  const keepEditor = useRef(false);
  const exit = useRef(onExit);
  exit.current = onExit;
  // On a tablet, Safari's full screen can end without leaving focus mode: a button asks for it again,
  // though not while writing, as typing ends it again (a hardware keyboard included).
  const [touchFirst] = useState(isTouchFirst);
  const [isFull, setIsFull] = useState(() => typeof document !== "undefined" && !!document.fullscreenElement);
  const canFullScreen = touchFirst && typeof document !== "undefined" && !!document.fullscreenEnabled;
  const id = work?.id;
  // Full text in place of the abstract, one entry point (f): read from the PDF in Zotero when there is
  // one, else the stored Markdown text (focus reading). The choice is kept while moving through the list.
  const focusIndex = useFocusIndex();
  const [full, setFull] = useState(false);
  const [figures, setFigures] = useState(false);
  const hasText = !!work?.paperId && focusIndex.papers.has(work.paperId);
  const source = work?.work as PdfSource | undefined;
  const canRead = canReadPdf(source);
  const canFull = canRead || hasText || full;
  const showFull = full && (canRead || hasText);
  const view: TextView = !showFull ? "abstract" : figures && canRead ? "figures" : "text";
  const setView = useCallback((v: TextView) => {
    setFull(v !== "abstract");
    if (v !== "abstract") setFigures(v === "figures");
  }, []);
  const views = useTextViews(id, view, setView);
  const showView = views.show;
  /** To the abstract, or back to the text or the figures, whichever was open. */
  const toggleFull = useCallback(() => (showFull ? showView("abstract") : setFull((f) => !f)), [showFull, showView]);
  const canSpeed = !!work?.abstract?.trim();
  // Speed reading: the abstract one word at a time, in place of the abstract. Kept per work, so moving
  // to another work leaves it at once.
  const [speedFor, setSpeedFor] = useState<string | null>(null);
  const speed = canSpeed && speedFor === id;
  const setSpeed = useCallback((on: boolean) => setSpeedFor(on ? (id ?? null) : null), [id]);
  useEffect(() => cancelReveal, [id]);
  const openMark = useCallback(
    (h: NotedHighlight) => {
      if (h.source === "abstract") setSpeed(false);
      if (!drawnMark(h.id).length) showView(h.source);
      revealMark(h.id);
    },
    [setSpeed, showView]
  );
  // Coming back from speed reading, the keyboard focus goes back to the Speed read button.
  const speedBtn = useRef<HTMLButtonElement>(null);
  const wasSpeed = useRef(false);
  useEffect(() => {
    if (wasSpeed.current && !speed) speedBtn.current?.focus({ preventScroll: true });
    wasSpeed.current = speed;
  }, [speed]);

  // The app under the overlay takes no focus or clicks (Tab stays in focus mode); and leaving the
  // browser's full screen (Esc, which the page never sees) leaves focus mode too. Not on a touch
  // screen, where full screen ends on a swipe: there only the ✕ leaves.
  useEffect(() => {
    const app = document.getElementById("root");
    app?.setAttribute("inert", "");
    let wasFull = !!document.fullscreenElement;
    const onFull = () => {
      if (wasFull && !document.fullscreenElement && !touchFirst) {
        // The browser keeps Escape for itself in full screen. With a figure or a cited paper open, it was meant for that.
        const over = [...document.querySelectorAll<HTMLElement>(".figv-close, .cite-close, .cite-read-back")].pop();
        if (over) over.click();
        else exit.current();
      }
      wasFull = !!document.fullscreenElement;
      setIsFull(wasFull);
    };
    document.addEventListener("fullscreenchange", onFull);
    return () => {
      app?.removeAttribute("inert");
      document.removeEventListener("fullscreenchange", onFull);
      leaveFullScreen();
    };
  }, []);

  const go = useCallback(
    (target: string | undefined, keep?: boolean) => {
      if (!target) return;
      keepEditor.current = keep ?? !!editor.current?.hasFocus();
      onMove(target);
    },
    [onMove]
  );

  // While the keyboard is up, fit the screen to the part the keyboard leaves visible (the visual
  // viewport), so the notes and the bar sit just above it instead of under it.
  useLayoutEffect(() => {
    const el = root.current;
    const vv = window.visualViewport;
    if (!(touch && writing) || !el || !vv) return;
    let sawKeyboard = false;
    const fit = () => {
      el.style.setProperty("--vvh", `${Math.round(vv.height)}px`);
      el.style.setProperty("--vvtop", `${Math.round(vv.offsetTop)}px`);
      const up = vv.height < window.innerHeight * 0.85;
      setKeyboardUp(up);
      // Android's back gesture, or the iPad's hide-keyboard key, puts the keyboard away without leaving
      // the notes: leave them too.
      if (up) sawKeyboard = true;
      else if (sawKeyboard) {
        blurNotes(el);
        setWriting(false);
      }
    };
    fit();
    vv.addEventListener("resize", fit);
    vv.addEventListener("scroll", fit);
    return () => {
      vv.removeEventListener("resize", fit);
      vv.removeEventListener("scroll", fit);
      el.style.removeProperty("--vvh");
      el.style.removeProperty("--vvtop");
      setKeyboardUp(false);
    };
  }, [touch, writing]);
  useEffect(() => () => window.clearTimeout(blurTimer.current), []);

  // After moving: back to the top, the cursor where it was.
  useEffect(() => {
    if (page.current) page.current.scrollTop = 0;
    if (root.current) root.current.scrollTop = 0;
    if (keepEditor.current) editor.current?.focus();
    keepEditor.current = false;
    // The notes were swapped for the next work's: if the focus did not come back to them (it was in a
    // removed formula box, say), writing is over, whether or not a blur event said so.
    const t = window.setTimeout(() => {
      const box = root.current?.querySelector(".proj-focus-notes");
      if (!box?.contains(document.activeElement)) setWriting(false);
    }, 150);
    return () => window.clearTimeout(t);
  }, [id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A highlight's pop-up has Esc and the arrows of its own; a passcode prompt takes the keys. A focus
      // reading pop-up has only Esc (the reader closes it), so the other keys still work under it.
      if (keysPaused || document.querySelector(".ah-pop")) return;
      if (e.key === "Escape" && document.querySelector(".fr-pop, .learn-passage-pop")) return;
      if (e.altKey && !e.ctrlKey && !e.metaKey && (e.code === "KeyJ" || e.code === "KeyK")) {
        e.preventDefault();
        go(e.code === "KeyJ" ? nextId : prevId);
        return;
      }
      if (isTyping(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key;
      if (k === "Escape") exit.current();
      else if (k === "j" || k === "ArrowRight") go(nextId);
      else if (k === "k" || k === "ArrowLeft") go(prevId);
      else if (k === "n") {
        e.preventDefault();
        editor.current?.focus();
      } else if (k === "o") zotero.current?.click();
      else if (k === "f" && canFull) {
        e.preventDefault();
        toggleFull();
      } else if (k === "s" && canSpeed && !showFull) setSpeed(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [go, nextId, prevId, keysPaused, canFull, showFull, canSpeed, setSpeed, toggleFull]);

  // The record's Zotero item, and where it has none, what Zotero itself says (see utils/zoteroLink.ts).
  // Above the return below: a hook must be called whether or not there is a work.
  const { link: zoteroLink, retry: askZoteroAgain } = useZoteroLink(work?.work);

  if (!work)
    return createPortal(
      <div className="proj-focus" role="dialog" aria-modal="true" aria-label="Focus mode">
        <div className="proj-focus-empty">
          <p>No works to read here.</p>
          <button className="proj-focus-quiet" onClick={onExit}>
            Leave focus mode
          </button>
        </div>
      </div>,
      document.body
    );

  const z = work.work;
  const abstract = work.abstract && work.paperId ? <HighlightableAbstract paperId={work.paperId} text={work.abstract} className="proj-focus-abstract" /> : undefined;
  const hops = <TextHops shown={view} onShow={views.show} withFigures={canRead} off={!views.headGone} />;
  const markdown = hasText && work.paperId ? <FocusReadingText paperId={work.paperId} workId={work.id} keysPaused={keysPaused || !showFull} abstract={abstract} hops={hops} /> : undefined;

  // On a phone this is in the row of the ✕, which is otherwise empty: the screen is for the paper.
  const texts = canFull && views.open && (
    <TextTabs shown={view} onShow={views.show} withFigures={canRead} headRef={views.headRef} className={phone ? "proj-focus-texts" : ""} />
  );

  return createPortal(
    <div className={`proj-focus ${typing ? "is-typing" : ""} ${fitted && !typing ? "is-kb" : ""}`} ref={root} role="dialog" aria-modal="true" aria-label={`Focus mode: ${work.title}`}>
      {notices && <div className="proj-focus-notices">{notices}</div>}
      <button className="proj-focus-quiet proj-focus-exit" onClick={onExit} title="Leave focus mode (Esc)" aria-label="Leave focus mode">
        ✕
      </button>
      <div className="proj-focus-body">
        <article className={`proj-focus-paper ${showFull ? "is-full" : ""}`} ref={page} aria-label={showFull ? "The full text" : "The abstract"}>
          <h1 className="proj-focus-title">
            <WorkBadges work={{ work_type: work.work.work_type ?? "paper", awards: work.work.awards, reading_guide: work.work.reading_guide }} size={20} />
            {work.title}
          </h1>
          <p className="proj-focus-cite">
            {work.authors}
            {work.year ? ` · ${work.year}` : ""}
            {work.venue?.trim() ? (
              <>
                {" · "}
                <span className="proj-focus-venue">
                  <VenueTierBadge venue={work.venue} />
                  {work.venue.trim()}
                </span>
              </>
            ) : null}
          </p>
          {work.work.reading_guide && (
            <ReadingGuide work={{ id: work.id, title: work.title, authors: work.work.authors, reading_guide: work.work.reading_guide }} />
          )}
          {canSpeed && !speed && !showFull && (
            <button ref={speedBtn} className="proj-focus-speed" onClick={() => setSpeed(true)} title="Read the abstract one word at a time (s)">
              Speed read
            </button>
          )}
          {!phone && texts}
          {(canRead || hasText) && views.open && (
            <div ref={views.keptRef} className="proj-textkept" hidden={!showFull}>
              {canRead ? (
                <Suspense fallback={<p className="proj-focus-none">Loading the paper...</p>}>
                  <FocusPdfReader
                    key={work.id}
                    workId={work.id}
                    paper={{ title: work.title, doi: source?.doi, zoteroPdfKey: source?.zotero_pdf_key, zoteroPdfSynced: source?.zotero_pdf_synced }}
                    paperId={hasText ? work.paperId : null}
                    promptPaper={work.paperId}
                    abstract={abstract}
                    abstractText={work.abstract}
                    keysPaused={keysPaused || !showFull}
                    shown={showFull}
                    figures={figures}
                    hops={hops}
                    fallback={markdown}
                  />
                </Suspense>
              ) : (
                markdown
              )}
            </div>
          )}
          {showFull ? null : speed && work.abstract ? (
            <SpeedReader key={work.id} text={work.abstract} onExit={() => setSpeed(false)} keysPaused={keysPaused} />
          ) : (
            <>
              {full && <p className="proj-focus-none">No full text loaded for this work.</p>}
              {abstract ?? (
                <p className="proj-focus-none">{work.noAbstract}</p>
              )}
            </>
          )}
        </article>
        <div
          className="proj-focus-notes"
          onFocus={(ev) => {
            // The highlights under the notes are to read and follow: no keyboard comes up for them.
            if ((ev.target as HTMLElement).closest(".hn")) return;
            window.clearTimeout(blurTimer.current);
            setWriting(true);
          }}
          onBlur={(ev) => {
            // Moving between the editor, its menu and the formula box is still writing.
            if (ev.currentTarget.contains(ev.relatedTarget as Node | null)) return;
            window.clearTimeout(blurTimer.current);
            blurTimer.current = window.setTimeout(() => setWriting(false), 120);
          }}
        >
          {notes({
            editorRef: editor,
            // Leave the focus on the page itself, so the highlight keys (1 to 8, Esc) work on a selection.
            onEscape: () => editor.current?.blur(),
            next: () => go(nextId, true),
            openMark,
            phone,
          })}
        </div>
      </div>
      {phone && !fitted && texts}
      {/* With the keyboard up, pressing the bar keeps the cursor (and so the keyboard) in the notes. */}
      <footer className="proj-focus-bar" onMouseDown={fitted ? (ev) => ev.preventDefault() : undefined}>
        <div className="proj-focus-open">
          {zoteroLink.state === "linked" ? (
            <a
              ref={zotero}
              className="proj-focus-quiet"
              href={zoteroLink.url}
              title={z.zotero_status === "in_zotero_no_pdf" ? "Open in Zotero, no PDF attached (o)" : "Open in Zotero (o)"}
            >
              Open in Zotero
            </a>
          ) : null}
          {canRead ? (
            <>
              <button
                type="button"
                className="proj-focus-quiet"
                onClick={() => {
                  exit.current();
                  openReaderPage(work.id);
                }}
                title="Open the paper on its own page: PDF, text or figures"
              >
                Open
              </button>
            </>
          ) : null}
          {zoteroLink.state === "linked" ? null : zoteroLink.state === "absent" || (zoteroLink.state === "unknown" && !zoteroLink.connected) ? (
            <>
              <span className="proj-focus-faint" title={zoteroHint(zoteroLink)}>
                {zoteroLabel(zoteroLink)}
              </span>
              <FindItButtons work={z} />
            </>
          ) : (
            <>
              {/* One button while Zotero is asked and when it could not be: pressing it to ask again keeps the focus. */}
              <button
                type="button"
                className="proj-focus-quiet"
                title={zoteroHint(zoteroLink)}
                aria-disabled={zoteroLink.state === "checking"}
                aria-live="polite"
                onClick={zoteroLink.state === "checking" ? undefined : askZoteroAgain}
              >
                {zoteroLabel(zoteroLink)}
              </button>
              <FindItButtons work={z} />
            </>
          )}
        </div>
        {canFull && (
          <button
            type="button"
            className="proj-focus-quiet proj-focus-full"
            aria-pressed={full}
            onClick={toggleFull}
            title={
              full
                ? "Back to the abstract (f)"
                : canRead
                  ? "Read the paper here as text from its PDF in Zotero, with the AI focus passages where there are some (f)"
                  : "Read the full text, with the AI focus highlights where there are some (f)"
            }
          >
            {full ? "Abstract" : "Full text"}
          </button>
        )}
        {canFullScreen && !isFull && !writing && (
          <button type="button" className="proj-focus-quiet proj-focus-fs" onClick={requestFullScreen} title="Hide Safari's toolbars again">
            Full screen ⤢
          </button>
        )}
        <span className="proj-focus-faint proj-focus-pos" title={positionTitle}>
          {position}
        </span>
        {fitted && (
          <button
            className="proj-focus-quiet proj-focus-hidekb"
            onClick={() => {
              blurNotes(root.current);
              setWriting(false);
            }}
            aria-label="Hide the keyboard"
          >
            Done
          </button>
        )}
        <button
          className="proj-focus-quiet proj-focus-back"
          onClick={() => go(prevId)}
          disabled={!prevId}
          aria-hidden={!prevId || undefined}
          tabIndex={prevId ? undefined : -1}
          title="Previous work (k)"
        >
          ← Back
        </button>
        <button className="proj-focus-next" onClick={() => go(nextId)} disabled={!nextId} title="Next work (j). Ctrl+Enter in the notes marks this one done and moves on.">
          {nextId ? "Next →" : "End of the list"}
        </button>
      </footer>
    </div>,
    document.body
  );
};
