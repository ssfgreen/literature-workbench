import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  GlobalWorkerOptions,
  OPS,
  TextLayer,
  getDocument,
  type PDFDocumentProxy,
  type PDFPageProxy,
  type PageViewport,
} from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { HighlightHead } from "../HighlightableAbstract";
import { scrollBox } from "../../utils/scrollBox";
import { SectionTrail } from "../SectionTrail";
import { citeProps, useCitedPaper } from "../CitedPaper";
import { FigureViewer, drawRegion, type PaperFigure } from "./FigureViewer";
import { ownMarkProps, quoteOf, useOwnMarks } from "../TextMarks";
import { useFadedText } from "../../utils/fadedText";
import "../fadedText.css";
import { dropLeadingAbstract } from "../../utils/agentPassages";
import {
  citationIndex,
  citationsIn,
  referenceList,
  splitByCitations,
} from "../../utils/citations";
import {
  findQuote,
  markRanges,
  splitByMarks,
  type PaperMarks,
} from "../../utils/paperMarks";
import {
  findRange,
  rangeRects,
  rangeText,
  type Anchor,
  type PdfTextItem,
} from "../../utils/learnAnchors";
import { pageGraphics, type PageGraphic } from "../../utils/pageGraphics";
import {
  condenseWithContext,
  dropRepeatedCaptions,
  figureMentions,
  fontStyle,
  joinAcrossPages,
  nestHeadings,
  pageBlocks,
  splitByMentions,
  type CondensedBlock,
  type Context,
  type FigureRegion,
  type MarkedRange,
  type TextBlock,
  type TextStyle,
} from "../../utils/learnText";

/** A run's text in its own style: bold, italic or monospaced as the paper sets it. */
function Styled({ s, children }: { s: TextStyle; children: React.ReactNode }) {
  let out = children;
  if (s.mono) out = <code className="learn-mono">{out}</code>;
  if (s.italic) out = <em>{out}</em>;
  if (s.bold) out = <strong>{out}</strong>;
  return <>{out}</>;
}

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
  passageTexts: (
    anchors: Anchor[],
  ) => Promise<Array<{ page: number; label?: string; text: string }>>;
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
  /** The PDF would not open. */
  onError?: () => void;
  /** No passages are marked here (a paper read on its own): leave out the controls that act on them. */
  plain?: boolean;
  /** Show the paper this way only, without the switch between PDF, text and figures. */
  fixedView?: "pdf" | "text" | "figures";
  /** Set into another page (focus mode): no bar, and the text sits on that page's own background. */
  embedded?: boolean;
  /** Set into another page: shown with the page number, which stays at the top while reading. */
  hops?: React.ReactNode;
  /** Text: leave the text around the passages at full strength. */
  undimmed?: boolean;
  /** The reader's own highlights and comments on the text, when they can be made here. */
  marks?: PaperMarks;
  /** The catalogue's id of the paper, for memory prompts, where the marks are kept under another. */
  promptPaper?: string | null;
  /** Scroll to the first highlight when the step, the view or the text changes (default true). */
  autoScroll?: boolean;
  /** Text view: shown before the paper's text, in the same scroll (the owner's abstract in focus mode). */
  lead?: React.ReactNode;
  /** Text view: the abstract shown in `lead`, so that the text's own copy of it is left out. */
  abstractText?: string;
  /** Text view: each page's text items as they are read (undefined: not yet), and whether all are. */
  onPageTexts?: (pages: Array<PdfTextItem[] | undefined>, done: boolean) => void;
  /** Text view: what a click on a highlight shows in a pop-up (none: highlights have no pop-up). */
  describePassage?: (id: string) => React.ReactNode;
  /** Text view: condense to the passages or not, set by the host (focus mode's own switch) in place of
   * the bar's Condense box and its remembered choice. */
  condense?: boolean;
}

interface PageSize {
  width: number;
  height: number;
}

/** The paper as the PDF's own pages, or as plain text set in the page. */
type PaneView = "pdf" | "text" | "figures";
const VIEW_KEY = "lit_learn_view_v1";
const FADE_KEY = "lit_learn_fade_v1";
const CONDENSE_KEY = "lit_learn_condense_v1";
const HEADINGS_KEY = "lit_learn_headings_v1";
const DEFAULT_FADE = 66;
function readPref(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writePref(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Private browsing: the choice lasts for this visit only.
  }
}

const ZOOMS = [0.6, 0.75, 0.9, 1, 1.15, 1.3, 1.5, 1.75, 2];
/** The most pixels one page's canvas gets (about 32 MB of memory). */
const MAX_CANVAS_PIXELS = 8_000_000;
const PAGE_GAP = 12;
const MAX_FIT_SCALE = 1.9;

/**
 * The paper itself: every page of the PDF drawn with pdf.js, the passages of the current reading step
 * marked on it. Pages are drawn as they come near the viewport, so a long paper opens at once.
 */
