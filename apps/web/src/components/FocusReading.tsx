// Focus reading: a paper's full text (the reader text from /api/focus-reading) with the passages an
// agent picked at full strength and the rest dimmed, a coloured dot in the left margin beside the line
// where each passage starts, a switch for the dimming and a legend that filters the colours.
//
// The highlights are an agent draft (provenance "agent_draft"): read-only reading aids, never the
// owner's own highlights, and labelled as such in the toolbar and in every pop-up.
import React, { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FOCUS_COLOURS, type FocusColour } from "@lit-workbench/core/focusReading";
import type { PaperNode } from "../types";
import { COLOUR_BY_CLASS } from "../utils/highlights";
import { paletteOf } from "../utils/abstractHighlights";
import { HighlightHead, HighlightableAbstract } from "./HighlightableAbstract";
import { cutRuns, parseReaderBlocksCached, type Block, type FocusHighlight, type Piece, type Run } from "../utils/readerBlocks";
import { canReadPdf } from "../utils/pdfSource";
import { loadFocusPrefs, saveFocusPrefs, useFocusIndex, useFocusPaper, type FocusHighlightSet, type FocusIndexRow, type FocusPrefs, type FocusText } from "../utils/focusReadingStore";
import { findQuote, markRanges, splitByMarks, usePaperMarks, type MarkRange, type PaperMark, type PaperMarks } from "../utils/paperMarks";
import { citationIndex, citationsIn, referenceList, splitByCitations, type Citation } from "../utils/citations";
import { citeProps, useCitedPaper } from "./CitedPaper";
import { ownMarkProps, quoteOf, SavedWhere, useOwnMarks } from "./TextMarks";
import { SectionTrail } from "./SectionTrail";
import { cancelReveal, revealMark } from "../utils/revealMark";
import { useFadedText } from "../utils/fadedText";
import "./fadedText.css";
import "./focusReading.css";

/** The four colours the agent may use, with the abstract palette's labels. */
/** Names and meanings come from the abstract palette, so a colour reads the same everywhere. */
export const FOCUS_LABELS: Record<FocusColour, { label: string; meaning: string }> = Object.fromEntries(
  (["purple", "yellow", "orange", "blue"] as FocusColour[]).map((c) => [c, { label: paletteOf(c).label, meaning: paletteOf(c).meaning }])
) as Record<FocusColour, { label: string; meaning: string }>;

const hexOf = (c: FocusColour): string => COLOUR_BY_CLASS.get(c)?.hex ?? "#aaaaaa";
const colourVar = (c: FocusColour) => ({ ["--fr" as string]: hexOf(c) }) as React.CSSProperties;

const COARSE = "(pointer: coarse)";
const REDUCED = "(prefers-reduced-motion: reduce)";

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

const reducedMotion = () => typeof matchMedia === "function" && matchMedia(REDUCED).matches;

export const isTyping = (t: EventTarget | null): boolean => {
  const el = t as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
};

const shortDate = (iso: string | null): string => {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
};

const percent = (x: number): string => {
  const p = x * 100;
  return p > 0 && p < 1 ? p.toFixed(1) : String(Math.round(p));
};

// ---------------------------------------------------------------------------------------------
// Rendering blocks
// ---------------------------------------------------------------------------------------------

const NO_HIGHLIGHTS: FocusHighlight[] = [];

function wrapMarks(run: Run, content: React.ReactNode, key: React.Key): React.ReactNode {
  let node = content;
  for (let i = run.marks.length - 1; i >= 0; i--) {
    const m = run.marks[i];
    node = m === "strong" ? <strong>{node}</strong> : m === "em" ? <em>{node}</em> : m === "code" ? <code>{node}</code> : m === "sup" ? <sup>{node}</sup> : <sub>{node}</sub>;
  }
  if (run.href) {
    node = (
      <a href={run.href} target="_blank" rel="noreferrer noopener">
        {node}
      </a>
    );
  }
  return <React.Fragment key={key}>{node}</React.Fragment>;
}

function pieceNode(p: Piece, key: React.Key): React.ReactNode {
  if (p.run.text === "\n" && p.text === "\n") return <br key={key} />;
  return wrapMarks(p.run, p.text, key);
}

/** The owner's marks on one block: where they sit in its text, and how to draw them. */
interface OwnBlock {
  ranges: MarkRange[];
  byId: ReadonlyMap<string, PaperMark>;
  active: string | null;
}

/**
 * The runs of one block, cut at the highlights. Text outside a highlight gets a span that dims it, unless
 * `bare`: a heading, never dimmed, or running text, dimmed by painting it (useFadedText).
 */
