// Fading text by painting it, not by putting it in styled spans, so that an iPhone or iPad can still
// select it (CSS Custom Highlight API). The colours are in components/fadedText.css, and learn.css
// says why by .learn-key.
import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

const BODY = "reader-faded";
const HEADING = "reader-faded-heading";

/** The painted ranges of every reader on the page, under the name the CSS colours; undefined where unsupported. */
function painted(name: string): Highlight | undefined {
  if (typeof Highlight === "undefined" || !("highlights" in CSS)) return undefined;
  let all = CSS.highlights.get(name);
  if (!all) CSS.highlights.set(name, (all = new Highlight()));
  return all;
}

interface Faded {
  node: Text;
  length: number;
  range: Range;
  to: Highlight;
}

/**
 * Fades the text of the `blocks` under `root` while `on`, but for what is in `except` (the passages, the
 * owner's own highlights). Both are selectors. Looks again after every render, and repaints only when the pieces of text have changed.
 */
export function useFadedText(root: RefObject<HTMLElement | null>, blocks: string, except: string, on: boolean): void {
  const now = useRef<Faded[]>([]);
  const clear = () => {
    for (const f of now.current) f.to.delete(f.range);
    now.current = [];
  };
  useLayoutEffect(() => {
    const body = painted(BODY);
    const heading = painted(HEADING);
    if (!body || !heading) return;
    const found: Array<{ node: Text; to: Highlight }> = [];
    if (on && root.current)
      for (const el of root.current.querySelectorAll(blocks)) {
        const to = el.closest(".learn-text-h") ? heading : body;
        const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode() as Text | null; n; n = walk.nextNode() as Text | null)
          if (n.length && !n.parentElement?.closest(except)) found.push({ node: n, to });
      }
    const was = now.current;
    if (was.length === found.length && found.every((f, i) => f.node === was[i].node && f.node.length === was[i].length && !was[i].range.collapsed && f.to === was[i].to)) return;
    clear();
    now.current = found.map(({ node, to }) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      to.add(range);
      return { node, length: node.length, range, to };
    });
  });
  useEffect(() => clear, []);
}