export const PdfPane = forwardRef<PdfPaneHandle, Props>(
  (
    {
      url,
      highlights,
      marking,
      controls,
      focusKey,
      title,
      onError,
      plain,
      embedded,
      hops,
      undimmed,
      marks,
      promptPaper,
      fixedView,
      autoScroll = true,
      lead,
      abstractText,
      onPageTexts,
      describePassage,
      condense,
    },
    ref,
  ) => {
    const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
    const [sizes, setSizes] = useState<PageSize[]>([]);
    const [error, setError] = useState<string | null>(null);
    const [progress, setProgress] = useState(0);
    const [width, setWidth] = useState(0);
    const [zoom, setZoom] = useState(1);
    const [chosenView, setViewRaw] = useState<PaneView>(() => {
      const v = readPref(VIEW_KEY);
      return v === "text" || v === "figures" ? v : "pdf";
    });
    const view: PaneView = fixedView ?? chosenView;
    const [fade, setFadeRaw] = useState(() => {
      const v = Number(readPref(FADE_KEY) ?? DEFAULT_FADE);
      return Number.isFinite(v) && v >= 0 && v <= 95 ? v : DEFAULT_FADE;
    });
    const [condensed, setCondensedRaw] = useState(
      () => readPref(CONDENSE_KEY) === "1",
    );
    const [keepHeadings, setKeepHeadingsRaw] = useState(
      () => readPref(HEADINGS_KEY) !== "0",
    );
    const setView = (v: PaneView) => (setViewRaw(v), writePref(VIEW_KEY, v));
    const setFade = (v: number) => (
      setFadeRaw(v),
      writePref(FADE_KEY, String(v))
    );
    const setCondensed = (on: boolean) => (
      setCondensedRaw(on),
      writePref(CONDENSE_KEY, on ? "1" : "0")
    );
    const setKeepHeadings = (on: boolean) => (
      setKeepHeadingsRaw(on),
      writePref(HEADINGS_KEY, on ? "1" : "0")
    );
    const scroller = useRef<HTMLDivElement>(null);
    const textCache = useRef(new Map<number, Promise<PdfTextItem[]>>());
    // What each page read so far draws besides its text: where its figures and tables are.
    const graphics = useRef(new Map<number, PageGraphic[]>());
    const graphicsOf = useCallback((n: number) => graphics.current.get(n) ?? [], []);

    const onErrorRef = useRef(onError);
    onErrorRef.current = onError;
    useEffect(() => {
      let live = true;
      setDoc(null);
      setSizes([]);
      setError(null);
      setProgress(0);
      textCache.current = new Map();
      graphics.current = new Map();
      // Loaded in ranges of 1 MB: each response stays well under a serverless function's body limit.
      const task = getDocument({
        url,
        rangeChunkSize: 1 << 20,
        disableStream: true,
        // Keeps each font's own name, from which the text mode tells bold and italic (pageText).
        fontExtraProperties: true,
      });
      task.onProgress = (p: { loaded: number; total: number }) => {
        if (live && p.total) setProgress(Math.min(1, p.loaded / p.total));
      };
      task.promise.then(
        async (d) => {
          // Only the first page is read before anything is shown; the others are taken to be the same
          // size until each is drawn (onSize below), so a long paper does not wait on its last page.
          const vp = (await d.getPage(1)).getViewport({ scale: 1 });
          if (!live) return;
          setSizes(
            Array.from({ length: d.numPages }, () => ({
              width: vp.width,
              height: vp.height,
            })),
          );
          setDoc(d);
        },
        (err) => {
          if (!live) return;
          setError(err instanceof Error ? err.message : String(err));
          onErrorRef.current?.();
        },
      );
      return () => {
        live = false;
        void task.destroy();
      };
    }, [url]);

    useLayoutEffect(() => {
      const el = scroller.current;
      if (!el) return;
      // (Hidden behind the abstract it has no width, and keeps the one it had: the text is there to come back to.)
      const measure = () => {
        if (el.clientWidth) setWidth(el.clientWidth);
      };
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
          p = doc.getPage(n).then(async (page) => {
            const tc = await page.getTextContent();
            const items = tc.items.filter(
              (it): it is typeof it & PdfTextItem => "str" in it,
            ) as PdfTextItem[];
            // A page trimmed to its crop marks: measured from the corner of what is shown, as the picture is.
            const [x0, y0] = page.view;
            if (x0 || y0)
              for (const it of items) {
                it.transform[4] -= x0;
                it.transform[5] -= y0;
              }
            // Bold, italic and monospaced runs: the text gives only a font's id, and its name comes with
            // the font itself, which pdf.js sends when it reads the page to draw it (and keeps for that).
            try {
              const drawn = await page.getOperatorList();
              // (A page set sideways has its text and its picture measured differently: by its text alone.)
              if (!page.rotate)
                graphics.current.set(n, pageGraphics(drawn, OPS, page.view));
              const styles = new Map<string, ReturnType<typeof fontStyle>>();
              for (const it of items) {
                const id = it.fontName;
                if (!id) continue;
                let st = styles.get(id);
                if (!st) {
                  const font = page.commonObjs.has(id)
                    ? (page.commonObjs.get(id) as {
                        name?: string;
                        bold?: boolean;
                        italic?: boolean;
                        black?: boolean;
                      } | null)
                    : null;
                  st = font ? fontStyle(font.name, font) : {};
                  styles.set(id, st);
                }
                Object.assign(it, st);
              }
            } catch {
              // The text without its styles.
            }
            return items;
          });
          textCache.current.set(n, p);
        }
        return p;
      },
      [doc],
    );

    const onSize = useCallback((n: number, size: PageSize) => {
      setSizes((all) => {
        const was = all[n - 1];
        if (
          !was ||
          (Math.abs(was.width - size.width) < 0.5 &&
            Math.abs(was.height - size.height) < 0.5)
        )
          return all;
        const next = [...all];
        next[n - 1] = size;
        return next;
      });
    }, []);

    const fit =
      sizes.length && width
        ? Math.min(MAX_FIT_SCALE, Math.max(0.3, (width - 24) / sizes[0].width))
        : 1;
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
        if (
          !el ||
          !doc ||
          !anchor ||
          anchor.page < 1 ||
          anchor.page > sizes.length
        )
          return;
        const items = await pageText(anchor.page);
        const range = findRange(items, anchor);
        const rect = range ? rangeRects(items, range)[0] : undefined;
        const size = sizes[anchor.page - 1];
        // PDF units count up from the bottom of the page.
        const within = rect ? (size.height - (rect.y + rect.h)) * scale : 0;
        el.scrollTo({
          top: Math.max(0, tops[anchor.page - 1] + within - 70),
          behavior: "smooth",
        });
      },
      [doc, sizes, pageText, scale, tops],
    );

    /** Bring a passage into view, in whichever form the paper is shown. */
    const scrollTo = useCallback(
      (h: PdfHighlight | undefined) => {
        if (!h) return;
        if (view === "pdf") return void scrollToAnchor(h);
        const el = scroller.current;
        const at = el?.querySelector<HTMLElement>(
          `[data-starts~="${CSS.escape(h.id)}"]`,
        );
        if (!el || !at) return;
        const box = scrollBox(el);
        const top =
          box.scrollTop +
          at.getBoundingClientRect().top -
          box.getBoundingClientRect().top;
        box.scrollTo({ top: Math.max(0, top - 60), behavior: "smooth" });
      },
      [view, scrollToAnchor],
    );

    const [textReady, setTextReady] = useState(0);

    // The page being read: the one a third of the way down the view.
    const [current, setCurrent] = useState(1);
    const topsRef = useRef(tops);
    topsRef.current = tops;
    // Where the reading was in the text and in the figures, to come back to on going from one to the other.
    const places = useRef<Partial<Record<PaneView, { index: number; past: number }>>>({});
    const viewWas = useRef(view);
    useLayoutEffect(() => {
      if (viewWas.current === view) return;
      viewWas.current = view;
      const el = scroller.current;
      if (!el || view === "pdf") return;
      const box = scrollBox(el);
      const edge = box.getBoundingClientRect().top;
      const place = places.current[view];
      const block = place && el.querySelectorAll<HTMLElement>("[data-page]")[place.index];
      if (block) {
        const r = block.getBoundingClientRect();
        box.scrollTop += r.top + place.past * r.height - edge;
      } else if (box === el) el.scrollTop = 0;
      else box.scrollTop += Math.min(0, el.getBoundingClientRect().top - edge - 80);
    }, [view]);
    useEffect(() => {
      const el = scroller.current;
      if (!el || !doc) return;
      let frame = 0;
      // The text at the top of the view and which box scrolls it: turning a tablet can change the box.
      let box = scrollBox(el);
      let width = el.clientWidth;
      let top: { block: HTMLElement; past: number } | null = null;
      // Turned, the text is set to another width, and another box may scroll it: take the reading there. Resizes come before the scrolls they cause.
      const keepPlace = () => {
        if (view === "pdf" || !top?.block.isConnected) return;
        if (!el.getClientRects().length) return;
        const now = scrollBox(el);
        if (now === box && el.clientWidth === width) return;
        const moved = now !== box;
        box = now;
        width = el.clientWidth;
        const r = top.block.getBoundingClientRect();
        now.scrollTop +=
          r.top + top.past * r.height - now.getBoundingClientRect().top;
        if (moved) el.scrollIntoView({ block: "nearest" });
      };
      const read = () => {
        frame = 0;
        let page = 1;
        if (view === "pdf") {
          const line = el.scrollTop + el.clientHeight / 3;
          const all = topsRef.current;
          for (let i = 0; i < all.length && all[i] <= line; i++) page = i + 1;
        } else {
          if (!el.getClientRects().length) return; // behind the notes on a phone
          keepPlace();
          box = scrollBox(el);
          width = el.clientWidth;
          const edge = box.getBoundingClientRect().top;
          const line = edge + box.clientHeight / 3;
          top = null;
          delete places.current[view];
          let index = 0;
          for (const block of el.querySelectorAll<HTMLElement>("[data-page]")) {
            const r = block.getBoundingClientRect();
            if (r.top > line) break;
            page = Number(block.dataset.page) || page;
            // How far into the block the reading is, as a share of it: its height changes with the width.
            if (r.top <= edge) {
              top = { block, past: (edge - r.top) / (r.height || 1) };
              places.current[view] = { index, past: top.past };
            }
            index++;
          }
        }
        setCurrent(page);
      };
      // Scroll events do not bubble: caught on the way down, since the box that scrolls may be around this one.
      const onScroll = (e: Event) => {
        if (!frame && e.target instanceof Node && e.target.contains(el))
          frame = requestAnimationFrame(read);
      };
      read();
      window.addEventListener("resize", keepPlace);
      // The page around may settle a moment after the turn (a sidebar comes or goes), with no resize of the window.
      const resized = new ResizeObserver(keepPlace);
      resized.observe(el);
      const how = { capture: true, passive: true };
      window.addEventListener("scroll", onScroll, how);
      return () => {
        window.removeEventListener("resize", keepPlace);
        resized.disconnect();
        window.removeEventListener("scroll", onScroll, how);
        if (frame) cancelAnimationFrame(frame);
      };
    }, [doc, view, tops, textReady, condense, condensed]);
    const latest = useRef({ highlights, scrollTo });
    latest.current = { highlights, scrollTo };
    // A new step: bring its first passage into view (once the document, or its text, is there).
    useEffect(() => {
      if (doc && autoScroll) latest.current.scrollTo(latest.current.highlights[0]);
    }, [focusKey, doc, view, textReady, autoScroll]);

    useImperativeHandle(
      ref,
      () => ({
        passageTexts: async (anchors) => {
          const out: Array<{ page: number; label?: string; text: string }> = [];
          for (const a of anchors) {
            const items = await pageText(a.page);
            const range = findRange(items, a);
            if (range)
              out.push({
                page: a.page,
                label: a.label,
                text: rangeText(items, range),
              });
          }
          return out;
        },
        scrollToHighlight: (id) =>
          latest.current.scrollTo(
            latest.current.highlights.find((h) => h.id === id),
          ),
      }),
      [pageText],
    );

    const byPage = useMemo(() => {
      const m = new Map<number, PdfHighlight[]>();
      for (const h of highlights) m.set(h.page, [...(m.get(h.page) ?? []), h]);
      return m;
    }, [highlights]);

    const zoomStep = (dir: 1 | -1) => {
      const i = ZOOMS.reduce(
        (best, z, idx) =>
          Math.abs(z - zoom) < Math.abs(ZOOMS[best] - zoom) ? idx : best,
        0,
      );
      setZoom(ZOOMS[Math.min(ZOOMS.length - 1, Math.max(0, i + dir))]);
    };

    return (
      <div
        className={`learn-pdf ${embedded ? "is-embedded" : ""}`}
        style={{ ["--learn-fade" as string]: fade / 100 }}
      >
        <div className="learn-pdf-bar">
          <span className="learn-pdf-count">
            {doc
              ? `${sizes.length} pages`
              : error
                ? ""
                : `Loading the PDF${progress ? ` ${Math.round(progress * 100)}%` : "..."}`}
          </span>
          <span className="learn-pdf-controls">
            {!fixedView && (
              <span
                className="view-toggle"
                role="group"
                aria-label="Show the paper as"
              >
                <button
                  type="button"
                  className={view === "pdf" ? "active" : ""}
                  aria-pressed={view === "pdf"}
                  title="The paper's own pages"
                  onClick={() => setView("pdf")}
                >
                  PDF
                </button>
                <button
                  type="button"
                  className={view === "text" ? "active" : ""}
                  aria-pressed={view === "text"}
                  title="The paper's text set in the page, which can be condensed to the key passages"
                  onClick={() => setView("text")}
                >
                  Text
                </button>
                <button
                  type="button"
                  className={view === "figures" ? "active" : ""}
                  aria-pressed={view === "figures"}
                  title="The paper's figures and tables on their own"
                  onClick={() => setView("figures")}
                >
                  Figures
                </button>
              </span>
            )}
            {controls}
            {marking === "focus" && !plain && (
              <label
                className="learn-pdf-fade"
                title="How far the text outside the key passages is faded"
              >
                Fade
                <input
                  type="range"
                  min={0}
                  max={95}
                  step={5}
                  value={fade}
                  onChange={(e) => setFade(Number(e.target.value))}
                  aria-valuetext={`${fade}%`}
                />
              </label>
            )}
            {view === "text" && !plain && (
              <>
                <label
                  className="learn-pdf-all"
                  title="Show only the key passages"
                >
                  <input
                    type="checkbox"
                    checked={condensed}
                    onChange={(e) => setCondensed(e.target.checked)}
                  />
                  Condense
                </label>
                {condensed && (
                  <label
                    className="learn-pdf-all"
                    title="Keep the paper's headings between the passages"
                  >
                    <input
                      type="checkbox"
                      checked={keepHeadings}
                      onChange={(e) => setKeepHeadings(e.target.checked)}
                    />
                    Headings
                  </label>
                )}
              </>
            )}
          </span>
          <span className="learn-pdf-zoom" role="group" aria-label="Zoom">
            <button
              type="button"
              onClick={() => zoomStep(-1)}
              disabled={zoom <= ZOOMS[0]}
              aria-label="Zoom out"
              title="Zoom out"
            >
              −
            </button>
            <button
              type="button"
              onClick={() => setZoom(1)}
              title="Fit the page to the width"
            >
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              onClick={() => zoomStep(1)}
              disabled={zoom >= ZOOMS[ZOOMS.length - 1]}
              aria-label="Zoom in"
              title="Zoom in"
            >
              +
            </button>
          </span>
        </div>
        <div
          className="learn-pdf-scroll"
          ref={scroller}
          tabIndex={0}
          aria-label={`PDF of ${title}`}
        >
          {error ? (
            <>
              {view === "text" && lead && (
                <div className="learn-text learn-lead-only">{lead}</div>
              )}
              <p className="learn-pdf-msg" role="alert">
                The PDF could not be opened: {error}
              </p>
            </>
          ) : !doc ? (
            <>
              {view === "text" && lead && (
                <div className="learn-text learn-lead-only">{lead}</div>
              )}
              <p className="learn-pdf-msg">Fetching the PDF from Zotero...</p>
            </>
          ) : view !== "pdf" ? (
            <TextView
              figuresOnly={view === "figures"}
              doc={doc}
              page={current}
              pageText={pageText}
              graphicsOf={graphicsOf}
              highlights={highlights}
              marking={marking}
              undimmed={undimmed}
              condensed={(condense ?? (condensed && !plain)) && view === "text"}
              passagesExpected={condense !== undefined}
              keepHeadings={keepHeadings}
              fontScale={zoom}
              marks={view === "text" ? marks : undefined}
              promptPaper={promptPaper}
              onReady={setTextReady}
              lead={view === "text" ? lead : undefined}
              abstractText={view === "text" ? abstractText : undefined}
              onPageTexts={onPageTexts}
              describePassage={describePassage}
            />
          ) : (
            <div
              className="learn-pdf-pages"
              style={{
                height:
                  (tops[tops.length - 1] ?? 0) +
                  (sizes[sizes.length - 1]?.height ?? 0) * scale +
                  PAGE_GAP,
              }}
            >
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
                  onSize={onSize}
                />
              ))}
            </div>
          )}
        </div>
        {doc && (
          <div className="learn-pdf-page">
            {hops}
            <span role="status" aria-label={`Page ${current} of ${sizes.length}`}>
              {current} / {sizes.length}
            </span>
          </div>
        )}
      </div>
    );
  },
);
PdfPane.displayName = "PdfPane";

