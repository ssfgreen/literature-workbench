// A handle at the right edge of a paper's full text, to go through it quickly: it comes up while the text
// scrolls and fades when that stops. Dragged, it takes the text with it, with the name of the section
// and the page beside it and every section's name along the edge. SectionTrail.tsx draws it, and knows
// the sections. It is for a pointer only: the outline SectionTrail opens is the way to them by keyboard
// and screen reader, so it is hidden from those.
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { scrollBox } from "../utils/scrollBox";
import { cancelReveal } from "../utils/revealMark";
import { spreadMarks } from "../utils/scrubMarks";
import "./scrubHandle.css";

interface Props {
  /** The element that holds the text. */
  root: React.RefObject<HTMLElement | null>;
  sections: { el: HTMLElement; label: string }[];
  /** Where the reading is: the section, its subsection and the page. */
  title: string;
  sub?: string;
  page?: string;
  /** Where the rows pinned over the text start and end, from the top of the window. */
  rows: (box: HTMLElement) => { top: number; bottom: number };
  /** Something is open over the text. */
  away: boolean;
  /** Called as the text is dragged, with how far through it that is (0 to 1), and with null on letting go. */
  onScrub: (at: number | null) => void;
}

/** How long the handle stays once the scrolling has stopped. */
const IDLE = 1600;
/** The handle's height (scrubHandle.css), and the space between it and the ends of its track. */
const GRIP = 48;
const SPACE = 6;
/** Left free at the box's edge, for a phone's own scroll bar. */
const EDGE = 9;
/** A text shorter than this many screens is scrolled through soon enough without. */
const SCREENS = 2;
const NAME_GAP = 27;
/** A section's name this near the handle would be under what the handle says. */
const NEAR = 40;
/** A finger that moves less than this has tapped the handle, not dragged it. */
const SLOP = 4;

interface Measured {
  box: HTMLElement;
  /** How far the box is scrolled with the text's start under the rows, and with its end at the bottom. */
  from: number;
  to: number;
  /** The handle's track: where its top is, how long it is for the handle's middle, and its right edge. */
  top: number;
  length: number;
  right: number;
  rowsEnd: number;
}

const clamp = (n: number, low: number, high: number) => Math.min(high, Math.max(low, n));

/** Words in the text are selected: the handle stays out of the way of the selection's own handles. */
const selecting = (el: HTMLElement) => {
  const s = window.getSelection();
  return !!s && !s.isCollapsed && !!s.anchorNode && el.contains(s.anchorNode);
};

