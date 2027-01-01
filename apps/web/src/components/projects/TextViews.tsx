// A work's abstract, full text, and figures and tables: the tabs that choose between them, the small copies
// of them that stay pinned while reading, and the place in the text, which is there to come back to.
// Shared by the Read view (ProjectReader.tsx) and focus mode (FocusFrame.tsx).
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { scrollBox } from "../../utils/scrollBox";

export type TextView = "abstract" | "text" | "figures";

const NAMES: Record<TextView, string> = { abstract: "Abstract", text: "Full text", figures: "Figures and tables" };
const FIGURES_TITLE = "Every figure and table in the paper. Tap one to zoom in";

interface TabsProps {
  shown: TextView;
  onShow: (view: TextView) => void;
  /** The figures and tables are pictures of the PDF's own; without one there is only the text. */
  withFigures: boolean;
}

/** The tabs above the text. Over an abstract they stay in view themselves; over the text, `TextHops` do. */
export const TextTabs: React.FC<TabsProps & { headRef: (el: HTMLElement | null) => void; className?: string; textTitle?: string }> = ({ shown, onShow, withFigures, headRef, className = "", textTitle }) => (
  <div ref={headRef} className={`proj-texthead ${shown === "abstract" ? "is-pinned" : ""} ${className}`} role="group" aria-label="Show the abstract, the full text or the figures">
    {(["abstract", "text", "figures"] as const).map((v) =>
      v === "figures" && !withFigures ? null : (
        <button key={v} type="button" className="proj-texttab" aria-pressed={shown === v} onClick={() => onShow(v)} title={v === "figures" ? FIGURES_TITLE : v === "text" ? textTitle : undefined}>
          {NAMES[v]}
        </button>
      )
    )}
  </div>
);

/** The way to the other two, in the thin row that is pinned while reading: where you are is not repeated. */
export const TextHops: React.FC<TabsProps & { /** Not needed yet: only the room for them is kept, where they would otherwise move the text on coming. */ off?: boolean }> = ({ shown, onShow, withFigures, off }) => (
  <span className={`proj-texthops ${off ? "is-off" : ""}`} role="group" aria-label="Go to the abstract, the full text or the figures">
    {(["abstract", "text", "figures"] as const).map((v) =>
      v === shown || (v === "figures" && !withFigures) ? null : (
        <button key={v} type="button" className="proj-texthop" onClick={() => onShow(v)} aria-label={NAMES[v]} title={v === "figures" ? FIGURES_TITLE : NAMES[v]}>
          {v === "figures" ? "Figures" : v === "text" ? "Text" : "Abstract"}
        </button>
      )
    )}
  </span>
);

/** What scrolls the text: the pane around it and, on a wide screen, a box of its own inside that. */
const scrollers = (kept: HTMLElement): HTMLElement[] => [...new Set([scrollBox(kept), scrollBox(kept.querySelector<HTMLElement>(".learn-pdf-scroll") ?? kept)])];

/**
 * Going between the views of one work. Once opened, its text stays on the page, hidden, while the abstract
 * is shown (`open`; put it in an element with `keptRef`), so coming back is at once and to the same line.
 * `headGone` is true once the tabs (`headRef`) have scrolled away.
 */
export function useTextViews(id: string | undefined, shown: TextView, setShown: (view: TextView) => void) {
  const [openedFor, setOpenedFor] = useState<string | undefined>();
  useEffect(() => {
    if (shown !== "abstract") setOpenedFor(id);
  }, [shown, id]);

  const keptRef = useRef<HTMLDivElement>(null);
  const [head, headRef] = useState<HTMLElement | null>(null);
  const [headGone, setHeadGone] = useState(false);
  useEffect(() => {
    setHeadGone(false);
    if (!head || typeof IntersectionObserver === "undefined") return;
    const seen = new IntersectionObserver((all) => setHeadGone(!all[all.length - 1].isIntersecting));
    seen.observe(head);
    return () => seen.disconnect();
  }, [head]);

  const was = useRef({ id, shown });
  const left = useRef<{ view: TextView; at: Array<{ box: HTMLElement; top: number }> } | null>(null);
  const show = useCallback(
    (next: TextView) => {
      // Read before the change: hidden, the text has no place.
      const kept = keptRef.current;
      if (next === "abstract" && shown !== "abstract" && kept) {
        // What is open over the text (a passage's pop-up, the colours for the words selected) is drawn
        // outside it, and would stay over the abstract: as a press elsewhere does, this closes it.
        document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
        const selected = window.getSelection();
        if (selected?.anchorNode && kept.contains(selected.anchorNode)) selected.removeAllRanges();
        left.current = { view: shown, at: scrollers(kept).map((box) => ({ box, top: box.scrollTop })) };
      }
      setShown(next);
    },
    [shown, setShown]
  );
  useLayoutEffect(() => {
    const before = was.current;
    was.current = { id, shown };
    if (before.id !== id) left.current = null;
    if (before.id !== id || before.shown === shown) return;
    if (shown === "abstract") {
      // The abstract from its start, with the tabs over it; no move when they are in view already.
      const kept = keptRef.current;
      if (!head || !kept) return;
      const box = scrollBox(kept);
      // (On a phone focus mode has the tabs outside the pane.)
      box.scrollTop += Math.min(0, box.contains(head) ? topOf(head) - box.getBoundingClientRect().top : -box.scrollTop);
    } else if (before.shown === "abstract" && left.current?.view === shown) for (const { box, top } of left.current.at) box.scrollTop = top;
  }, [id, shown, head]);

  return { show, headRef, headGone, keptRef, open: shown !== "abstract" || (!!id && openedFor === id) };
}

/** Where a pinned row would be if it were not pinned. */
function topOf(el: HTMLElement): number {
  const was = el.style.position;
  el.style.position = "static";
  const top = el.getBoundingClientRect().top;
  el.style.position = was;
  return top;
}