const NONE: PdfHighlight[] = [];

/** For the section rows (SectionTrail): a heading's level from its class, and where the passages start. */
const headingLevelOf = (el: HTMLElement) =>
  Number(/is-l(\d)/.exec(el.className)?.[1]) || 3;
const passageStarts = (label: string) => ({
  selector: "[data-starts]",
  ids: (el: HTMLElement) => (el.dataset.starts ?? "").split(" ").filter(Boolean),
  label,
});
/** The agent's passages in the full text (with pop-ups that say why), and a lesson's key passages. */
const FOCUS_PASSAGES = passageStarts("AI focus · agent draft");
const LESSON_PASSAGES = passageStarts("Key passages");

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
  onSize: (n: number, size: PageSize) => void;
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

const PdfPage: React.FC<PageProps> = ({
  doc,
  number,
  top,
  size,
  scale,
  root,
  highlights,
  marking,
  dim,
  pageText,
  onSize,
}) => {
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
    const io = new IntersectionObserver(
      (entries) => setNear(entries.some((e) => e.isIntersecting)),
      { root: root.current, rootMargin: "900px 0px" },
    );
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
      const own = page.getViewport({ scale: 1 });
      onSize(number, { width: own.width, height: own.height });
      const viewport: PageViewport = page.getViewport({ scale });
      // Sharp on a retina screen, but within Safari's limits: a canvas past about 16 million pixels
      // draws blank on an iPad, and a few pages near the viewport share its canvas memory. At high zoom
      // the picture gets a little softer instead.
      const dpr = Math.min(2, window.devicePixelRatio || 1, Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height)));
      c.width = Math.floor(viewport.width * dpr);
      c.height = Math.floor(viewport.height * dpr);
      const task = page.render({
        canvas: c,
        viewport,
        transform: dpr === 1 ? undefined : [dpr, 0, 0, dpr, 0, 0],
      });
      cancel = () => task.cancel();
      try {
        await task.promise;
      } catch {
        return; // cancelled: the page scrolled away or the zoom changed
      }
      if (!live) return;
      layer.replaceChildren();
      const text = new TextLayer({
        textContentSource: await page.getTextContent(),
        container: layer,
        viewport,
      });
      cancel = () => text.cancel();
      await text.render().catch(() => undefined);
    })();
    const c = canvas.current;
    return () => {
      live = false;
      cancel?.();
      // Safari keeps a removed canvas's memory until it is collected; emptying it frees it now. Only
      // once it has left the page: on a zoom the old picture stays up until the new one is drawn.
      if (c)
        setTimeout(() => {
          if (!c.isConnected) {
            c.width = 0;
            c.height = 0;
          }
        }, 0);
    };
  }, [doc, number, scale, near, onSize]);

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
        for (const r of rects)
          out.push({
            id: h.id,
            colour: h.colour,
            left: r.x,
            top: size.height - (r.y + r.h),
            width: r.w,
            height: r.h,
          });
        // The dot sits left of the passage's column (its leftmost line), level with its first line.
        const first = rects[0];
        const column = Math.min(...rects.map((r) => r.x));
        const y = size.height - (first.y + first.h / 2);
        // Two passages that start on the same line (one read for two moves) sit side by side.
        const beside = marks.filter(
          (d) =>
            Math.abs(d.top - y) < first.h * 0.6 &&
            Math.abs(d.left - (column - DOT_GAP)) < DOT_STEP * 6,
        ).length;
        marks.push({
          id: h.id,
          colour: h.colour,
          label: h.label,
          left: Math.max(4, column - DOT_GAP - beside * DOT_STEP),
          top: y,
        });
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
      style={{
        top,
        width: size.width * scale,
        height: size.height * scale,
        ["--total-scale-factor" as string]: scale,
      }}
    >
      {near && <canvas ref={canvas} aria-hidden="true" />}
      {marking === "highlight" && (
        <div className="learn-hl-layer" aria-hidden="true">
          {boxes.map((b, i) => (
            <span
              key={i}
              className="learn-hl"
              data-hl={b.id}
              style={{
                left: b.left * scale,
                top: b.top * scale,
                width: b.width * scale,
                height: b.height * scale,
                ["--learn-hl" as string]: b.colour,
              }}
            />
          ))}
        </div>
      )}
      {dim && (
        // A veil over the page with a window cut for every line of every passage.
        <svg
          className="learn-dim"
          aria-hidden="true"
          viewBox={`0 0 ${size.width} ${size.height}`}
          preserveAspectRatio="none"
        >
          <mask id={maskId}>
            <rect width={size.width} height={size.height} fill="#fff" />
            {boxes.map((b, i) => (
              <rect
                key={i}
                data-hl={b.id}
                x={b.left - 1}
                y={b.top - 0.5}
                width={b.width + 2}
                height={b.height + 1}
                fill="#000"
              />
            ))}
          </mask>
          <rect
            width={size.width}
            height={size.height}
            mask={`url(#${maskId})`}
          />
        </svg>
      )}
      <div className="learn-dots" aria-hidden="true">
        {dots.map((d) => (
          <span
            key={d.id}
            className="learn-margin-dot"
            data-dot={d.id}
            title={d.label}
            style={{
              left: d.left * scale,
              top: d.top * scale,
              background: d.colour,
            }}
          />
        ))}
      </div>
      {near && <div ref={textLayer} className="textLayer" />}
      <span className="learn-page-no">{number}</span>
    </div>
  );
};