function Inline({ runs, hls, bare, own, cites, index = 0 }: { runs: Run[]; hls: FocusHighlight[]; bare?: boolean; own?: OwnBlock; cites?: Citation[]; index?: number }): React.ReactElement {
  const cut = cutRuns(runs, hls);
  // Cut again at the owner's own marks, when the block has any.
  const owned = own?.ranges.length ? splitByMarks(cut, own.ranges) : cut.map((p) => ({ ...p, own: [] as string[] }));
  // And at its citations, which a tap opens.
  const pieces = splitByCitations(owned, cites ?? []);
  const drawn = new Set<string>();
  const out: React.ReactNode[] = [];
  let i = 0;
  while (i < pieces.length) {
    const h = pieces[i].hl;
    let j = i + 1;
    while (j < pieces.length && pieces[j].hl?.seq === h?.seq && !!pieces[j].hl === !!h) j++;
    const group = pieces.slice(i, j).map((p, k) => {
      const node = (key: React.Key) =>
        p.cite === undefined ? (
          pieceNode(p, key)
        ) : (
          <span key={key} {...citeProps(index, p.cite, pieces[i + k - 1]?.cite !== p.cite)}>
            {pieceNode(p, 0)}
          </span>
        );
      const mine = own && p.own.length ? own.byId.get(p.own[p.own.length - 1]) : undefined;
      if (!mine) return node(k);
      const first = !drawn.has(mine.id);
      drawn.add(mine.id);
      return (
        <mark key={k} {...ownMarkProps(mine, first, own?.active === mine.id, p.own)} tabIndex={first ? 0 : undefined}>
          {node(0)}
        </mark>
      );
    });
    if (h) {
      out.push(
        <mark key={i} className={`fr-hl fr-${h.colour}`} data-seq={h.seq} tabIndex={pieces[i].first ? 0 : -1} style={colourVar(h.colour)}>
          {group}
        </mark>
      );
    } else if (bare) out.push(<React.Fragment key={i}>{group}</React.Fragment>);
    else
      out.push(
        <span key={i} className="fr-rest">
          {group}
        </span>
      );
    i = j;
  }
  return <>{out}</>;
}

