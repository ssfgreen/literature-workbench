import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { GlobalWorkerOptions, TextLayer, getDocument, type PDFDocumentProxy, type PDFPageProxy, type PageViewport } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { findRange, rangeRects, rangeText, type Anchor, type PdfTextItem } from "../../utils/learnAnchors";

GlobalWorkerOptions.workerSrc = workerUrl;

/** A passage to mark on the page. */
export interface PdfHighlight extends Anchor {
  id: string;
  /** CSS colour of the passage's mark and margin dot (its reading move's colour). */
  colour: string;
}

/**
 * How the passages are shown. "focus": the passages stay as plain text and the rest of the page is
 * faded, with a dot in the margin where each passage starts. "highlight": the passages are coloured in.
 */
export type PdfMarking = "focus" | "highlight";

export interface PdfPaneHandle {
  /** The text of each passage as the PDF has it (for the reviewer); a passage not found is left out. */
  passageTexts: (anchors: Anchor[]) => Promise<Array<{ page: number; label?: string; text: string }>>;
  scrollToHighlight: (id: string) => void;
}

interface Props {
  url: string;
  highlights: PdfHighlight[];
  marking: PdfMarking;
  /** Controls shown in the bar above the pages (how the passages are marked, and which). */
  controls?: React.ReactNode;
  /** Scroll to the first highlight whenever this changes (the step's id). */
  focusKey: string;
  title: string;
}

interface PageSize {
  width: number;
  height: number;
}

const ZOOMS = [0.6, 0.75, 0.9, 1, 1.15, 1.3, 1.5, 1.75, 2];
const PAGE_GAP = 12;
const MAX_FIT_SCALE = 1.9;

/**
 * The paper itself: every page of the PDF drawn with pdf.js, the passages of the current reading step
 * marked on it. Pages are drawn as they come near the viewport, so a long paper opens at once.
 */
