// The ids one paper's full text highlights may be kept under. A project's entry id can differ from the
// catalogue's id of the paper, and highlights made in a project's Read view or focus mode are kept under
// the entry's. Whichever way the paper is opened, all of its highlights are wanted.
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import type { PaperNode } from "../types.ts";
import { loadProjectIndex, loadProjectSeed } from "./projectLoad.ts";
import { resolveEntries } from "./projectMatch.ts";
import type { ProjectSeed } from "./projectTypes.ts";

/** Pure: `work` first, then the catalogue's id of its paper, then that paper's entries in the reading lists. */
export function worksOfPaper(work: string, seeds: readonly ProjectSeed[], nodes: readonly PaperNode[]): string[] {
  const known = new Set(nodes.map((n) => n.id));
  // Entry ids are a project's own: one that two projects give to different papers says nothing about either.
  const papers = new Map<string, Set<string>>();
  for (const seed of seeds)
    for (const [entry, link] of resolveEntries(seed, nodes)) papers.set(entry, (papers.get(entry) ?? new Set()).add(link.node.id));
  const only = (entry: string) => (papers.get(entry)?.size === 1 ? [...papers.get(entry)!][0] : undefined);
  const paper = known.has(work) ? work : only(work);
  if (!paper) return [work];
  const out = new Set([work, paper]);
  // An entry id that is another paper's catalogue id holds that paper's highlights.
  for (const entry of papers.keys()) if (only(entry) === paper && !known.has(entry)) out.add(entry);
  return [...out];
}

/** Every work in the catalogue, for `usePaperWorks` (provided by App). */
export const CatalogueContext = createContext<readonly PaperNode[]>([]);

/** All the ids `work`'s paper goes by; only `work` itself until the reading lists are read. */
export function usePaperWorks(work: string | null): string[] {
  const nodes = useContext(CatalogueContext);
  const [seeds, setSeeds] = useState<readonly ProjectSeed[] | null>(null);
  const wanted = !!work && nodes.length > 0;
  useEffect(() => {
    if (!wanted || seeds) return;
    let live = true;
    void (async () => {
      const index = (await loadProjectIndex()) ?? [];
      const got = await Promise.all(index.map((item) => loadProjectSeed(item).catch(() => null)));
      if (live) setSeeds(got.filter((s): s is ProjectSeed => Array.isArray(s?.entries)));
    })();
    return () => {
      live = false;
    };
  }, [wanted, seeds]);
  const key = useMemo(() => (!work ? "" : wanted && seeds ? worksOfPaper(work, seeds, nodes).join("\n") : work), [work, wanted, seeds, nodes]);
  return useMemo(() => (key ? key.split("\n") : []), [key]);
}