// ---------------------------------------------------------------------------------------------
// The paper as text
// ---------------------------------------------------------------------------------------------

interface TextViewProps {
  doc: PDFDocumentProxy;
  /** The page being read. */
  page: number;
  pageText: (n: number) => Promise<PdfTextItem[]>;
  /** What a page draws besides its text, once its text has been read. */
  graphicsOf: (n: number) => PageGraphic[];
  highlights: PdfHighlight[];
  marking: PdfMarking;
  undimmed?: boolean;
  condensed: boolean;
  /** The host condenses only while passages are expected, so none marked yet means they are on the way. */
  passagesExpected?: boolean;
  keepHeadings: boolean;
  /** Show the figures and tables alone. */
  figuresOnly?: boolean;
  fontScale: number;
  marks?: PaperMarks;
  /** The catalogue's id of the paper, for memory prompts, where the marks are kept under another. */
  promptPaper?: string | null;
  /** Called with the number of pages read so far, so that the pane can scroll to a passage once it is there. */
  onReady: (pages: number) => void;
  lead?: React.ReactNode;
  abstractText?: string;
  onPageTexts?: (pages: Array<PdfTextItem[] | undefined>, done: boolean) => void;
  describePassage?: (id: string) => React.ReactNode;
}

const textOf = (b: TextBlock): string => b.segments.map((s) => s.text).join("");

