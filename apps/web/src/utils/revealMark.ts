// Going from a highlight in a paper's note to its passage. The text may still be loading (a PDF's pages
// come in one after the other), so the highlight is looked for until it is drawn, then brought to the
// middle of the screen and lit up for a moment. RevealStatus.tsx says so when that takes a while or fails.

export type RevealState = { id: string; state: "looking" | "missing" } | null;

const LOOK_FOR_MS = 30000;
const SETTLE_MS = 1500;
const LIT_MS = 2600;
const MISSING_MS = 6000;

let state: RevealState = null;
const listeners = new Set<() => void>();
const set = (next: RevealState) => {
  state = next;
  listeners.forEach((l) => l());
};
export const revealState = (): RevealState => state;
export function onReveal(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** The pieces a highlight is drawn in, where they can be seen: not in a hidden view, nor behind focus mode. */
export function drawnMark(id: string): HTMLElement[] {
  const at = CSS.escape(id);
  return [...document.querySelectorAll<HTMLElement>(`[data-ah~="${at}"], [data-marks~="${at}"]`)].filter((el) => el.getClientRects().length > 0 && !el.closest("[inert]"));
}

let stop: (() => void) | null = null;

/** Stop looking: the work it was asked for is no longer the one shown. */
export const cancelReveal = (): void => stop?.();

/** Bring highlight `id` into view once it is drawn. A later call, or the reader scrolling away, ends an earlier one. */
export function revealMark(id: string): void {
  stop?.();
  let timer = 0;
  let found = 0;
  const began = Date.now();
  const end = () => {
    window.clearTimeout(timer);
    for (const e of ["wheel", "touchmove", "keydown"]) window.removeEventListener(e, end, true);
    if (stop === end) stop = null;
    if (state?.id === id && state.state === "looking") set(null);
  };
  stop = end;
  const look = () => {
    const [el, ...rest] = drawnMark(id);
    if (!el) {
      if (Date.now() - began > LOOK_FOR_MS) {
        end();
        set({ id, state: "missing" });
        window.setTimeout(() => state?.id === id && state.state === "missing" && set(null), MISSING_MS);
        return;
      }
      if (state?.id !== id) set({ id, state: "looking" });
      timer = window.setTimeout(look, 120);
      return;
    }
    const r = el.getBoundingClientRect();
    if (!found) {
      found = Date.now();
      if (state) set(null);
      el.scrollIntoView({ block: "center", behavior: "auto" });
      for (const piece of [el, ...rest]) {
        piece.classList.add("mark-arrived");
        window.setTimeout(() => piece.classList.remove("mark-arrived"), LIT_MS);
      }
    } else if (r.top < 60 || r.bottom > window.innerHeight - 20) el.scrollIntoView({ block: "center", behavior: "auto" });
    // What is above it may still be taking its place (pages read, figures drawn): hold it there a moment.
    if (Date.now() - found < SETTLE_MS) timer = window.setTimeout(look, 150);
    else end();
  };
  for (const e of ["wheel", "touchmove", "keydown"]) window.addEventListener(e, end, { capture: true, passive: true });
  // After the page's own scroll to its top, and the change of view this may have asked for.
  timer = window.setTimeout(look, 80);
}
