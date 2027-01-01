// A paper's figure or table over the whole screen: pinch, double tap, scroll or the buttons to zoom, drag
// to move about, and on to the next one. What the crop leaves out is a press away ("Whole page").
//
// Opened from the text read from the PDF (PdfPane.tsx): by a tap on a figure, or on "Table 1" in a sentence.
import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { PDFDocumentProxy } from "pdfjs-dist";
import type { FigureRegion } from "../../utils/learnText";
import { useComposerKeys } from "../memory/PromptComposer";
import { boundView, zoomAt, type FigureView } from "../../utils/figureZoom";
import "./figureViewer.css";

export interface PaperFigure {
  /** Which it is, however many are found before it. */
  id: string;
  label: string;
  caption: string;
  page: number;
  /** Where it is on its page; none when only its caption was found, and the whole page is shown. */
  region: FigureRegion | null;
}

/** The most pixels a picture gets: sharp when zoomed in, and well within what an iPhone will draw. */
const MAX_PIXELS = 7_000_000;
const STEP = 1.5;
const FIT: FigureView = { zoom: 1, x: 0, y: 0 };

/** Draws part of a page (or all of it) on a canvas; the promise is true once it is there. */
export function drawRegion(
  doc: PDFDocumentProxy,
  page: number,
  region: FigureRegion | null,
  canvas: HTMLCanvasElement,
  scaleFor: (w: number, h: number) => number,
): { done: Promise<boolean>; cancel: () => void } {
  let live = true;
  let stop: (() => void) | undefined;
  const done = (async () => {
    const p = await doc.getPage(page);
    if (!live) return false;
    const own = p.getViewport({ scale: 1 });
    const r = region ?? { x: 0, y: 0, w: own.width, h: own.height };
    const scale = scaleFor(r.w, r.h);
    canvas.width = Math.ceil(r.w * scale);
    canvas.height = Math.ceil(r.h * scale);
    const task = p.render({ canvas, viewport: p.getViewport({ scale, offsetX: -r.x * scale, offsetY: -r.y * scale }) });
    stop = () => task.cancel();
    await task.promise;
    return live;
  })();
  return {
    done,
    cancel: () => {
      live = false;
      stop?.();
    },
  };
}

interface Props {
  doc: PDFDocumentProxy;
  figures: PaperFigure[];
  at: number;
  onAt: (at: number) => void;
  onClose: () => void;
}