export const ScrubHandle: React.FC<Props> = ({ root, sections, title, sub, page, rows, away, onScrub }) => {
  const wrap = useRef<HTMLDivElement>(null);
  const grip = useRef<HTMLDivElement>(null);
  const bubble = useRef<HTMLDivElement>(null);
  const names = useRef<HTMLDivElement>(null);
  const [on, setOn] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [places, setPlaces] = useState<(number | null)[]>([]);
  // The drag: where on the handle it was taken, where the pointer is, and whether it has moved.
  const drag = useRef<{ id: number; grab: number; startY: number; y: number; moved: boolean } | null>(null);
  const idle = useRef(0);
  const frame = useRef(0);

  const measure = useCallback((): Measured | null => {
    const el = root.current;
    if (!el || !el.getClientRects().length) return null;
    const box = scrollBox(el);
    const b = box.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const pinned = rows(box);
    const end = Math.min(b.top + box.clientTop + box.clientHeight, window.innerHeight);
    const view = end - pinned.top;
    const from = Math.max(0, box.scrollTop + r.top - pinned.top);
    const to = Math.min(box.scrollHeight - box.clientHeight, box.scrollTop + r.bottom - end);
    if (view < GRIP * 4 || to - from < view * (SCREENS - 1)) return null;
    const top = pinned.bottom + SPACE;
    return { box, from, to, top, length: end - SPACE - GRIP - top, right: b.left + box.clientLeft + box.clientWidth - EDGE, rowsEnd: pinned.bottom };
  }, [root, rows]);

  /** Draws the handle `y` px down its track. Not through React: it moves with every scroll. */
  const put = useCallback((m: Measured, y: number) => {
    const w = wrap.current;
    if (!w) return;
    w.style.top = `${m.top + GRIP / 2}px`;
    w.style.left = `${m.right}px`;
    for (const el of [grip.current, bubble.current]) if (el) el.style.transform = `translateY(calc(${y}px - 50%))`;
    for (const el of names.current?.children ?? []) el.classList.toggle("is-under", Math.abs(Number((el as HTMLElement).dataset.y) - y) < NEAR);
  }, []);

  const follow = useCallback(() => {
    const m = measure();
    if (m) put(m, clamp((m.box.scrollTop - m.from) / (m.to - m.from), 0, 1) * m.length);
    return m;
  }, [measure, put]);

  const rest = useCallback(() => {
    clearTimeout(idle.current);
    idle.current = window.setTimeout(() => !drag.current && setOn(false), IDLE);
  }, []);

  // It comes up as the text scrolls.
  useEffect(() => {
    let next = 0;
    const scrolled = (e: Event) => {
      const el = root.current;
      // Scroll events do not bubble: caught on the way down, and only those of a box around the text.
      if (next || drag.current || !el || !(e.target instanceof Node) || !e.target.contains(el)) return;
      next = requestAnimationFrame(() => {
        next = 0;
        if (drag.current) return;
        const m = follow();
        const r = el.getBoundingClientRect();
        const middle = m ? m.top + m.length / 2 : 0;
        // Not over what is above and below the text on the same page (its title, the notes on it).
        if (!m || r.top > middle || r.bottom < middle || selecting(el)) return setOn(false);
        setOn(true);
        rest();
      });
    };
    const selected = () => {
      if (!drag.current && root.current && selecting(root.current)) setOn(false);
    };
    const how = { capture: true, passive: true };
    window.addEventListener("scroll", scrolled, how);
    document.addEventListener("selectionchange", selected);
    return () => {
      window.removeEventListener("scroll", scrolled, how);
      document.removeEventListener("selectionchange", selected);
      cancelAnimationFrame(next);
      clearTimeout(idle.current);
    };
  }, [root, follow, rest]);

  // The sections' names, along the track where the handle has to be to bring each under the rows. Again
  // when the text's height changes under the drag (more of a PDF is read, a figure is drawn).
  useLayoutEffect(() => {
    const el = root.current;
    if (!dragging || !el) return;
    const place = () => {
      const m = measure();
      if (!m) return;
      const at = sections.map((s) => clamp((m.box.scrollTop + s.el.getBoundingClientRect().top - m.rowsEnd - 8 - m.from) / (m.to - m.from), 0, 1) * m.length);
      const now = spreadMarks(at, NAME_GAP, m.length);
      setPlaces((was) => (was.length === now.length && was.every((y, i) => y === now[i]) ? was : now));
    };
    place();
    const ro = new ResizeObserver(place);
    ro.observe(el);
    return () => ro.disconnect();
  }, [dragging, sections, measure, root]);

  const yOf = (m: Measured) => clamp(drag.current!.y - drag.current!.grab - m.top - GRIP / 2, 0, m.length);

  // What is beside the handle is drawn when the drag starts and when the names move: put it in its place.
  useLayoutEffect(() => {
    const m = dragging && drag.current ? measure() : null;
    if (m) put(m, yOf(m));
  }, [dragging, places, measure, put]);

  /** Takes the text to where the handle is. At most once a frame, however often the pointer reports. */
  const scrub = () => {
    frame.current = 0;
    const m = drag.current && measure();
    if (!m) return;
    const y = yOf(m);
    put(m, y);
    m.box.scrollTo({ top: m.from + (y / m.length) * (m.to - m.from), behavior: "instant" });
    onScrub(y / m.length);
  };

  const down = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || drag.current) return;
    // No selection starts from here, and the text's own fields keep the focus.
    e.preventDefault();
    const r = grip.current!.getBoundingClientRect();
    drag.current = { id: e.pointerId, grab: e.clientY - (r.top + r.height / 2), startY: e.clientY, y: e.clientY, moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
    clearTimeout(idle.current);
  };
  const move = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    d.y = e.clientY;
    if (!d.moved) {
      if (Math.abs(d.y - d.startY) < SLOP) return;
      d.moved = true;
      // The reader is going elsewhere than the highlight the text was opened at.
      cancelReveal();
      setDragging(true);
    }
    if (!frame.current) frame.current = requestAnimationFrame(scrub);
  };
  const up = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    if (frame.current) {
      cancelAnimationFrame(frame.current);
      scrub();
    }
    drag.current = null;
    setDragging(false);
    onScrub(null);
    // Only tapped: it was in the way of the words under it.
    if (d.moved) rest();
    else setOn(false);
  };
  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  return (
    <div className={`sh ${on && !away ? "is-on" : ""} ${dragging ? "is-dragging" : ""}`} ref={wrap} aria-hidden="true">
      {dragging && (
        <div ref={names}>
          {sections.map((s, i) => {
            const y = places[i];
            return y == null ? null : (
              <span key={i} className="sh-name" data-y={y} style={{ top: y }}>
                {s.label}
              </span>
            );
          })}
        </div>
      )}
      {dragging && (
        <div className="sh-bubble" ref={bubble}>
          <b>{title}</b>
          {(sub || page) && (
            <span>
              {sub && <i>{sub}</i>}
              {page && <em>{page}</em>}
            </span>
          )}
        </div>
      )}
      <div
        className="sh-grip"
        ref={grip}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        onLostPointerCapture={up}
        onPointerEnter={() => clearTimeout(idle.current)}
        onPointerLeave={rest}
      >
        <svg viewBox="0 0 16 24" width="16" height="24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3.5 8.5 8 4l4.5 4.5M3.5 15.5 8 20l4.5-4.5" />
        </svg>
      </div>
    </div>
  );
};