interface PageItems {
  items: PdfTextItem[];
  graphics: PageGraphic[];
  height: number;
}

/**
 * What is inside an element, for measuring. The span around a passage has no box of its own
 * (learn.css says why), so their own getClientRects() is empty.
 */
function contentsOf(el: Element): Range {
  const range = document.createRange();
  range.selectNodeContents(el);
  return range;
}

/** The box around a passage's words, or around its dot in the margin (which has no words). */
function boundsOf(el: Element): DOMRect {
  const own = el.getBoundingClientRect();
  return own.width || own.height ? own : contentsOf(el).getBoundingClientRect();
}

/**
 * Puts each `.learn-text-dots` level with the line where the passage after it starts: the passage's
 * first line box with any width (a segment can begin with the space that ends the line before).
 */
function placeTextDots(root: HTMLElement | null) {
  if (!root) return;
  const dots = [...root.querySelectorAll<HTMLElement>(".learn-text-dots")];
  // Read every position first, then write, so the browser lays out once.
  const tops = dots.map((d) => {
    const next = d.nextElementSibling;
    const line =
      next && [...contentsOf(next).getClientRects()].find((r) => r.width > 1);
    if (!line || !d.offsetParent) return null;
    const middle =
      line.top + line.height / 2 - d.offsetParent.getBoundingClientRect().top;
    return `${Math.round(middle - d.offsetHeight / 2)}px`;
  });
  dots.forEach((d, i) => {
    const top = tops[i];
    if (top && d.style.top !== top) d.style.top = top;
  });
}

/**
 * The paper's text set as headings and paragraphs (learnText.ts), with the same passages marked as on
 * the PDF. Condensed, only the passages are left, under their headings when those are kept.
 */
