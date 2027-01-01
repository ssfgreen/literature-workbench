// Going from a highlight in a paper's note to its passage. The text may still be loading (a PDF's pages
// come in one after the other), so the highlight is looked for until it is drawn, then brought to the
// middle of the screen and lit up for a moment. RevealStatus.tsx says so when that takes a while or fails.

import { passagesIn } from "./findPassage.ts";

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

/** A highlight made in Zotero is not drawn in the text here: its words are looked for instead. */
const ZOTERO = /^zotero:([\w-]+\/[\w-]+)$/;
/** The mark id (&mark=) that stands for a Zotero highlight, from its `<attachment>/<key>`. */
export const zoteroMarkId = (ref: string): string => `zotero:${ref}`;
interface Passage {
  quote: string;
  page: number | null;
}
const passages = new Map<string, Passage>();
/** Keeps a Zotero highlight's words, so that going to it does not have to ask for them. */
export const rememberPassage = (markId: string, passage: Passage): void => void passages.set(markId, passage);

async function loadPassage(markId: string, paperId: string): Promise<void> {
  const key = ZOTERO.exec(markId)?.[1].split("/")[1];
  try {
    const res = await fetch(`/api/annotations?paper_id=${encodeURIComponent(paperId)}`);
    const body = (await res.json()) as { annotations?: Array<{ key: string; text: string | null; page_index: number | null }> };
    const a = body.annotations?.find((x) => x.key === key);
    if (a?.text) passages.set(markId, { quote: a.text, page: a.page_index === null ? null : a.page_index + 1 });
  } catch {
    // Not found in time is said below, as for any other highlight.
  }
}

/** The full text's own container: a passage is not looked for in the page around it. */
const TEXT = ".fr-page-shell .learn-text, .fr-page-shell .fr-text";

/** How long a match on another page than the highlight's own is held back: its page may not be drawn yet. */
const OTHER_PAGE_MS = 8000;

/**
 * Where a Zotero highlight's words are in the text shown, on its own page where more than one has them.
 * `settle`: take the nearest page's when its own has none.
 */
function passageRange({ quote, page }: Passage, settle: boolean): Range | null {
  const nodes: Text[] = [];
  const starts: number[] = [];
  // A page is an element around its text, or a line before it.
  const pages: Array<{ page: number; from: number }> = [];
  let text = "";
  for (const root of document.querySelectorAll<HTMLElement>(TEXT)) {
    if (!root.getClientRects().length || root.parentElement?.closest(TEXT)) continue;
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    while (walk.nextNode()) {
      if (walk.currentNode instanceof Element) {
        const at = Number((walk.currentNode as HTMLElement).dataset?.page);
        if (at) pages.push({ page: at, from: text.length });
        continue;
      }
      nodes.push(walk.currentNode as Text);
      starts.push(text.length);
      text += (walk.currentNode as Text).data;
    }
  }
  const nodeAt = (offset: number) => {
    let lo = 0;
    for (let hi = starts.length - 1; lo < hi; ) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const found = passagesIn(text, quote);
  if (!found.length) return null;
  // What stands before the first page is the abstract, which is on the first.
  const pageOf = (offset: number) => pages.filter((p) => p.from <= offset).pop()?.page ?? 1;
  const off = (f: { from: number }) => (page === null || !pages.length ? 0 : Math.abs(pageOf(f.from) - page));
  const best = found.reduce((a, b) => (off(b) < off(a) ? b : a));
  if (off(best) && !settle) return null;
  const range = document.createRange();
  const a = nodeAt(best.from);
  const b = nodeAt(best.to - 1);
  range.setStart(nodes[a], best.from - starts[a]);
  range.setEnd(nodes[b], best.to - starts[b]);
  return range;
}

/** To the middle of the screen; a passage inside a long paragraph by its own first line. */
function centre(el: HTMLElement | Range): void {
  if (!(el instanceof Range)) return el.scrollIntoView({ block: "center", behavior: "auto" });
  const at = el.startContainer.parentElement;
  at?.scrollIntoView({ block: "center", behavior: "auto" });
  let box = at?.parentElement;
  while (box && !(box.scrollHeight > box.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
  box?.scrollBy(0, el.getClientRects()[0].top - window.innerHeight / 2);
}

/** Lights up a passage that has no element of its own. */
function lightRange(range: Range): void {
  const registry = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
  const Make = (window as unknown as { Highlight?: new (r: Range) => unknown }).Highlight;
  if (registry && Make) registry.set("passage-arrived", new Make(range));
  else {
    const block = range.startContainer.parentElement;
    block?.classList.add("mark-arrived");
    window.setTimeout(() => block?.classList.remove("mark-arrived"), LIT_MS);
  }
}

let stop: (() => void) | null = null;

/** Stop looking: the work it was asked for is no longer the one shown. */
export const cancelReveal = (): void => stop?.();

/**
 * Bring highlight `id` into view once it is drawn. A later call, or the reader scrolling away, ends an
 * earlier one. `paperId` is needed for a Zotero highlight opened from its address, to read its words.
 */
export function revealMark(id: string, paperId?: string): void {
  stop?.();
  const zotero = ZOTERO.test(id);
  if (zotero && paperId && !passages.has(id)) void loadPassage(id, paperId);
  let range: Range | null = null;
  const passage = (): Range | null => {
    if (range?.startContainer.isConnected && range.getClientRects().length) return range;
    const p = passages.get(id);
    return (range = p ? passageRange(p, Date.now() - began > OTHER_PAGE_MS) : null);
  };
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
    const [el, ...rest]: Array<HTMLElement | Range> = zotero ? [passage()].filter((r) => r !== null) : drawnMark(id);
    if (!el) {
      if (Date.now() - began > LOOK_FOR_MS) {
        end();
        set({ id, state: "missing" });
        window.setTimeout(() => state?.id === id && state.state === "missing" && set(null), MISSING_MS);
        return;
      }
      if (state?.id !== id) set({ id, state: "looking" });
      // Reading the whole text for words takes longer than asking for an element.
      timer = window.setTimeout(look, zotero ? 400 : 120);
      return;
    }
    const r = el.getBoundingClientRect();
    if (!found) {
      found = Date.now();
      if (state) set(null);
      centre(el);
      if (el instanceof Range) lightRange(el);
      for (const piece of [el, ...rest]) {
        if (piece instanceof Range) continue;
        piece.classList.add("mark-arrived");
        window.setTimeout(() => piece.classList.remove("mark-arrived"), LIT_MS);
      }
    } else if (r.top < 60 || r.bottom > window.innerHeight - 20) centre(el);
    // What is above it may still be taking its place (pages read, figures drawn): hold it there a moment.
    if (Date.now() - found < SETTLE_MS) timer = window.setTimeout(look, 150);
    else end();
  };
  for (const e of ["wheel", "touchmove", "keydown"]) window.addEventListener(e, end, { capture: true, passive: true });
  // After the page's own scroll to its top, and the change of view this may have asked for.
  timer = window.setTimeout(look, 80);
}
