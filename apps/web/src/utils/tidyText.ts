import { decodeTextMarkup } from "@lit-workbench/core/textMarkup";
import type { GraphPayload, PaperNode } from "../types";

// Abstracts and titles stored before the pipeline decoded markup can still hold MathJax codes
// ($\unicode{x2013}$), LaTeX symbols or HTML entities. They are decoded once, as the data arrives.

function tidyNode(n: PaperNode): PaperNode {
  const title = decodeTextMarkup(n.title);
  const abstract = n.abstract ? decodeTextMarkup(n.abstract) : n.abstract;
  return title === n.title && abstract === n.abstract ? n : { ...n, title, abstract };
}

export function tidyPayload<T extends GraphPayload | null>(p: T): T {
  if (!p || !Array.isArray(p.nodes)) return p;
  let changed = false;
  const nodes = p.nodes.map((n) => {
    const t = tidyNode(n);
    if (t !== n) changed = true;
    return t;
  });
  return changed ? { ...p, nodes } : p;
}