const TextView: React.FC<TextViewProps> = ({
  doc,
  page,
  pageText,
  graphicsOf,
  highlights,
  marking,
  undimmed,
  condensed,
  passagesExpected,
  keepHeadings,
  figuresOnly,
  fontScale,
  marks,
  promptPaper,
  onReady,
  lead,
  abstractText,
  onPageTexts,
  describePassage,
}) => {
  const root = useRef<HTMLElement>(null);
  // The strip the page number is on, which the section rows share their first line with on a phone.
  const pageStrip = useCallback(
    () =>
      root.current
        ?.closest(".learn-pdf")
        ?.querySelector<HTMLElement>(".learn-pdf-page") ?? null,
    [],
  );
  const pageTexts = useRef(onPageTexts);
  pageTexts.current = onPageTexts;
  // The highlight whose pop-up is open (describePassage), and where.
  const [openPassage, setOpenPassage] = useState<{
    id: string;
    x: number;
    y: number;
  } | null>(null);
  useEffect(() => {
    if (!openPassage) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenPassage(null);
    };
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t?.closest?.(".learn-passage-pop, [data-hl]")) setOpenPassage(null);
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown, true);
    };
  }, [openPassage]);
  const place = (r: DOMRect) => {
    const box = root.current!.getBoundingClientRect();
    return {
      // Its width is min(320px, all but 8px a side) in learn.css.
      x: Math.max(8, Math.min(r.left - box.left, box.width - 328)),
      y: r.bottom - box.top + 6,
    };
  };
  // The reader's own highlights: select words for the colour bar, click one for its editor.
  const own = useOwnMarks(marks, root, (range) => {
    const blockOf = (n: Node | null) =>
      (n instanceof Element ? n : n?.parentElement)?.closest<HTMLElement>(
        "[data-block]",
      ) ?? null;
    const block = blockOf(range.startContainer);
    if (!block || !root.current?.contains(block)) return null;
    // A mark stays inside one paragraph: a longer selection is cut at the paragraph's end.
    if (blockOf(range.endContainer) !== block)
      range.setEnd(block, block.childNodes.length);
    const quote = quoteOf(range);
    const text = (block.dataset.text ?? "").replace(/\s+/g, " ");
    if (!text.includes(quote)) return null;
    return { page: Number(block.dataset.page), quote };
  }, promptPaper ?? undefined);
  const markById = useMemo(
    () => new Map((marks?.marks ?? []).map((m) => [m.id, m])),
    [marks?.marks],
  );

  const [pages, setPages] = useState<PageItems[]>([]);
  /** No more pages will come: all are read, or one could not be. */
  const [allRead, setAllRead] = useState(false);
  // Context opened around passages in the condensed text, by the passage block's place in the full text.
  const [context, setContext] = useState<ReadonlyMap<number, Context>>(
    new Map(),
  );
  const openMore = (source: number, side: keyof Context, by: number) =>
    setContext((was) => {
      const next = new Map(was);
      const c = { before: 0, after: 0, ...next.get(source) };
      c[side] = by === 0 ? 0 : c[side] + by;
      next.set(source, c);
      return next;
    });

  useEffect(() => {
    let live = true;
    setPages([]);
    setAllRead(false);
    setContext(new Map());
    (async () => {
      const got: PageItems[] = [];
      for (let n = 1; n <= doc.numPages; n++) {
        let items: PdfTextItem[];
        let page: Awaited<ReturnType<typeof doc.getPage>>;
        try {
          [items, page] = await Promise.all([pageText(n), doc.getPage(n)]);
        } catch {
          // A page that cannot be read ends the reading: what was read so far is all there is.
          if (!live) return;
          setPages([...got]);
          setAllRead(true);
          onReady(got.length);
          pageTexts.current?.(
            Array.from({ length: doc.numPages }, (_, i) => got[i]?.items),
            true,
          );
          return;
        }
        if (!live) return;
        got.push({ items, graphics: graphicsOf(n), height: page.getViewport({ scale: 1 }).height });
        // The first pages show at once; the rest arrive in a few steps, not one render per page.
        if (n <= 2 || n % 6 === 0 || n === doc.numPages) {
          setPages([...got]);
          if (n === doc.numPages) setAllRead(true);
          onReady(got.length);
          pageTexts.current?.(
            Array.from({ length: doc.numPages }, (_, i) => got[i]?.items),
            got.length === doc.numPages,
          );
        }
      }
    })();
    return () => {
      live = false;
    };
  }, [doc, pageText, graphicsOf, onReady]);

  const colours = useMemo(
    () => new Map(highlights.map((h) => [h.id, h.colour])),
    [highlights],
  );
  const labels = useMemo(
    () => new Map(highlights.map((h) => [h.id, h.label])),
    [highlights],
  );
  // The paper's blocks, and all of its text whatever part of it is shown: the reference list is at its end.
  const { blocks, full, kept } = useMemo(() => {
    let all: TextBlock[] = [];
    pages.forEach((p, i) => {
      const ranges: MarkedRange[] = [];
      for (const h of highlights) {
        if (h.page !== i + 1) continue;
        const range = findRange(p.items, h);
        if (range) ranges.push({ id: h.id, colour: h.colour, range });
      }
      all.push(...pageBlocks(p.items, i + 1, p.height, ranges, p.graphics));
    });
    all = dropRepeatedCaptions(all);
    const joined = nestHeadings(joinAcrossPages(all));
    if (figuresOnly)
      return { blocks: all.filter((b) => b.kind === "figure"), full: joined, kept: joined };
    const whole = abstractText ? dropLeadingAbstract(joined, abstractText) : joined;
    return {
      blocks: condensed
        ? condenseWithContext(whole, keepHeadings, context)
        : whole,
      full: joined,
      kept: whole,
    };
  }, [pages, highlights, condensed, keepHeadings, context, figuresOnly, abstractText]);

  // The papers it cites, and where each block cites one: a tap there says what the cited paper is.
  const cited = useMemo(
    () =>
      citationIndex(
        referenceList(
          full
            .filter((b) => b.kind !== "figure")
            .map((b) => ({ heading: b.kind === "heading", text: textOf(b) })),
        ),
      ),
    [full],
  );
  const cites = useMemo(
    () => blocks.map((b) => citationsIn(textOf(b), cited)),
    [blocks, cited],
  );
  const citation = useCitedPaper(cited.refs, cites);

  // The paper's figures and tables, each opened over the screen from its picture or from a mention of it.
  const figures = useMemo<PaperFigure[]>(
    () =>
      full
        .filter((b) => b.kind === "figure")
        .map((b, i, all) => ({
          id: `${b.page} ${b.label} ${all.slice(0, i).filter((o) => o.page === b.page && o.label === b.label).length}`,
          label: b.label ?? "Figure",
          caption: textOf(b),
          page: b.page,
          region: b.region ?? null,
        })),
    [full],
  );
  const figureLabels = useMemo(
    () => new Set(figures.map((f) => f.label)),
    [figures],
  );
  const mentions = useMemo(
    () =>
      blocks.map((b) =>
        b.kind === "figure"
          ? figureMentions(textOf(b), figureLabels).filter((m) => m.label !== b.label)
          : figureMentions(textOf(b), figureLabels),
      ),
    [blocks, figureLabels],
  );
  // By its id and not its place in the list, which changes as more of the paper is read.
  const [openFigure, setOpenFigure] = useState<{
    id: string;
    opener: HTMLElement;
  } | null>(null);
  const openAt = openFigure
    ? figures.findIndex((f) => f.id === openFigure.id)
    : -1;
  const closeFigure = useCallback(
    () =>
      setOpenFigure((was) => {
        was?.opener.focus({ preventScroll: true });
        return null;
      }),
    [],
  );
  /** Opens the figure an element shows or names; false when it does neither. */
  const figureFrom = (t: HTMLElement): boolean => {
    const el = t.closest<HTMLElement>("[data-figure]");
    if (!el) return false;
    // The reader's own mark on nothing but these words: a tap has to open that, or it could not be removed.
    // (A mark on a whole sentence is drawn in pieces, one of them the mention: that one opens the figure.)
    const mark = t.closest<HTMLElement>("[data-mark]")?.dataset.mark;
    if (
      mark &&
      el.classList.contains("fig-ref") &&
      [...(root.current?.querySelectorAll<HTMLElement>(`[data-mark="${CSS.escape(mark)}"]`) ?? [])].every(
        (m) => el.contains(m) || (m.contains(el) && m.textContent === el.textContent),
      )
    )
      return false;
    const figure = figures.find(
      (f) =>
        f.label === el.dataset.figure &&
        (!el.dataset.figurePage || f.page === Number(el.dataset.figurePage)),
    );
    if (!figure) return false;
    setOpenFigure({ id: figure.id, opener: el });
    return true;
  };
  const mentionProps = (label: string, first: boolean) => ({
    className: "fig-ref",
    "data-figure": label,
    role: "button",
    "aria-haspopup": "dialog" as const,
    tabIndex: first ? 0 : undefined,
    onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.click();
    },
  });

  // A mark made on the stored text may have another page number than the PDF gives its words: one that is
  // not on its page is drawn in the first block anywhere that holds it, as the stored text's reader does.
  // Only once every page is read: until then its own page may be still to come. One that is only in the
  // paper's own copy of the abstract, which is left out here, belongs to the abstract shown in its place.
  const ownMarks = marks?.marks;
  const { placedMarks, leadMarks } = useMemo(() => {
    const leadMarks: string[] = [];
    if (!ownMarks?.length || !allRead) return { placedMarks: ownMarks ?? [], leadMarks };
    const textsOf = (all: TextBlock[]) => all.filter((b) => b.kind !== "figure").map((b) => ({ page: b.page, text: textOf(b) }));
    const text = textsOf(kept);
    const whole = kept === full ? [] : textsOf(full);
    const placedMarks = ownMarks.map((m) => {
      if (text.some((b) => b.page === m.page && findQuote(b.text, m.quote))) return m;
      const onLead = whole.some((b) => b.page === m.page && findQuote(b.text, m.quote));
      const at = onLead ? undefined : text.find((b) => findQuote(b.text, m.quote));
      if (at) return { ...m, page: at.page };
      if (onLead || whole.some((b) => findQuote(b.text, m.quote))) leadMarks.push(m.id);
      return m;
    });
    return { placedMarks, leadMarks };
  }, [full, kept, ownMarks, allRead]);
  // Each block's text cut at the reader's own marks; a mark belongs to the first block that holds it.
  const claimed = new Set<string>();
  // Marks already drawn: the chip goes on the first piece of each.
  const drawn = new Set<string>();
  const owned = (b: TextBlock) =>
    marks?.marks.length
      ? splitByMarks(
          b.segments,
          markRanges(
            b.segments.map((s) => s.text).join(""),
            b.page,
            placedMarks,
            claimed,
          ),
        )
      : b.segments.map((s) => ({ ...s, own: [] as string[] }));
  const dim = marking === "focus" && highlights.length > 0;
  useFadedText(
    root,
    "[data-block]",
    ".learn-key, .own-mark, .learn-more, .learn-text-page",
    dim && !undimmed,
  );
  // Each passage's dots sit just before its first words: put them on the line those words are on, after
  // every render and whenever the text reflows (a resize, the fonts arriving).
  const hasText = pages.length > 0;
  useLayoutEffect(() => placeTextDots(root.current));
  useEffect(() => {
    const el = root.current;
    if (!hasText || !el) return;
    let frame = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => placeTextDots(el));
    });
    ro.observe(el);
    return () => {
      cancelAnimationFrame(frame);
      ro.disconnect();
    };
  }, [hasText]);
  if (!pages.length)
    return (
      <>
        {lead && <div className="learn-text learn-lead-only">{lead}</div>}
        <p className="learn-pdf-msg">Reading the paper's text...</p>
      </>
    );
  return (
    <>
      {!figuresOnly && (
        <SectionTrail
          root={root}
          headings=".learn-text-h"
          levelOf={headingLevelOf}
          semantic
          ignore=".learn-text-page, .learn-text-dots, .learn-more"
          passages={highlights.length ? (describePassage ? FOCUS_PASSAGES : LESSON_PASSAGES) : undefined}
          drawn={blocks}
          beside={pageStrip}
          page={`Page ${page} of ${doc.numPages}`}
        />
      )}
    <article
      ref={root}
      className={`learn-text ${dim && !undimmed ? "is-dim" : ""} ${marking === "highlight" ? "is-highlight" : ""} ${condensed ? "is-condensed" : ""} ${marks ? own.scope.className : ""}`}
      style={{ fontSize: `${Math.round(17 * fontScale)}px` }}
      onPointerDown={marks ? own.scope.onPointerDown : undefined}
      onClick={
        marks || describePassage || cited.refs.length || figures.length
          ? (e) => {
              if (!window.getSelection()?.isCollapsed) return;
              const t = e.target as HTMLElement;
              // A citation before the passage or the mark it is in, which the words around it still open.
              if (figureFrom(t) || citation.openFrom(t)) {
                setOpenPassage(null);
                return;
              }
              // The reader's own mark first; else the passage it is in, when passages have pop-ups.
              const el = marks ? t.closest<HTMLElement>("[data-mark]") : null;
              if (el) {
                setOpenPassage(null);
                own.open(el.dataset.mark!, el);
                return;
              }
              const hl = describePassage
                ? t.closest<HTMLElement>("[data-hl]")
                : null;
              if (!hl) return;
              const id = hl.dataset.hl!;
              setOpenPassage((was) =>
                was?.id === id
                  ? null
                  : { id, ...place(boundsOf(hl)) },
              );
            }
          : undefined
      }
    >
      {lead && <div className="learn-lead" data-marks={leadMarks.join(" ") || undefined}>{lead}</div>}
      {describePassage && openPassage && (
        <div
          className="learn-passage-pop"
          role="dialog"
          aria-label="About this passage"
          style={{ left: openPassage.x, top: openPassage.y }}
          onMouseUp={(e) => e.stopPropagation()}
        >
          {describePassage(openPassage.id)}
        </div>
      )}
      {own.panels}
      {citation.panel}
      {openAt >= 0 && (
        <FigureViewer
          doc={doc}
          figures={figures}
          at={openAt}
          onAt={(at) => setOpenFigure((was) => was && { ...was, id: figures[at].id })}
          onClose={closeFigure}
        />
      )}
      {condensed &&
        !blocks.some((b) => b.segments.some((s) => s.marks.length)) && (
          <p className="learn-text-note">
            {highlights.length || passagesExpected
              ? "Looking for the passages..."
              : "No passages are marked for this step, so there is nothing to condense to."}
          </p>
        )}
      {figuresOnly && !blocks.length && (
        <p className="learn-text-note">
          No figures or tables were found in this paper's text
          {pages.length < doc.numPages ? " yet" : ""}.
        </p>
      )}
      {blocks.map((b, i) => {
        if (b.kind === "figure") {
          const newPage = i === 0 || blocks[i - 1].page !== b.page;
          return (
            <figure
              key={i}
              className="learn-figure"
              data-page={b.page}
              data-starts={b.starts.length ? b.starts.join(" ") : undefined}
            >
              {newPage && (
                <span className="learn-text-page" aria-label={`Page ${b.page}`}>
                  p. {b.page}
                </span>
              )}
              <button
                type="button"
                className="learn-figure-open"
                data-figure={b.label}
                data-figure-page={b.page}
                aria-haspopup="dialog"
                aria-label={`Open ${b.label ?? "the figure"} to zoom in`}
              >
                <FigureCrop
                  doc={doc}
                  page={b.page}
                  region={b.region ?? null}
                  label={b.label ?? "Figure"}
                />
              </button>
              <figcaption>
                {splitByMentions(
                  splitByCitations(b.segments, cites[i]),
                  mentions[i],
                ).map((s, j, segs) => {
                  const words = <Styled s={s}>{s.text}</Styled>;
                  const body =
                    s.figure !== undefined ? (
                      <span {...mentionProps(s.figure, segs[j - 1]?.figure !== s.figure)}>
                        {words}
                      </span>
                    ) : s.cite === undefined ? (
                      words
                    ) : (
                      <span
                        {...citeProps(i, s.cite, segs[j - 1]?.cite !== s.cite)}
                      >
                        {words}
                      </span>
                    );
                  return s.marks.length ? (
                    <span
                      key={j}
                      className="learn-key"
                      data-hl={describePassage ? s.marks[0] : undefined}
                      style={{
                        ["--learn-hl" as string]: colours.get(s.marks[0]),
                      }}
                    >
                      {body}
                    </span>
                  ) : (
                    <span key={j}>{body}</span>
                  );
                })}
                {figuresOnly && (
                  <span className="learn-figure-page"> (p. {b.page})</span>
                )}
              </figcaption>
            </figure>
          );
        }
        // A heading's level in the paper, under the reader's own title: the paper's title is an h2.
        const level = b.kind === "heading" ? b.level || 3 : 0;
        const Tag = (
          level ? `h${Math.min(5, level + 1)}` : "div"
        ) as "h2" | "div";
        const passage =
          condensed && (b as CondensedBlock).role === "passage"
            ? (b as CondensedBlock)
            : null;
        const open = passage
          ? { before: 0, after: 0, ...context.get(passage.source) }
          : null;
        const newPage = i === 0 || blocks[i - 1].page !== b.page;
        const segs = splitByMentions(
          splitByCitations(owned(b), cites[i]),
          mentions[i],
        );
        // The passages that start in this block, by the piece of text their first words are in.
        const startsAt = new Map<number, string[]>();
        for (const id of b.starts) {
          const at = Math.max(
            0,
            segs.findIndex((s) => s.marks.includes(id)),
          );
          startsAt.set(at, [...(startsAt.get(at) ?? []), id]);
        }
        const dotsFor = (ids: string[]) => (
          <span
            className="learn-text-dots"
            aria-hidden={describePassage ? undefined : "true"}
          >
            {ids.map((id) => (
              <span
                key={id}
                className="learn-text-dot"
                title={labels.get(id)}
                data-hl={describePassage ? id : undefined}
                // With pop-ups, a dot opens its passage's from the keyboard too (Enter or Space).
                role={describePassage ? "button" : undefined}
                tabIndex={describePassage ? 0 : undefined}
                aria-label={
                  describePassage
                    ? `${labels.get(id) ?? "Passage"}: about this passage`
                    : undefined
                }
                onKeyDown={
                  describePassage
                    ? (e) => {
                        if (e.key !== "Enter" && e.key !== " ") return;
                        e.preventDefault();
                        (e.currentTarget as HTMLElement).click();
                      }
                    : undefined
                }
                style={{ background: colours.get(id) }}
              />
            ))}
          </span>
        );
        return (
          <Tag
            key={i}
            className={`${b.kind === "heading" ? `learn-text-h is-l${level}` : "learn-text-p"} ${condensed && (b as CondensedBlock).role === "context" ? "is-context" : ""}`}
            data-page={b.page}
            data-block=""
            data-text={
              marks ? b.segments.map((s) => s.text).join("") : undefined
            }
            data-starts={b.starts.length ? b.starts.join(" ") : undefined}
          >
            {newPage && (
              <span className="learn-text-page" aria-label={`Page ${b.page}`}>
                p. {b.page}
              </span>
            )}
            {segs.map((s, j) => {
              const starting = startsAt.get(j);
              const mine = s.own.length
                ? markById.get(s.own[s.own.length - 1])
                : undefined;
              const first = !!mine && !drawn.has(mine.id);
              if (mine) drawn.add(mine.id);
              const words = mine ? (
                <mark
                  {...ownMarkProps(mine, first, own.active === mine.id, s.own)}
                  tabIndex={first ? 0 : undefined}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter" && e.key !== " ") return;
                    e.preventDefault();
                    e.stopPropagation();
                    own.open(mine.id, e.currentTarget, true);
                  }}
                >
                  <Styled s={s}>{s.text}</Styled>
                </mark>
              ) : (
                <Styled s={s}>{s.text}</Styled>
              );
              const body =
                s.figure !== undefined ? (
                  <span {...mentionProps(s.figure, segs[j - 1]?.figure !== s.figure)}>
                    {words}
                  </span>
                ) : s.cite === undefined ? (
                  words
                ) : (
                  <span {...citeProps(i, s.cite, segs[j - 1]?.cite !== s.cite)}>
                    {words}
                  </span>
                );
              return (
                <React.Fragment key={j}>
                  {starting && dotsFor(starting)}
                  {s.marks.length ? (
                    <span
                      className="learn-key"
                      data-hl={describePassage ? s.marks[0] : undefined}
                      // Only where it is used: a span that changes nothing keeps its words selectable (learn.css).
                      style={
                        marking === "highlight"
                          ? { ["--learn-hl" as string]: colours.get(s.marks[0]) }
                          : undefined
                      }
                    >
                      {body}
                    </span>
                  ) : (
                    // No span: it would keep an iPhone from selecting the words (learn.css, .learn-key).
                    body
                  )}
                </React.Fragment>
              );
            })}
            {passage && open && (
              <>
                <span className="learn-more is-before">
                  <button
                    type="button"
                    title="Show the paragraph before this passage"
                    aria-label="Show the paragraph before this passage"
                    onClick={() => openMore(passage.source, "before", 1)}
                  >
                    +
                  </button>
                  {open.before > 0 && (
                    <button
                      type="button"
                      title="Hide the text opened before this passage"
                      aria-label="Hide the text opened before this passage"
                      onClick={() => openMore(passage.source, "before", 0)}
                    >
                      −
                    </button>
                  )}
                </span>
                <span className="learn-more is-after">
                  {open.after > 0 && (
                    <button
                      type="button"
                      title="Hide the text opened after this passage"
                      aria-label="Hide the text opened after this passage"
                      onClick={() => openMore(passage.source, "after", 0)}
                    >
                      −
                    </button>
                  )}
                  <button
                    type="button"
                    title="Show the paragraph after this passage"
                    aria-label="Show the paragraph after this passage"
                    onClick={() => openMore(passage.source, "after", 1)}
                  >
                    +
                  </button>
                </span>
              </>
            )}
          </Tag>
        );
      })}
    </article>
    </>
  );
};

/** A figure or table: its part of the PDF page (or all of it) drawn as a picture, once it comes near the view. */
const FigureCrop: React.FC<{
  doc: PDFDocumentProxy;
  page: number;
  region: FigureRegion | null;
  label: string;
}> = ({ doc, page, region, label }) => {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => entries.some((e) => e.isIntersecting) && setNear(true),
      { rootMargin: "800px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);
  useEffect(() => {
    if (!near || !canvas.current) return;
    // Drawn at twice the size it is likely to be shown at, so that small type in a table stays sharp.
    const drawing = drawRegion(doc, page, region, canvas.current, (w) =>
      Math.min(3, (2 * 720) / w),
    );
    const c = canvas.current;
    drawing.done.then(
      // A whole page's own shape is known only now.
      (ok) => ok && !region && (c.style.aspectRatio = "auto"),
      () => undefined,
    );
    return drawing.cancel;
  }, [doc, page, region, near]);
  return (
    <canvas
      ref={canvas}
      className="learn-figure-img"
      role="img"
      aria-label={label}
      style={{ aspectRatio: region ? `${region.w} / ${region.h}` : "3 / 4" }}
    />
  );
};
