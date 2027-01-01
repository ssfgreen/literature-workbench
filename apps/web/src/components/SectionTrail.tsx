// The section and subsection being read, pinned at the top of a paper's full text as two thin rows, and
// the outline they open: every section, folded or open to its subsections, each a tap away. It reads
// the headings from the text as it is drawn, so the stored text (FocusReading.tsx) and the text of the
// PDF (PdfPane.tsx) share it, and with it the handle that goes through the text quickly (ScrubHandle.tsx).
// The outline itself is worked out in utils/sectionOutline.ts.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { placeIn, readingMinutes, sectionOutline, type OutlineItem, type Place } from "../utils/sectionOutline";
import { scrollBox } from "../utils/scrollBox";
import { ScrubHandle } from "./ScrubHandle";
import "./sectionTrail.css";

interface Props {
  /** The element that holds the text. */
  root: React.RefObject<HTMLElement | null>;
  /** Selects the text's headings inside it. */
  headings: string;
  levelOf: (el: HTMLElement) => number;
  /** The levels say what a heading is (title, section, subsection), not only which is higher. */
  semantic?: boolean;
  /** Selects parts of a heading that are not its words (a page number, margin dots). */
  ignore?: string;
  /** The agent's passages in the text: where each starts, and the ids that start there. */
  passages?: { selector: string; ids: (el: HTMLElement) => string[]; /** What they are, and whose: "AI focus · agent draft". */ label: string };
  /** Changes when the text is drawn again. */
  drawn: unknown;
  /** A bar stuck to the top of the view that this one sits under. */
  below?: () => HTMLElement | null;
  /** A strip stuck to the top of the view that this one shares its first line with (the page number). */
  beside?: () => HTMLElement | null;
  /** The page being read, for the scrub handle: "Page 2 of 18". */
  page?: string;
}

type Item = OutlineItem & { el: HTMLElement };

/** The height the two rows are given: where reading is taken to be, whether or not both are shown. */
const ROWS = 60;
/** A heading this far below the rows is the one being read. */
const AHEAD = 30;

const words = (el: HTMLElement, ignore?: string): string => {
  if (!ignore) return el.textContent ?? "";
  const copy = el.cloneNode(true) as HTMLElement;
  copy.querySelectorAll(ignore).forEach((x) => x.remove());
  return copy.textContent ?? "";
};

const label = (it: OutlineItem) => `${it.number ? `${it.number} ` : ""}${it.title}`;
const NO_MARKS: { el: HTMLElement; label: string }[] = [];

const samePlace = (a: Place & { done: number }, b: Place & { done: number }) => a.section === b.section && a.sub === b.sub && a.done === b.done;

/** Where the sticky rows stop, measured from the top of the box that scrolls. */
const stuckAt = (el: HTMLElement | null): number => (el && getComputedStyle(el).position === "sticky" ? parseFloat(getComputedStyle(el).top) || 0 : NaN);

/** The same from the top of the window. A sticky row's place is measured inside the padding of the box that scrolls. */
const stuckIn = (box: HTMLElement, row: HTMLElement): number =>
  box.getBoundingClientRect().top + (parseFloat(getComputedStyle(box).paddingTop) || 0) + (parseFloat(getComputedStyle(row).top) || 0);