const BlockView = React.memo(function BlockView({ block, hls, marker, index, own, cites }: { block: Block; hls: FocusHighlight[]; marker?: string; index?: number; own?: OwnBlock; cites?: Citation[] }) {
  switch (block.kind) {
    case "page":
      return (
        <div className="fr-page" role="separator" aria-label={`Page ${block.page}`} data-page={block.page}>
          <span>p. {block.page}</span>
        </div>
      );
    case "heading": {
      const Tag = `h${Math.min(6, block.level + 1)}` as "h2";
      // Headings are never dimmed: they keep the reader oriented.
      return (
        <Tag className={`fr-h fr-h${Math.min(block.level, 4)}`} data-mblock={index}>
          <Inline runs={block.runs} hls={hls} bare own={own} />
        </Tag>
      );
    }
    case "paragraph":
      return (
        <p className="fr-p" data-mblock={index}>
          <Inline runs={block.runs} hls={hls} bare own={own} cites={cites} index={index} />
        </p>
      );
    case "quote":
      return (
        <blockquote className="fr-quote" data-mblock={index}>
          <Inline runs={block.runs} hls={hls} bare own={own} cites={cites} index={index} />
        </blockquote>
      );
    case "list_item":
      return (
        <div className={`fr-li ${block.ordered ? "fr-ol" : ""}`}>
          <span className="fr-li-marker fr-rest" aria-hidden="true">
            {marker}
          </span>
          <span data-mblock={index}>
            <Inline runs={block.runs} hls={hls} bare own={own} cites={cites} index={index} />
          </span>
        </div>
      );
    case "table":
      return (
        <div className="fr-table-wrap" tabIndex={0} role="region" aria-label="Table">
          <table className="fr-table">
            <tbody>
              {block.rows.map((row, r) => (
                <tr key={r} className={r === 0 ? "fr-thead" : undefined}>
                  {row.map((cell, c) => (
                    <td key={c}>
                      <Inline runs={cell} hls={hls} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "code":
      return (
        <pre className="fr-code">
          <span className="fr-rest">{block.text}</span>
        </pre>
      );
    case "figure":
      // Always faint, so never dimmed again inside.
      return (
        <figure className="fr-figure" aria-label={block.label}>
          <figcaption>{block.label}</figcaption>
          {block.inner.map((b, i) => (
            <BlockView key={i} block={b} hls={NO_HIGHLIGHTS} />
          ))}
        </figure>
      );
  }
});

// ---------------------------------------------------------------------------------------------
// Margin dots
// ---------------------------------------------------------------------------------------------

interface DotRow {
  y: number;
  items: FocusHighlight[];
}

/** Highlights whose first lines are within this many pixels sit on one line in the margin. */
const SAME_LINE = 4;
const MAX_DOTS = 3;

function measureDots(body: HTMLElement, col: HTMLElement, visible: FocusHighlight[]): DotRow[] {
  // Read pass: the first mark of each passage, then its first line box.
  const first = new Map<number, HTMLElement>();
  for (const el of col.querySelectorAll<HTMLElement>("mark[data-seq]")) {
    const s = Number(el.dataset.seq);
    if (!first.has(s)) first.set(s, el);
  }
  const base = body.getBoundingClientRect().top;
  const placed: Array<{ h: FocusHighlight; y: number }> = [];
  for (const h of visible) {
    const r = first.get(h.seq)?.getClientRects()[0];
    if (r) placed.push({ h, y: r.top + r.height / 2 - base });
  }
  placed.sort((a, b) => a.y - b.y || a.h.start - b.h.start);
  const rows: DotRow[] = [];
  for (const p of placed) {
    const last = rows[rows.length - 1];
    if (last && Math.abs(p.y - last.y) <= SAME_LINE) last.items.push(p.h);
    else rows.push({ y: Math.round(p.y * 10) / 10, items: [p.h] });
  }
  return rows;
}

const rowsKey = (rows: DotRow[]) => rows.map((r) => `${r.y}:${r.items.map((h) => h.seq).join(",")}`).join("|");

// ---------------------------------------------------------------------------------------------
// The pop-up
// ---------------------------------------------------------------------------------------------

interface Pop {
  seq: number;
  el: HTMLElement;
  pinned: boolean;
}

function FocusPopover({ h, anchor, sheet, model, onClose }: { h: FocusHighlight; anchor: HTMLElement; sheet: boolean; model: string | null; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const place = useCallback(() => {
    const el = ref.current;
    if (!el || sheet) return;
    if (!document.contains(anchor)) return onClose();
    const rect = anchor.getClientRects()[0] ?? anchor.getBoundingClientRect();
    const w = el.offsetWidth;
    const hgt = el.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let top = rect.bottom + 8;
    if (top + hgt > vh - 8 && rect.top - hgt - 8 > 8) top = rect.top - hgt - 8;
    top = Math.max(8, Math.min(top, vh - hgt - 8));
    const left = Math.max(8, Math.min(vw - w - 8, rect.left));
    setPos((p) => (p && p.top === top && p.left === left ? p : { top, left }));
  }, [anchor, sheet, onClose]);
  useLayoutEffect(place, [place, h.seq]);
  useEffect(() => {
    if (sheet) return;
    let frame = 0;
    const follow = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(place);
    };
    window.addEventListener("scroll", follow, true);
    window.addEventListener("resize", follow);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", follow, true);
      window.removeEventListener("resize", follow);
    };
  }, [place, sheet]);
  const { label } = FOCUS_LABELS[h.colour];
  return createPortal(
    <div
      ref={ref}
      id="fr-pop"
      className={`fr-pop ${sheet ? "fr-sheet" : ""}`}
      role={sheet ? "dialog" : "tooltip"}
      aria-label={sheet ? `${label}: why this passage` : undefined}
      style={sheet ? undefined : pos ? { top: pos.top, left: pos.left } : { top: -9999, left: -9999 }}
    >
      <HighlightHead p={paletteOf(h.colour)}>
        {h.page !== null && <span className="fr-pop-page">p. {h.page}</span>}
        {sheet && (
          <button type="button" className="proj-focus-quiet fr-pop-close" onClick={onClose}>
            Close
          </button>
        )}
      </HighlightHead>
      {h.why && <p className="fr-pop-why">{h.why}</p>}
      <p className="fr-pop-prov">
        Picked by {model ?? "an AI model"}. Agent draft, not your highlight.
      </p>
    </div>,
    document.body
  );
}

// ---------------------------------------------------------------------------------------------
// The reader
// ---------------------------------------------------------------------------------------------

interface ReaderProps {
  /** The catalogue paper whose stored text this is: memory prompts are written about it, and offsets count in its text. */
  paperId: string;
  text: FocusText;
  set: FocusHighlightSet | null;
  keysPaused?: boolean;
  /** The owner's highlighted abstract, shown before the text as its opening. */
  abstract?: React.ReactNode;
  /** Ways to the work's other views, for the toolbar, which stays at the top while reading. */
  hops?: React.ReactNode;
  /** The owner's own highlights and comments on the text; none, and the text cannot be marked. */
  marks?: PaperMarks;
  /** Open scrolled to the block that holds this character offset of the reader text (a Desk card's passage). */
  scrollTo?: number | null;
}

/** For the section rows (SectionTrail): a heading's level from its class, and the agent's passages. */
const frLevelOf = (el: HTMLElement) => Number(/fr-h(\d)/.exec(el.className)?.[1]) || 3;
const FR_PASSAGES = { selector: "mark.fr-hl[data-seq]", ids: (el: HTMLElement) => [el.dataset.seq ?? ""], label: "AI focus · agent draft" };

const NO_RANGES: MarkRange[] = [];
const NO_CITES: Citation[] = [];

/** The blocks the owner can mark: running text, not tables, figures or code. */
const markable = (b: Block): b is Extract<Block, { runs: Run[] }> =>
  b.kind === "heading" || b.kind === "paragraph" || b.kind === "quote" || b.kind === "list_item";

/** A block's text as it is drawn: what a mark's words are looked for in. */
const shownText = (b: Block): string => (markable(b) ? b.runs.map((r) => r.text).join("") : "");

/** The text of a heading line without Markdown marks or a section number, for matching "Abstract". */
const headingWords = (line: string) => line.replace(/[#*_`]/g, "").replace(/^\s*\d+(\.\d+)*\.?\s*/, "").trim();

/** Letters an abstract section left out of the text may hold: more than this is the paper going on. */
const ABSTRACT_MAX_CHARS = 3000;
/** A paragraph that is one short bold line ("**1 Introduction**"): a section title the converter did not mark with #. */
const BOLD_TITLE = /^\s*\*\*[^*\n]{1,120}\*\*\s*$/;

/**
 * With the abstract shown above the text, leave out the text's own Abstract section (from a heading
 * that reads "Abstract" to the next heading, or a bold title line, and never more than an abstract's
 * length) so it is not read twice. Page markers in it are kept.
 */
export function withoutAbstract(blocks: Block[], body: string): Block[] {
  const from = blocks.findIndex((b) => b.kind === "heading" && /^abstract\b/i.test(headingWords(body.slice(b.start, b.end))));
  if (from < 0) return blocks;
  let to = from + 1;
  let chars = 0;
  for (; to < blocks.length; to++) {
    const b = blocks[to];
    if (b.kind === "heading") break;
    if (b.kind === "page") continue;
    if (b.kind === "paragraph" && BOLD_TITLE.test(body.slice(b.start, b.end))) break;
    chars += b.end - b.start;
    // The first block always goes (it is the abstract); later ones only while the section is abstract sized.
    if (chars > ABSTRACT_MAX_CHARS && to > from + 1) break;
  }
  return [...blocks.slice(0, from), ...blocks.slice(from + 1, to).filter((b) => b.kind === "page"), ...blocks.slice(to)];
}

function Reader({ paperId, text, set, keysPaused, abstract, hops, marks, scrollTo }: ReaderProps) {
  const [prefs, setPrefsState] = useState<FocusPrefs>(loadFocusPrefs);
  const setPrefs = useCallback((f: (p: FocusPrefs) => FocusPrefs) => {
    setPrefsState((p) => {
      const next = f(p);
      saveFocusPrefs(next);
      return next;
    });
  }, []);
  const hasAbstract = !!abstract;
  const blocks = useMemo(() => {
    const all = parseReaderBlocksCached(text.sha256, text.body);
    return hasAbstract ? withoutAbstract(all, text.body) : all;
  }, [text.sha256, text.body, hasAbstract]);
  // Only the passages the text draws: not those in a left-out abstract section, a figure or a code
  // block, which have no mark to step to or count.
  const items = useMemo(() => {
    const all = set && !set.stale ? set.items : [];
    const drawn = blocks.filter((b) => b.kind !== "page" && b.kind !== "figure" && b.kind !== "code");
    return all.filter((h) => drawn.some((b) => b.start < h.end && b.end > h.start));
  }, [set, blocks]);
  const has = items.length > 0;
  const hidden = useMemo(() => new Set<FocusColour>(prefs.hidden), [prefs.hidden]);
  const visible = useMemo(() => items.filter((h) => !hidden.has(h.colour)), [items, hidden]);
  const byColour = useMemo(() => {
    const m = new Map<FocusColour, number>(FOCUS_COLOURS.map((c) => [c, 0]));
    for (const h of items) m.set(h.colour, (m.get(h.colour) ?? 0) + 1);
    return m;
  }, [items]);
  // Each block gets the visible highlights that touch it; a block with none keeps one shared empty
  // array, so changing the filter re-renders only the blocks it affects.
  const perBlock = useMemo(() => {
    let k = 0;
    return blocks.map((b) => {
      while (k < visible.length && visible[k].end <= b.start) k++;
      const touch: FocusHighlight[] = [];
      for (let i = k; i < visible.length && visible[i].start < b.end; i++) if (visible[i].end > b.start) touch.push(visible[i]);
      return touch.length ? touch : NO_HIGHLIGHTS;
    });
  }, [blocks, visible]);
  const markers = useMemo(
    // The item's own number ("1." or "2)"), else a bullet; read from the line, not up to the first run,
    // which may start after emphasis or a link bracket.
    () => blocks.map((b) => (b.kind === "list_item" ? (/^\s*(\d{1,3}[.)])\s/.exec(text.body.slice(b.start, b.end))?.[1] ?? "•") : undefined)),
    [blocks, text.body]
  );

  // The page each block is on (the last page marker above it), as the PDF numbers them: a mark keeps its page.
  const blockPages = useMemo(() => {
    let page = 1;
    return blocks.map((b) => (b.kind === "page" ? (page = b.page) : page));
  }, [blocks]);
  const shown = useMemo(() => blocks.map(shownText), [blocks]);
  // The papers it cites (a numbered list's own numbers are put back: they are not in the items' text), and
  // where each block cites one. A block with none keeps one shared empty array.
  const cited = useMemo(() => {
    const plain = blocks.map((b, i) => (b.kind === "list_item" && markers[i] !== "•" ? `${markers[i]} ${shown[i]}` : shown[i]));
    const index = citationIndex(referenceList(blocks.map((b, i) => ({ heading: b.kind === "heading", text: plain[i] }))));
    return { refs: index.refs, cites: blocks.map((b, i) => (b.kind === "heading" || index.listed.has(plain[i]) ? NO_CITES : citationsIn(shown[i], index))) };
  }, [blocks, shown, markers]);
  const citation = useCitedPaper(cited.refs, cited.cites);
  const ownMarks = marks?.marks;
  // The text's own abstract, where it is left out: marks on it belong to the abstract shown in its place.
  const leftOut = useMemo(() => {
    if (!hasAbstract) return [];
    const drawn = new Set(blocks);
    let page = 1;
    return parseReaderBlocksCached(text.sha256, text.body).flatMap((b) => {
      if (b.kind === "page") page = b.page;
      return drawn.has(b) || !markable(b) ? [] : [{ page, text: shownText(b) }];
    });
  }, [hasAbstract, blocks, text.sha256, text.body]);
  // Where each of the owner's marks sits: in the first block of its page that holds its words, else (the
  // Markdown's page markers differ from the PDF's, or it has none) in the first block anywhere that does.
  const ownRanges = useMemo(() => {
    if (!ownMarks?.length) return blocks.map(() => NO_RANGES);
    const claimed = new Set<string>();
    const out = blocks.map((b, i) => (markable(b) ? markRanges(shown[i], blockPages[i], ownMarks, claimed) : NO_RANGES));
    const rest = ownMarks.filter((m) => !claimed.has(m.id) && !leftOut.some((b) => b.page === m.page && findQuote(b.text, m.quote)));
    if (rest.length)
      blocks.forEach((b, i) => {
        if (!markable(b) || rest.every((m) => claimed.has(m.id))) return;
        const more = markRanges(shown[i], blockPages[i], rest.map((m) => ({ ...m, page: blockPages[i] })), claimed);
        if (more.length) out[i] = [...out[i], ...more].sort((x, y) => x.from - y.from);
      });
    return out;
  }, [blocks, shown, blockPages, ownMarks, leftOut]);
  const leadMarks = useMemo(() => {
    if (!leftOut.length || !ownMarks?.length) return undefined;
    const drawn = new Set(ownRanges.flatMap((r) => r.map((x) => x.id)));
    return ownMarks.filter((m) => !drawn.has(m.id) && leftOut.some((b) => findQuote(b.text, m.quote))).map((m) => m.id).join(" ") || undefined;
  }, [leftOut, ownMarks, ownRanges]);
  const ownById = useMemo(() => new Map((ownMarks ?? []).map((m) => [m.id, m])), [ownMarks]);

  const coarse = useMedia(COARSE);
  const body = useRef<HTMLDivElement>(null);

  // The page being read, shown quietly at the top right: the last page marker above the top of the view.
  const lastPage = useMemo(() => blocks.reduce((n, b) => (b.kind === "page" ? Math.max(n, b.page) : n), 0), [blocks]);
  const [page, setPage] = useState<number | null>(null);
  useEffect(() => {
    const root = body.current;
    if (!root || !lastPage) return;
    let frame = 0;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const top = root.getBoundingClientRect().top;
        const limit = Math.max(top, 0) + 80;
        let current: number | null = null;
        for (const el of root.querySelectorAll<HTMLElement>(".fr-page[data-page]")) {
          if (el.getBoundingClientRect().top > limit) break;
          current = Number(el.dataset.page);
        }
        setPage(current ?? Number(root.querySelector<HTMLElement>(".fr-page[data-page]")?.dataset.page ?? 1));
      });
    };
    update();
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [lastPage, blocks]);
  const col = useRef<HTMLDivElement>(null);
  // The toolbar stuck above the text, which the section rows sit under.
  const toolbar = useCallback(() => col.current?.closest(".fr-reader")?.querySelector<HTMLElement>(".fr-toolbar") ?? null, []);
  // Arriving at an offset (?at=): bring the block that holds it to the middle and mark it for a moment.
  // Each block draws one element in the column, in order. Deferred so the page's own scroll to the top is done.
  useEffect(() => {
    if (scrollTo == null) return;
    let at = blocks.findIndex((b) => b.kind !== "page" && b.end > scrollTo);
    if (at < 0) at = blocks.length - 1;
    let clear = 0;
    const timer = window.setTimeout(() => {
      const el = col.current?.children[at] as HTMLElement | undefined;
      if (!el) return;
      el.scrollIntoView({ block: "center", behavior: "auto" });
      el.classList.add("fr-at");
      clear = window.setTimeout(() => el.classList.remove("fr-at"), 4000);
    }, 80);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(clear);
    };
  }, [scrollTo, blocks]);
  // The owner's own highlights: select words for the colour bar, click one for its editor.
  const own = useOwnMarks(marks, col, (range) => {
    const blockOf = (n: Node | null) => (n instanceof Element ? n : n?.parentElement)?.closest<HTMLElement>("[data-mblock]") ?? null;
    const el = blockOf(range.startContainer);
    if (!el || !col.current?.contains(el)) return null;
    // A mark stays inside one paragraph: a longer selection is cut at the paragraph's end.
    if (blockOf(range.endContainer) !== el) range.setEnd(el, el.childNodes.length);
    const i = Number(el.dataset.mblock);
    const quote = quoteOf(range);
    if (!Number.isInteger(i) || !shown[i] || !findQuote(shown[i], quote)) return null;
    // Where the paragraph starts in the stored text (not in the blocks drawn): what `scrollTo` and &at= take.
    return { page: blockPages[i], quote, at: blocks[i].start };
  }, paperId);
  const [rows, setRows] = useState<DotRow[]>([]);
  const [pop, setPop] = useState<Pop | null>(null);
  const popRef = useRef(pop);
  popRef.current = pop;

  // Margin dots: one read pass and one write pass, after layout, on resize, once fonts load and when
  // the filter changes.
  const measure = useCallback(() => {
    if (!body.current || !col.current) return;
    const next = measureDots(body.current, col.current, visible);
    setRows((prev) => (rowsKey(prev) === rowsKey(next) ? prev : next));
  }, [visible]);
  useLayoutEffect(measure, [measure, perBlock]);
  useEffect(() => {
    const el = col.current;
    let frame = 0;
    const later = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    const ro = typeof ResizeObserver !== "undefined" && el ? new ResizeObserver(later) : null;
    if (el) ro?.observe(el);
    let live = true;
    void document.fonts?.ready.then(() => live && later());
    return () => {
      live = false;
      cancelAnimationFrame(frame);
      ro?.disconnect();
    };
  }, [measure]);

  const bySeq = useMemo(() => new Map(items.map((h) => [h.seq, h])), [items]);
  const closePop = useCallback(() => setPop(null), []);
  // A hidden colour's pop-up goes with it.
  useEffect(() => {
    if (pop && !visible.some((h) => h.seq === pop.seq)) setPop(null);
  }, [visible, pop]);

  const firstMark = (seq: number) => col.current?.querySelector<HTMLElement>(`mark[data-seq="${seq}"]`) ?? null;

  const flash = (seq: number) => {
    const marks = col.current?.querySelectorAll<HTMLElement>(`mark[data-seq="${seq}"]`);
    marks?.forEach((m) => {
      m.classList.remove("fr-flash");
      void m.offsetWidth;
      m.classList.add("fr-flash");
    });
    window.setTimeout(() => marks?.forEach((m) => m.classList.remove("fr-flash")), 1000);
  };

  const goTo = (h: FocusHighlight, open: boolean) => {
    const m = firstMark(h.seq);
    if (!m) return;
    m.scrollIntoView({ block: "center", behavior: reducedMotion() ? "auto" : "smooth" });
    flash(h.seq);
    if (open) {
      m.focus({ preventScroll: true });
      setPop({ seq: h.seq, el: m, pinned: true });
    }
  };

  const onDot = (h: FocusHighlight, el: HTMLElement) => {
    goTo(h, false);
    // A tap has no hover: it opens the pop-up as a sheet.
    if (coarse) setPop({ seq: h.seq, el, pinned: true });
    else setPop(null);
  };

  // Keys: d dims, ] and [ step through the visible passages, Esc closes the pop-up.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target)) return;
      if (e.key === "Escape" && popRef.current) {
        e.preventDefault();
        setPop(null);
        return;
      }
      if (!has || keysPaused) return;
      if (e.key === "d") {
        e.preventDefault();
        setPrefs((p) => ({ ...p, dim: !p.dim }));
      } else if ((e.key === "]" || e.key === "[") && visible.length) {
        e.preventDefault();
        const cur = popRef.current ? bySeq.get(popRef.current.seq) : undefined;
        let target: FocusHighlight | undefined;
        if (cur) target = e.key === "]" ? visible.find((h) => h.start > cur.start) : [...visible].reverse().find((h) => h.start < cur.start);
        else {
          // Nothing below the top of the view: ] has nowhere to go and [ takes the last passage.
          const below = nextBelow(visible, col.current);
          const at = below ? visible.indexOf(below) : visible.length;
          target = e.key === "]" ? below : at > 0 ? visible[at - 1] : undefined;
        }
        if (target) goTo(target, true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // A press outside the pop-up, a passage and a dot closes a pinned pop-up.
  useEffect(() => {
    if (!pop?.pinned) return;
    const down = (e: PointerEvent) => {
      const t = e.target as HTMLElement | null;
      if (t?.closest?.(".fr-pop, mark.fr-hl, .fr-dot")) return;
      setPop(null);
    };
    document.addEventListener("pointerdown", down, true);
    return () => document.removeEventListener("pointerdown", down, true);
  }, [pop?.pinned]);

  const target = (t: EventTarget | null) => (t as HTMLElement | null)?.closest?.<HTMLElement>("mark.fr-hl[data-seq], .fr-dot[data-seq]") ?? null;
  const seqOf = (el: HTMLElement) => Number(el.dataset.seq);

  const handlers = {
    onMouseOver: (e: React.MouseEvent) => {
      if (coarse || popRef.current?.pinned) return;
      const el = target(e.target);
      if (el && popRef.current?.el !== el) setPop({ seq: seqOf(el), el, pinned: false });
    },
    onMouseOut: (e: React.MouseEvent) => {
      if (coarse || popRef.current?.pinned) return;
      const el = target(e.target);
      if (el && !el.contains(e.relatedTarget as Node | null)) setPop(null);
    },
    onFocus: (e: React.FocusEvent) => {
      // A citation has an overlay of its own: focus on it (or coming back to it) is not focus on its passage.
      if ((e.target as HTMLElement).closest("[data-cite]")) return;
      const el = target(e.target);
      if (el && !(popRef.current?.pinned && popRef.current.seq === seqOf(el))) setPop({ seq: seqOf(el), el, pinned: false });
    },
    onBlur: (e: React.FocusEvent) => {
      if (popRef.current?.pinned) return;
      if (target(e.target)) setPop(null);
    },
    onClick: (e: React.MouseEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest("a[href]")) return;
      // A citation before the passage or the mark it is in, which the words around it still open.
      if (window.getSelection()?.isCollapsed !== false && citation.openFrom(t)) {
        setPop(null);
        return;
      }
      const mine = marks ? t.closest<HTMLElement>("mark[data-mark]") : null;
      if (mine) {
        setPop(null);
        own.open(mine.dataset.mark!, mine);
        return;
      }
      const el = t.closest<HTMLElement>("mark.fr-hl[data-seq]");
      if (!el) return;
      const seq = seqOf(el);
      setPop((p) => (p?.pinned && p.seq === seq ? null : { seq, el, pinned: true }));
    },
    onKeyDown: (e: React.KeyboardEvent) => {
      // Enter or Space on a passage pins its pop-up, as a click does.
      if (e.key !== "Enter" && e.key !== " ") return;
      const mine = marks ? (e.target as HTMLElement).closest<HTMLElement>("mark[data-mark]") : null;
      if (mine && e.target === mine) {
        e.preventDefault();
        setPop(null);
        own.open(mine.dataset.mark!, mine, true);
        return;
      }
      const el = (e.target as HTMLElement).closest<HTMLElement>("mark.fr-hl[data-seq]");
      if (!el || e.target !== el) return;
      e.preventDefault();
      const seq = seqOf(el);
      setPop((p) => (p?.pinned && p.seq === seq ? null : { seq, el, pinned: true }));
    },
  };

  const popH = pop ? bySeq.get(pop.seq) : undefined;
  const dimmed = has && prefs.dim;
  useFadedText(col, ".fr-p, .fr-quote, .fr-li > [data-mblock]", ".fr-hl, .own-mark", dimmed);
  const model = set?.model ?? null;
  const when = shortDate(set?.created_at ?? null);

  return (
    <div className={`fr-reader ${dimmed ? "fr-dimmed" : ""}`} {...handlers}>
      <div className="fr-toolbar" role="toolbar" aria-label="Focus reading">
        {hops}
        {lastPage > 0 && page !== null && (
          <span className="fr-pageno" aria-live="off" title="The page you are reading">
            p. {page} of {lastPage}
          </span>
        )}
        {has ? (
          <>
            <span
              className="fr-prov"
              title={`Picked by ${model ?? "an AI model"}${when ? ` on ${when}` : ""}. An agent draft: these are not your highlights and are never sent to Zotero.`}
            >
              <FourDots />
              AI focus · agent draft
            </span>
            <button
              type="button"
              className="fr-switch"
              aria-pressed={prefs.dim}
              onClick={() => setPrefs((p) => ({ ...p, dim: !p.dim }))}
              title="Dim the text outside the passages (d)"
            >
              <span className="fr-switch-track" aria-hidden="true" />
              Dim the rest
            </button>
            <div className="fr-legend" role="group" aria-label="Colours shown">
              {FOCUS_COLOURS.map((c) => {
                const shown = !hidden.has(c);
                const { label, meaning } = FOCUS_LABELS[c];
                return (
                  <button
                    key={c}
                    type="button"
                    className="fr-chip"
                    aria-pressed={shown}
                    style={colourVar(c)}
                    title={`${meaning}. ${shown ? "Click to hide these" : "Click to show these"}.`}
                    onClick={() => setPrefs((p) => ({ ...p, hidden: shown ? [...p.hidden, c] : p.hidden.filter((x) => x !== c) }))}
                  >
                    <span className="fr-chip-dot" aria-hidden="true" />
                    <span className="fr-chip-label">{label}</span>
                    <span className="fr-chip-n">{byColour.get(c) ?? 0}</span>
                  </button>
                );
              })}
            </div>
            <span className="fr-stats">
              {items.length} passages, {percent(set?.coverage ?? 0)}% of the text
            </span>
          </>
        ) : (
          <span className="fr-none">{set?.stale ? "No AI focus highlights for this version of the text yet" : "No AI focus highlights for this paper yet"}</span>
        )}
      </div>
      {abstract && (
        <section className="fr-abstract" aria-label="Abstract" data-marks={leadMarks}>
          <h3 className="fr-abstract-head">Abstract</h3>
          {abstract}
        </section>
      )}
      <div className="fr-body" ref={body}>
        <SectionTrail root={col} headings=".fr-h" levelOf={frLevelOf} passages={has ? FR_PASSAGES : undefined} drawn={blocks} below={toolbar} page={lastPage > 0 && page !== null ? `Page ${page} of ${lastPage}` : undefined} />
        <div className={`fr-text ${marks ? own.scope.className : ""}`} ref={col} onPointerDown={marks ? own.scope.onPointerDown : undefined}>
          {blocks.map((b, i) => (
            <BlockView
              key={`${b.start}:${b.kind}`}
              block={b}
              hls={perBlock[i]}
              cites={cited.cites[i]}
              marker={markers[i]}
              index={markable(b) ? i : undefined}
              own={ownRanges[i].length ? { ranges: ownRanges[i], byId: ownById, active: own.active } : undefined}
            />
          ))}
        </div>
        {has && (
          <div className="fr-gutter" aria-label="Passages in the margin">
            {rows.map((r) => {
              const shown = r.items.length > MAX_DOTS ? r.items.slice(0, MAX_DOTS - 1) : r.items;
              const more = r.items.length - shown.length;
              return (
                <div key={`${r.y}:${r.items[0].seq}`} className="fr-dots" style={{ top: r.y }}>
                  {more > 0 && (
                    <button
                      type="button"
                      className="fr-more"
                      data-seq={r.items[shown.length].seq}
                      aria-label={`${more} more passages start on this line`}
                      onClick={(e) => onDot(r.items[shown.length], e.currentTarget)}
                    >
                      +{more}
                    </button>
                  )}
                  {shown.map((h) => (
                    <button
                      key={h.seq}
                      type="button"
                      className={`fr-dot fr-${h.colour}`}
                      data-seq={h.seq}
                      style={colourVar(h.colour)}
                      aria-label={`${FOCUS_LABELS[h.colour].label}: ${h.quote.slice(0, 60)}`}
                      onClick={(e) => onDot(h, e.currentTarget)}
                    />
                  ))}
                </div>
              );
            })}
          </div>
        )}
      </div>
      {pop && popH && <FocusPopover h={popH} anchor={pop.el} sheet={coarse} model={model} onClose={closePop} />}
      {own.panels}
      {citation.panel}
      {marks && marks.marks.length > 0 && (marks.saved === "passcode" || marks.saved === "error") && (
        <div className="fr-own-saved">
          <SavedWhere marks={marks} />
        </div>
      )}
    </div>
  );
}

/** The first visible passage at or below the top of the visible part of the text. */
function nextBelow(visible: FocusHighlight[], col: HTMLElement | null): FocusHighlight | undefined {
  if (!col) return visible[0];
  const marks = new Map<number, HTMLElement>();
  for (const el of col.querySelectorAll<HTMLElement>("mark[data-seq]")) {
    const s = Number(el.dataset.seq);
    if (!marks.has(s)) marks.set(s, el);
  }
  for (const h of visible) {
    const r = marks.get(h.seq)?.getBoundingClientRect();
    if (r && r.top >= 60) return h;
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Public components
// ---------------------------------------------------------------------------------------------

/** The reader itself: toolbar, margin, text and pop-up, for one paper. */
export const FocusReadingText: React.FC<{
  paperId: string;
  keysPaused?: boolean;
  abstract?: React.ReactNode;
  /** Ways to the work's other views, for the toolbar, which stays at the top while reading. */
  hops?: React.ReactNode;
  /** The work the owner's own highlights on the text are kept under (as in the PDF reader); none, and the text cannot be marked. */
  workId?: string;
  /** A character offset of the reader text to open at. */
  scrollTo?: number | null;
}> = ({ paperId, keysPaused, abstract, hops, workId, scrollTo }) => {
  const data = useFocusPaper(paperId);
  const marks = usePaperMarks(workId ?? null);
  if (data.state === "error")
    return (
      <p className="fr-status fr-error" role="alert">
        {data.message}{" "}
        <button type="button" className="tab-btn" onClick={data.retry}>
          Try again
        </button>
      </p>
    );
  if (data.state !== "ok")
    return (
      <>
        {abstract}
        <p className="fr-status">{data.state === "loading" ? "Loading the full text…" : "No full text loaded for this work."}</p>
      </>
    );
  return <Reader key={paperId} paperId={paperId} text={data.text} set={data.highlights} keysPaused={keysPaused} abstract={abstract} hops={hops} marks={workId ? marks : undefined} scrollTo={scrollTo} />;
};

/** The four-dot glyph that marks agent highlights. */
export const FourDots = () => (
  <span className="fr-prov-glyph" aria-hidden="true">
    {FOCUS_COLOURS.map((c) => (
      <i key={c} style={colourVar(c)} />
    ))}
  </span>
);

/** The Reading list's "Full text" chip: opens the full text page; the four dots when there are agent highlights. */
export const FullTextChip: React.FC<{ row?: FocusIndexRow; onOpen: () => void }> = ({ row, onOpen }) => {
  const ai = (row?.kept ?? 0) > 0;
  return (
    <button
      type="button"
      className="pp-chip fr-open-chip"
      onClick={onOpen}
      title={ai ? "Read the full text, with AI focus highlights" : "Read the full text: highlight it and comment on it"}
      aria-label={ai ? "Full text, with AI focus highlights" : "Full text"}
    >
      {ai && <FourDots />}
      Full text
    </button>
  );
};

// The paper's own text from its PDF in Zotero, loaded only when it is asked for.
const FocusPdfReader = lazy(() => import("./FocusPdfReader"));

/** True when a paper has a full text to read: its PDF in Zotero, or the stored Markdown text. */
export function hasFullText(paper: PaperNode | null | undefined, stored: boolean): boolean {
  return stored || (!!paper && canReadPdf(paper));
}

/**
 * The full text page (?tab=paper&paper=<id>&reader=1): title block, back button and the reader. The
 * paper is read from its PDF in Zotero when it is there, else from the stored Markdown text; either
 * way the owner can highlight and comment on it, and the marks are kept under the paper. With `at`
 * (&at=<offset>, a Desk card's passage) the stored text is shown, scrolled to that offset: the offset
 * counts characters of the stored text, which the PDF's pages do not share. With `mark` (&mark=<id>, from
 * the Highlights in a note) it opens at that highlight of the owner's, in whichever text is shown.
 */
export const FocusReadingPage: React.FC<{ paperId: string; paper?: PaperNode | null; at?: number | null; mark?: string | null; backLabel: string; onBack: () => void }> = ({ paperId, paper, at, mark, backLabel, onBack }) => {
  const shell = useRef<HTMLDivElement>(null);
  useEffect(() => {
    shell.current?.scrollTo?.(0, 0);
  }, [paperId]);
  useEffect(() => {
    if (mark) revealMark(mark, paperId);
    return cancelReveal;
  }, [paperId, mark]);
  return (
    <div className="pp-shell fr-page-shell" ref={shell}>
      <header className="pp-head fr-page-head">
        <div className="pp-toolbar">
          <button type="button" className="tab-btn" onClick={onBack}>
            ← {backLabel}
          </button>
        </div>
        <h2 className="pp-title">{paper?.title ?? paperId}</h2>
        {paper && (
          <div className="pp-muted">
            {paper.authors.join(", ") || "Unknown authors"}
            {paper.year ? ` · ${paper.year}` : ""}
            {paper.venue ? ` · ${paper.venue}` : ""}
          </div>
        )}
      </header>
      <main className="fr-page-main">
        <FullText paperId={paperId} paper={paper} at={at} />
      </main>
    </div>
  );
};

const FullText: React.FC<{ paperId: string; paper?: PaperNode | null; at?: number | null }> = ({ paperId, paper, at }) => {
  const focusIndex = useFocusIndex();
  const stored = focusIndex.papers.has(paperId);
  const abstract = paper?.abstract ? <HighlightableAbstract paperId={paperId} text={paper.abstract} className="fr-abstract-text" /> : undefined;
  const markdown = <FocusReadingText paperId={paperId} workId={paperId} abstract={abstract} scrollTo={at} />;
  // An offset names a place in the stored text, so that text is shown even when the PDF could be.
  if (!paper || !canReadPdf(paper) || (at != null && (stored || focusIndex.state === "loading"))) return markdown;
  return (
    <Suspense fallback={<p className="fr-status">Loading the paper...</p>}>
      <FocusPdfReader
        key={paperId}
        workId={paperId}
        paper={{ title: paper.title, doi: paper.doi, zoteroPdfKey: paper.zotero_pdf_key, zoteroPdfSynced: paper.zotero_pdf_synced }}
        paperId={stored ? paperId : null}
        abstract={abstract}
        abstractText={paper.abstract}
        fallback={markdown}
      />
    </Suspense>
  );
};