export const FigureViewer: React.FC<Props> = ({ doc, figures, at, onAt, onClose }) => {
  const uid = useId();
  const fig = figures[at];
  const keys = useComposerKeys();
  const panel = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const holder = useRef<HTMLDivElement>(null);
  const [whole, setWhole] = useState(false);
  const [state, setState] = useState<"drawing" | "ready" | "error">("drawing");
  const [shape, setShape] = useState<{ w: number; h: number } | null>(null);
  const [room, setRoom] = useState({ w: 0, h: 0 });
  const [view, setView] = useState<FigureView>(FIT);
  const showPage = whole || !fig.region;

  useEffect(() => panel.current?.focus({ preventScroll: true }), []);
  // The page behind stays where it is.
  useEffect(() => {
    const was = document.documentElement.style.overflow;
    document.documentElement.style.overflow = "hidden";
    return () => {
      document.documentElement.style.overflow = was;
    };
  }, []);

  useLayoutEffect(() => {
    const el = stage.current;
    if (!el) return;
    const measure = () => setRoom({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // The same figure comes as a new object whenever more of the paper has been read: it is drawn again only
  // when it is another one, so the reader's zoom stays.
  const which = `${fig.page} ${fig.label} ${fig.region ? [fig.region.x, fig.region.y, fig.region.w, fig.region.h].join(" ") : ""}`;
  const shown = useRef(fig);
  shown.current = fig;
  useEffect(() => setWhole(false), [which]);
  useEffect(() => {
    const fig = shown.current;
    const canvas = document.createElement("canvas");
    setState("drawing");
    setView(FIT);
    const drawing = drawRegion(doc, fig.page, showPage ? null : fig.region, canvas, (w, h) => Math.min(8, Math.sqrt(MAX_PIXELS / (w * h))));
    drawing.done.then(
      (ok) => {
        if (!ok) return;
        canvas.setAttribute("role", "img");
        canvas.setAttribute("aria-label", showPage ? `Page ${fig.page}, with ${fig.label}` : `${fig.label}: ${fig.caption}`);
        holder.current?.replaceChildren(canvas);
        setShape({ w: canvas.width, h: canvas.height });
        setState("ready");
      },
      (err) => {
        if ((err as Error)?.name !== "RenderingCancelledException") setState("error");
      },
    );
    return () => {
      drawing.cancel();
      // Safari keeps a canvas's memory until it is collected; emptying it frees it now.
      setTimeout(() => {
        if (canvas.isConnected) return;
        canvas.width = 0;
        canvas.height = 0;
      }, 1000);
    };
  }, [doc, which, showPage]);

  // The picture as large as fits; the view zooms and moves it from there.
  const fit = shape && room.w ? Math.min((room.w - 16) / shape.w, (room.h - 16) / shape.h) : 0;
  const base = shape ? { w: shape.w * fit, h: shape.h * fit } : { w: 0, h: 0 };
  const now = useRef({ base, room });
  now.current = { base, room };
  /** Zooms about a point of the stage, measured from its middle. */
  const zoomBy = useCallback((by: number, px = 0, py = 0) => {
    setView((v) => boundView(zoomAt(v, v.zoom * by, px, py), now.current.base, now.current.room));
  }, []);
  const move = useCallback((dx: number, dy: number) => {
    setView((v) => boundView({ ...v, x: v.x + dx, y: v.y + dy }, now.current.base, now.current.room));
  }, []);
  const go = useCallback((by: 1 | -1) => onAt(Math.min(figures.length - 1, Math.max(0, at + by))), [at, figures.length, onAt]);

  useLayoutEffect(() => {
    keys.current = (e) => {
      if (e.key === "Tab") {
        const stops = [...(panel.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? [])];
        const on = stops.indexOf(document.activeElement as HTMLElement);
        e.preventDefault();
        stops[(on + (e.shiftKey ? (on < 0 ? 0 : -1) : 1) + stops.length) % stops.length]?.focus();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key;
      if (k === "Escape") onClose();
      else if (k === "+" || k === "=") zoomBy(STEP);
      else if (k === "-") zoomBy(1 / STEP);
      else if (k === "0") setView(FIT);
      else if (k === "ArrowRight") go(1);
      else if (k === "ArrowLeft") go(-1);
      else if (k === "ArrowDown") move(0, -60);
      else if (k === "ArrowUp") move(0, 60);
      else return;
      e.preventDefault();
    };
    return () => {
      keys.current = null;
    };
  }, [keys, onClose, zoomBy, go, move]);

  // Fingers and the mouse: one moves the picture, two zoom it about the point between them.
  const points = useRef(new Map<number, { x: number; y: number }>());
  const moved = useRef(0);
  const lastTap = useRef({ t: 0, x: 0, y: 0 });
  const fromMiddle = (x: number, y: number) => {
    const r = stage.current!.getBoundingClientRect();
    return [x - r.left - r.width / 2, y - r.top - r.height / 2] as const;
  };
  const onPointerDown = (e: React.PointerEvent) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    // (Not every pointer can be captured, one made by a test for instance; it still works inside the stage.)
    try {
      stage.current?.setPointerCapture(e.pointerId);
    } catch {
      // As above.
    }
    if (!points.current.size) moved.current = 0;
    points.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (points.current.size > 1) moved.current = 99;
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const was = points.current.get(e.pointerId);
    if (!was) return;
    const is = { x: e.clientX, y: e.clientY };
    const other = [...points.current].find(([id]) => id !== e.pointerId)?.[1];
    points.current.set(e.pointerId, is);
    moved.current += Math.hypot(is.x - was.x, is.y - was.y);
    if (!other) return move(is.x - was.x, is.y - was.y);
    const before = Math.hypot(was.x - other.x, was.y - other.y);
    const after = Math.hypot(is.x - other.x, is.y - other.y);
    if (before < 1) return;
    move((is.x - was.x) / 2, (is.y - was.y) / 2);
    zoomBy(after / before, ...fromMiddle((is.x + other.x) / 2, (is.y + other.y) / 2));
  };
  const onPointerEnd = (e: React.PointerEvent) => {
    if (!points.current.delete(e.pointerId) || e.type !== "pointerup" || points.current.size || moved.current > 10) return;
    // A second tap in the same place: in to read, or back to all of it.
    const tap = { t: e.timeStamp, x: e.clientX, y: e.clientY };
    const again = tap.t - lastTap.current.t < 350 && Math.hypot(tap.x - lastTap.current.x, tap.y - lastTap.current.y) < 30;
    lastTap.current = again ? { t: 0, x: 0, y: 0 } : tap;
    if (!again) return;
    const [x, y] = fromMiddle(tap.x, tap.y);
    setView((v) => (v.zoom > 1.05 ? FIT : boundView(zoomAt(v, 2.5, x, y), now.current.base, now.current.room)));
  };
  // React's own wheel listener cannot stop the page (or a trackpad's pinch) from zooming.
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      zoomBy(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002)), e.clientX - r.left - r.width / 2, e.clientY - r.top - r.height / 2);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoomBy]);

  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  const caption = fig.caption.startsWith(fig.label) ? fig.caption.slice(fig.label.length).replace(/^[\s.:|]+/, "") : fig.caption;
  return createPortal(
    // React sends what happens in here to the text it was opened from: it stops here.
    <div className="figv" ref={panel} role="dialog" aria-modal="true" aria-labelledby={`${uid}-h`} tabIndex={-1} onClick={stop} onPointerDown={stop} onPointerUp={stop} onMouseUp={stop} onMouseOver={stop} onFocus={stop} onBlur={stop} onKeyDown={stop}>
      <header className="figv-bar">
        <h2 id={`${uid}-h`}>
          {fig.label} <span className="figv-faint">p. {fig.page}</span>
        </h2>
        {fig.region && (
          <button type="button" aria-pressed={whole} onClick={() => setWhole((w) => !w)}>
            Whole page
          </button>
        )}
        <button type="button" className="figv-close" onClick={onClose}>
          Close
        </button>
      </header>
      <div ref={stage} className="figv-stage" data-zoom={view.zoom.toFixed(2)} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerEnd} onPointerCancel={onPointerEnd}>
        <div
          ref={holder}
          className="figv-picture"
          style={{ width: base.w * view.zoom, height: base.h * view.zoom, transform: `translate(-50%, -50%) translate(${view.x}px, ${view.y}px)`, visibility: state === "ready" ? undefined : "hidden" }}
        />
        {state !== "ready" && (
          <p className="figv-note" role="status">
            {state === "drawing" ? "Drawing..." : "This page could not be drawn."}
          </p>
        )}
      </div>
      {caption && <p className="figv-caption">{caption}</p>}
      <footer className="figv-bar">
        <button type="button" onClick={() => go(-1)} disabled={at === 0} aria-label="Previous figure or table">
          ← Prev
        </button>
        <span className="figv-zoom" role="group" aria-label="Zoom">
          <button type="button" onClick={() => zoomBy(1 / STEP)} disabled={view.zoom <= 1} aria-label="Zoom out">
            −
          </button>
          <button type="button" onClick={() => setView(FIT)} aria-label="Fit to the screen" title="Fit to the screen">
            {Math.round(view.zoom * 100)}%
          </button>
          <button type="button" onClick={() => zoomBy(STEP)} aria-label="Zoom in">
            +
          </button>
        </span>
        <button type="button" onClick={() => go(1)} disabled={at === figures.length - 1} aria-label="Next figure or table">
          Next →
        </button>
      </footer>
    </div>,
    document.body,
  );
};