export const PdfPane = forwardRef<PdfPaneHandle, Props>(({ url, highlights, marking, controls, focusKey, title }, ref) => {
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [sizes, setSizes] = useState<PageSize[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState(0);
  const [width, setWidth] = useState(0);
  const [zoom, setZoom] = useState(1);
  const scroller = useRef<HTMLDivElement>(null);
  const textCache = useRef(new Map<number, Promise<PdfTextItem[]>>());

  useEffect(() => {
    let live = true;
    setDoc(null);
    setSizes([]);
    setError(null);
    setProgress(0);
    textCache.current = new Map();
    // Loaded in ranges of 1 MB: each response stays well under a serverless function's body limit.
    const task = getDocument({ url, rangeChunkSize: 1 << 20, disableStream: true });
    task.onProgress = (p: { loaded: number; total: number }) => {
      if (live && p.total) setProgress(Math.min(1, p.loaded / p.total));
    };
    task.promise.then(
      async (d) => {
        const all: PageSize[] = [];
        for (let n = 1; n <= d.numPages; n++) {
          const vp = (await d.getPage(n)).getViewport({ scale: 1 });
          all.push({ width: vp.width, height: vp.height });
        }
        if (!live) return;
        setSizes(all);
        setDoc(d);
      },
      (err) => {
        if (live) setError(err instanceof Error ? err.message : String(err));
      }
    );
    return () => {
      live = false;
      void task.destroy();
    };
  }, [url]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const pageText = useCallback(
    (n: number): Promise<PdfTextItem[]> => {
      if (!doc) return Promise.resolve([]);
      let p = textCache.current.get(n);
      if (!p) {
        p = doc
          .getPage(n)
          .then((page) => page.getTextContent())
          .then((tc) => tc.items.filter((it): it is typeof it & PdfTextItem => "str" in it) as PdfTextItem[]);
        textCache.current.set(n, p);
      }
      return p;
    },
    [doc]
  );

  const fit = sizes.length && width ? Math.min(MAX_FIT_SCALE, Math.max(0.3, (width - 24) / sizes[0].width)) : 1;
  const scale = fit * zoom;

  const tops = useMemo(() => {
    const out: number[] = [];
    let y = PAGE_GAP;
    for (const s of sizes) {
      out.push(y);
      y += s.height * scale + PAGE_GAP;
    }
    return out;
  }, [sizes, scale]);

  const scrollToAnchor = useCallback(
    async (anchor: Anchor | undefined) => {
      const el = scroller.current;
      if (!el || !doc || !anchor || anchor.page < 1 || anchor.page > sizes.length) return;
      const items = await pageText(anchor.page);
      const range = findRange(items, anchor);
      const rect = range ? rangeRects(items, range)[0] : undefined;
      const size = sizes[anchor.page - 1];
      // PDF units count up from the bottom of the page.
      const within = rect ? (size.height - (rect.y + rect.h)) * scale : 0;
      el.scrollTo({ top: Math.max(0, tops[anchor.page - 1] + within - 70), behavior: "smooth" });
    },
    [doc, sizes, pageText, scale, tops]
  );

  const latest = useRef({ highlights, scrollToAnchor });
  latest.current = { highlights, scrollToAnchor };
  // A new step: bring its first passage into view (once the document is there).
  useEffect(() => {
    if (doc) void latest.current.scrollToAnchor(latest.current.highlights[0]);
  }, [focusKey, doc]);

  useImperativeHandle(
    ref,
    () => ({
      passageTexts: async (anchors) => {
        const out: Array<{ page: number; label?: string; text: string }> = [];
        for (const a of anchors) {
          const items = await pageText(a.page);
          const range = findRange(items, a);
          if (range) out.push({ page: a.page, label: a.label, text: rangeText(items, range) });
        }
        return out;
      },
      scrollToHighlight: (id) => void latest.current.scrollToAnchor(latest.current.highlights.find((h) => h.id === id)),
    }),
    [pageText]
  );

  const byPage = useMemo(() => {
    const m = new Map<number, PdfHighlight[]>();
    for (const h of highlights) m.set(h.page, [...(m.get(h.page) ?? []), h]);
    return m;
  }, [highlights]);

  const zoomStep = (dir: 1 | -1) => {
    const i = ZOOMS.reduce((best, z, idx) => (Math.abs(z - zoom) < Math.abs(ZOOMS[best] - zoom) ? idx : best), 0);
    setZoom(ZOOMS[Math.min(ZOOMS.length - 1, Math.max(0, i + dir))]);
  };

  return (
    <div className="learn-pdf">
      <div className="learn-pdf-bar">
        <span className="learn-pdf-count">{doc ? `${sizes.length} pages` : error ? "" : `Loading the PDF${progress ? ` ${Math.round(progress * 100)}%` : "..."}`}</span>
        {controls}
        <span className="learn-pdf-zoom" role="group" aria-label="Zoom">
          <button type="button" onClick={() => zoomStep(-1)} disabled={zoom <= ZOOMS[0]} aria-label="Zoom out" title="Zoom out">
            −
          </button>
          <button type="button" onClick={() => setZoom(1)} title="Fit the page to the width">
            {Math.round(zoom * 100)}%
          </button>
          <button type="button" onClick={() => zoomStep(1)} disabled={zoom >= ZOOMS[ZOOMS.length - 1]} aria-label="Zoom in" title="Zoom in">
            +
          </button>
        </span>
      </div>
      <div className="learn-pdf-scroll" ref={scroller} tabIndex={0} aria-label={`PDF of ${title}`}>
        {error ? (
          <p className="learn-pdf-msg" role="alert">
            The PDF could not be opened: {error}
          </p>
        ) : !doc ? (
          <p className="learn-pdf-msg">Fetching the PDF from Zotero...</p>
        ) : (
          <div className="learn-pdf-pages" style={{ height: (tops[tops.length - 1] ?? 0) + (sizes[sizes.length - 1]?.height ?? 0) * scale + PAGE_GAP }}>
            {sizes.map((size, i) => (
              <PdfPage
                key={i}
                doc={doc}
                number={i + 1}
                top={tops[i]}
                size={size}
                scale={scale}
                root={scroller}
                highlights={byPage.get(i + 1) ?? NONE}
                marking={marking}
                dim={marking === "focus" && highlights.length > 0}
                pageText={pageText}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
});
PdfPane.displayName = "PdfPane";

const NONE: PdfHighlight[] = [];

interface PageProps {
  doc: PDFDocumentProxy;
  number: number;
  top: number;
  size: PageSize;
  scale: number;
  root: React.RefObject<HTMLDivElement>;
  highlights: PdfHighlight[];
  marking: PdfMarking;
  /** Fade everything on the page but its passages. */
  dim: boolean;
  pageText: (n: number) => Promise<PdfTextItem[]>;
}

/** Where a passage starts: a dot in the margin beside its first line. */
interface Dot {
  id: string;
  colour: string;
  label?: string;
  left: number;
  top: number;
}

/** PDF units between the text and its margin dot, and between two dots on one line. */
const DOT_GAP = 9;
const DOT_STEP = 9;

interface Box {
  id: string;
  colour: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

const PdfPage: React.FC<PageProps> = ({ doc, number, top, size, scale, root, highlights, marking, dim, pageText }) => {
  const maskId = `learn-dim-${React.useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const [dots, setDots] = useState<Dot[]>([]);
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const textLayer = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const [boxes, setBoxes] = useState<Box[]>([]);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const io = new IntersectionObserver((entries) => setNear(entries.some((e) => e.isIntersecting)), { root: root.current, rootMargin: "900px 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, [root]);

  // The page's picture and its selectable text, drawn while the page is near the viewport.
  useEffect(() => {
    if (!near) return;
    let live = true;
    let cancel: (() => void) | undefined;
    (async () => {
      const page: PDFPageProxy = await doc.getPage(number);
      const c = canvas.current;
      const layer = textLayer.current;
      if (!live || !c || !layer) return;
      const viewport: PageViewport = page.getViewport({ scale });
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      c.width = Math.floor(viewport.width * dpr);
      c.height = Math.floor(viewport.height * dpr);
      const task = page.render({ canvas: c, viewport, transform: dpr === 1 ? undefined : [dpr, 0, 0, dpr, 0, 0] });
      cancel = () => task.cancel();
      try {
        await task.promise;
      } catch {
        return; // cancelled: the page scrolled away or the zoom changed
      }
      if (!live) return;
      layer.replaceChildren();
      const text = new TextLayer({ textContentSource: await page.getTextContent(), container: layer, viewport });
      cancel = () => text.cancel();
      await text.render().catch(() => undefined);
    })();
    return () => {
      live = false;
      cancel?.();
    };
  }, [doc, number, scale, near]);

  // Where this step's passages are on the page.
  useEffect(() => {
    if (!highlights.length) {
      setBoxes([]);
      setDots([]);
      return;
    }
    let live = true;
    pageText(number).then((items) => {
      if (!live) return;
      const out: Box[] = [];
      const marks: Dot[] = [];
      for (const h of highlights) {
        const range = findRange(items, h);
        if (!range) continue;
        const rects = rangeRects(items, range);
        if (!rects.length) continue;
        for (const r of rects) out.push({ id: h.id, colour: h.colour, left: r.x, top: size.height - (r.y + r.h), width: r.w, height: r.h });
        // The dot sits left of the passage's column (its leftmost line), level with its first line.
        const first = rects[0];
        const column = Math.min(...rects.map((r) => r.x));
        const y = size.height - (first.y + first.h / 2);
        // Two passages that start on the same line (one read for two moves) sit side by side.
        const beside = marks.filter((d) => Math.abs(d.top - y) < first.h * 0.6 && Math.abs(d.left - (column - DOT_GAP)) < DOT_STEP * 6).length;
        marks.push({ id: h.id, colour: h.colour, label: h.label, left: Math.max(4, column - DOT_GAP - beside * DOT_STEP), top: y });
      }
      setBoxes(out);
      setDots(marks);
    });
    return () => {
      live = false;
    };
  }, [highlights, number, pageText, size.height]);

  return (
    <div
      ref={host}
      className="learn-page"
      data-page={number}
      style={{ top, width: size.width * scale, height: size.height * scale, ["--total-scale-factor" as string]: scale }}
    >
      {near && <canvas ref={canvas} aria-hidden="true" />}
      {marking === "highlight" && (
        <div className="learn-hl-layer" aria-hidden="true">
          {boxes.map((b, i) => (
            <span
              key={i}
              className="learn-hl"
              data-hl={b.id}
              style={{ left: b.left * scale, top: b.top * scale, width: b.width * scale, height: b.height * scale, ["--learn-hl" as string]: b.colour }}
            />
          ))}
        </div>
      )}
      {dim && (
        // A veil over the page with a window cut for every line of every passage.
        <svg className="learn-dim" aria-hidden="true" viewBox={`0 0 ${size.width} ${size.height}`} preserveAspectRatio="none">
          <mask id={maskId}>
            <rect width={size.width} height={size.height} fill="#fff" />
            {boxes.map((b, i) => (
              <rect key={i} data-hl={b.id} x={b.left - 1} y={b.top - 0.5} width={b.width + 2} height={b.height + 1} fill="#000" />
            ))}
          </mask>
          <rect width={size.width} height={size.height} mask={`url(#${maskId})`} />
        </svg>
      )}
      <div className="learn-dots" aria-hidden="true">
        {dots.map((d) => (
          <span key={d.id} className="learn-margin-dot" data-dot={d.id} title={d.label} style={{ left: d.left * scale, top: d.top * scale, background: d.colour }} />
        ))}
      </div>
      {near && <div ref={textLayer} className="textLayer" />}
      <span className="learn-page-no">{number}</span>
    </div>
  );
};