export const SectionTrail: React.FC<Props> = ({ root, headings, levelOf, semantic, ignore, passages, drawn, below, beside, page }) => {
  const anchor = useRef<HTMLDivElement>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [place, setPlace] = useState<Place & { done: number }>({ section: -1, sub: -1, done: 0 });
  const [open, setOpen] = useState(false);
  const [unfolded, setUnfolded] = useState<Set<number>>(new Set());
  const [top, setTop] = useState(0);
  const [shared, setShared] = useState(0);
  const [holds, setHolds] = useState<{ passages: number; minutes: number }[] | null>(null);
  // The heading last jumped to, until it is read past or the reader scrolls: near the paper's end it
  // cannot come up to the rows, and is still where the reader is.
  const jumped = useRef<HTMLElement | null>(null);
  const scrubbing = useRef(false);

  // The outline, from the headings as drawn. An effect, not a layout effect: the text is drawn after this
  // component, and its element is not in `root` until the whole commit is done.
  useEffect(() => {
    const el = root.current;
    if (!el) return setItems([]);
    const all = [...el.querySelectorAll<HTMLElement>(headings)];
    const outline = sectionOutline(
      all.map((h) => ({ text: words(h, ignore), level: levelOf(h) })),
      semantic
    );
    setItems((was) => {
      const now = outline.map((o) => ({ ...o, el: all[o.at] }));
      return was.length === now.length && was.every((w, i) => w.el === now[i].el && w.title === now[i].title && w.depth === now[i].depth) ? was : now;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drawn, headings, semantic, ignore]);

  const sections = useMemo(() => items.filter((i) => i.depth === 1).length, [items]);
  const worth = sections >= 2;

  // Where the rows stick: under a bar that is stuck there already, or level with the page number's strip.
  const measure = useCallback(() => {
    const bar = below?.() ?? null;
    const strip = beside?.() ?? null;
    const under = stuckAt(bar);
    const level = stuckAt(strip);
    setTop(!Number.isNaN(under) ? under + bar!.offsetHeight : !Number.isNaN(level) ? level : 0);
    setShared(!Number.isNaN(level) && Number.isNaN(under) ? Math.ceil(textWidth(strip!)) : 0);
  }, [below, beside]);

  // The place being read: the last heading of the outline above the line under the rows.
  useEffect(() => {
    measure();
    if (!worth) return;
    let frame = 0;
    const read = () => {
      frame = 0;
      const el = root.current;
      const at = anchor.current;
      if (!el || !at || !el.getClientRects().length) return;
      const from = at.getBoundingClientRect().top;
      const line = from + ROWS + AHEAD;
      // Until the text's top has gone up past the rows' place they would only cover its first lines.
      const stuck = el.getBoundingClientRect().top < from - 1;
      let last = -1;
      for (let i = 0; stuck && i < items.length; i++) {
        if (items[i].el.getBoundingClientRect().top > line) break;
        last = i;
      }
      const to = jumped.current ? items.findIndex((it) => it.el === jumped.current) : -1;
      if (to < 0 || to <= last) jumped.current = null;
      else {
        const box = scrollBox(el);
        // The box's end, or the text's own, when the page goes on below it.
        const ended = box.scrollTop + box.clientHeight >= box.scrollHeight - 2 || el.getBoundingClientRect().bottom <= box.getBoundingClientRect().bottom + 2;
        if (stuck && ended && items[to].el.getBoundingClientRect().top < box.getBoundingClientRect().bottom) last = to;
      }
      const now = placeIn(items, last < 0 ? 0 : items[last].at + 1);
      let done = 0;
      if (now.section >= 0) {
        const from = items[now.section].el.getBoundingClientRect().top;
        const next = items.find((it, i) => i > now.section && it.depth === 1);
        const to = next ? next.el.getBoundingClientRect().top : el.getBoundingClientRect().bottom;
        done = Math.round(Math.min(1, Math.max(0, (line - from) / Math.max(1, to - from))) * 100);
      }
      setPlace((was) => (samePlace(was, { ...now, done }) ? was : { ...now, done }));
    };
    const later = (e?: Event) => {
      // Scroll events do not bubble: caught on the way down, and only those of a box around the text.
      if (e?.type === "scroll" && !(e.target instanceof Node && root.current && e.target.contains(root.current))) return;
      if (!frame) frame = requestAnimationFrame(read);
    };
    const resized = () => {
      measure();
      later();
    };
    // The reader's own scrolling: the jump is over.
    const moved = () => {
      if (!scrubbing.current) jumped.current = null;
    };
    read();
    const how = { capture: true, passive: true };
    window.addEventListener("scroll", later, how);
    window.addEventListener("resize", resized);
    window.addEventListener("wheel", moved, how);
    window.addEventListener("touchmove", moved, how);
    const ro = typeof ResizeObserver !== "undefined" && root.current ? new ResizeObserver(resized) : null;
    if (root.current) ro?.observe(root.current);
    // What the strip says changes its words' width, not its own.
    const strip = beside?.() ?? null;
    const said = strip && typeof MutationObserver !== "undefined" ? new MutationObserver(measure) : null;
    if (strip) said?.observe(strip, { childList: true, characterData: true, subtree: true, attributeFilter: ["class"] });
    return () => {
      said?.disconnect();
      window.removeEventListener("scroll", later, how);
      window.removeEventListener("resize", resized);
      window.removeEventListener("wheel", moved, how);
      window.removeEventListener("touchmove", moved, how);
      ro?.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [items, worth, root, measure, beside]);

  // Open, the outline shows the section being read unfolded and the others folded.
  const show = () => {
    setUnfolded(new Set(place.section >= 0 ? [place.section] : []));
    setOpen(true);
  };
  const close = useCallback(() => setOpen(false), []);
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => {
      // While the outline is open the page's own single-key shortcuts (next paper, dim) wait.
      if (e.key !== "Escape") {
        if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key.length === 1 || e.key === "ArrowLeft" || e.key === "ArrowRight") && e.key !== " ") e.stopPropagation();
        return;
      }
      e.stopPropagation();
      close();
      anchor.current?.querySelector<HTMLElement>(".st-bar")?.focus({ preventScroll: true });
    };
    // Keys go to the outline: the place being read, or its first row.
    const list = anchor.current?.querySelector<HTMLElement>(".st-outline");
    (list?.querySelector<HTMLElement>('[aria-current="location"]') ?? list?.querySelector<HTMLElement>(".st-go"))?.focus({ preventScroll: true });
    const down = (e: PointerEvent) => {
      if (!(e.target instanceof Node) || !anchor.current?.contains(e.target)) close();
    };
    window.addEventListener("keydown", key, true);
    document.addEventListener("pointerdown", down, true);
    return () => {
      window.removeEventListener("keydown", key, true);
      document.removeEventListener("pointerdown", down, true);
    };
  }, [open, close]);

  // What each part holds, counted when the outline opens and again if the text is drawn anew under it:
  // key passages and minutes of reading.
  useEffect(() => {
    const el = root.current;
    if (!open || !el) return setHolds(null);
    const chars = items.map((it, i) => {
      const range = document.createRange();
      range.setStartBefore(it.el);
      if (items[i + 1]) range.setEndBefore(items[i + 1].el);
      else range.setEndAfter(el.lastChild ?? el);
      return range.toString().length;
    });
    const ids = items.map(() => new Set<string>());
    if (passages) {
      let i = -1;
      for (const p of el.querySelectorAll<HTMLElement>(passages.selector)) {
        // Both lists are in the text's order: move on to the last heading at or before this passage.
        while (items[i + 1] && (items[i + 1].el === p || items[i + 1].el.compareDocumentPosition(p) & Node.DOCUMENT_POSITION_FOLLOWING)) i++;
        if (i >= 0) for (const id of passages.ids(p)) ids[i].add(id);
      }
    }
    setHolds(
      items.map((it, i) => {
        // A section's count takes in its subsections.
        const parts = it.depth === 1 ? items.map((_, j) => j).filter((j) => items[j].section === i) : [i];
        const all = new Set(parts.flatMap((j) => [...ids[j]]));
        return { passages: all.size, minutes: readingMinutes(parts.reduce((n, j) => n + chars[j], 0)) };
      })
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, items, drawn]);

  const go = (i: number) => {
    const el = root.current;
    const at = anchor.current;
    if (!el || !at) return;
    const box = scrollBox(el);
    const stuck = stuckIn(box, at);
    jumped.current = items[i].el;
    const smooth = !(typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches);
    box.scrollTo({ top: box.scrollTop + items[i].el.getBoundingClientRect().top - (stuck + ROWS + 8), behavior: smooth ? "smooth" : "auto" });
    close();
    anchor.current?.querySelector<HTMLElement>(".st-bar")?.focus({ preventScroll: true });
  };

  // The scrub handle: its track starts under the rows, and it names the sections along it.
  const rowsAt = useCallback((box: HTMLElement) => {
    const from = anchor.current ? stuckIn(box, anchor.current) : box.getBoundingClientRect().top;
    return { top: from, bottom: from + ROWS };
  }, []);
  const marks = useMemo(() => items.filter((it) => it.depth === 1).map((it) => ({ el: it.el, label: label(it) })), [items]);
  const scrubbed = (at: number | null) => {
    scrubbing.current = at !== null;
    // All the way down is the last part, though its heading cannot come up to the rows.
    if (at !== null) jumped.current = at >= 1 && items.length ? items[items.length - 1].el : null;
  };

  // With too few sections to follow, the place is not kept up.
  const section = worth && place.section >= 0 ? items[place.section] : null;
  const sub = worth && place.sub >= 0 ? items[place.sub] : null;
  const hasSubs = (i: number) => items.some((x) => x.depth === 2 && x.section === i);
  const allOpen = items.every((it, i) => it.depth !== 1 || !hasSubs(i) || unfolded.has(i));

  return (
    <>
    <ScrubHandle
      root={root}
      sections={worth ? marks : NO_MARKS}
      title={section ? label(section) : worth ? "Start" : page ?? "Full text"}
      sub={sub ? label(sub) : undefined}
      page={worth ? page : undefined}
      rows={rowsAt}
      away={open}
      onScrub={scrubbed}
    />
    <div className={`st-anchor ${section || open ? "is-on" : ""}`} ref={anchor} style={{ top }}>
      {(section || open) && (
        <button
          type="button"
          className="st-bar"
          aria-expanded={open}
          aria-haspopup="dialog"
          aria-label={`${section ? `You are in ${label(section)}${sub ? `, ${label(sub)}` : ""}. ` : ""}${open ? "Close the sections" : "Show all sections"}`}
          onClick={() => (open ? close() : show())}
        >
          <span className="st-row" style={shared ? { paddingRight: shared + 22 } : undefined}>
            <span className="st-n">{section?.number}</span>
            <span className="st-t">{section?.title ?? "Sections"}</span>
            <span className="st-chev" aria-hidden="true">
              {open ? "▴" : "▾"}
            </span>
          </span>
          {sub && (
            <span className="st-row st-sub">
              <span className="st-n">{sub.number}</span>
              <span className="st-t">{sub.title}</span>
            </span>
          )}
          <span className="st-done" aria-hidden="true">
            <i style={{ width: `${place.done}%` }} />
          </span>
        </button>
      )}
      {open && (
        <div className="st-outline" role="dialog" aria-label="Sections of this paper">
          <div className="st-outline-head">
            <span>Sections</span>
            {passages && <span className="st-key">● {passages.label}</span>}
            <button
              type="button"
              className="st-fold"
              onClick={() => setUnfolded(allOpen ? new Set() : new Set(items.map((_, i) => i).filter((i) => items[i].depth === 1)))}
            >
              {allOpen ? "Fold all" : "Unfold all"}
            </button>
          </div>
          <ul className="st-list">
            {items.map((it, i) => {
              if (it.depth === 2 && !unfolded.has(it.section)) return null;
              const here = it.depth === 1 ? place.section === i && place.sub < 0 : place.sub === i;
              const within = it.depth === 1 && place.section === i;
              const h = holds?.[i];
              return (
                <li key={i} className={`st-item ${it.depth === 2 ? "st-item-sub" : ""} ${within ? "is-within" : ""} ${here ? "is-here" : ""}`}>
                  <button type="button" className="st-go" aria-current={here ? "location" : undefined} onClick={() => go(i)}>
                    <span className="st-n">{it.number}</span>
                    <span className="st-t">{it.title}</span>
                    {here && <span className="st-here">here</span>}
                    {h && h.passages > 0 && (
                      <span className="st-count" title={`${h.passages}: ${passages?.label ?? ""}`}>
                        <span aria-hidden="true">● </span>
                        {h.passages}
                        <span className="st-sr"> {passages?.label}</span>
                      </span>
                    )}
                    {h && it.depth === 1 && <span className="st-min">{h.minutes} min</span>}
                  </button>
                  {it.depth === 1 &&
                    (hasSubs(i) ? (
                      <button
                        type="button"
                        className="st-toggle"
                        aria-expanded={unfolded.has(i)}
                        aria-label={`${unfolded.has(i) ? "Fold" : "Unfold"} ${label(it)}`}
                        onClick={() =>
                          setUnfolded((was) => {
                            const now = new Set(was);
                            if (!now.delete(i)) now.add(i);
                            return now;
                          })
                        }
                      >
                        {unfolded.has(i) ? "▾" : "▸"}
                      </button>
                    ) : (
                      <span className="st-toggle" aria-hidden="true" />
                    ))}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
    </>
  );
};

/** The width of a strip's words, which are set at its right. */
function textWidth(el: HTMLElement): number {
  const range = document.createRange();
  range.selectNodeContents(el);
  return range.getBoundingClientRect().width;
}
