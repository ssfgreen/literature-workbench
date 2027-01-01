// The paper behind a reading list's own id of a work. A project's entry id can differ from the
// catalogue's id of the paper, and the owner's marks on a full text are kept under the entry's
// (ProjectReader, FocusFrame), so an id the catalogue does not know is looked up in the reading lists.
import { useEffect, useMemo, useState } from "react";
import type { PaperNode } from "../../types.ts";
import { shortAuthors } from "../../utils/feedModel.ts";
import { loadProjectIndex, loadProjectSeed } from "../../utils/projectLoad.ts";
import { resolveEntries } from "../../utils/projectMatch.ts";
import type { ProjectSeed } from "../../utils/projectTypes.ts";

export interface EntryPaper {
  /** The catalogue's id where the work is in it, else the entry's own. */
  paper_id: string;
  paper_label: string;
  paper_title: string;
}

/** Pure: what each unknown id stands for, from the reading lists. Ids found in none are left out. */
export function entryPapers(ids: Iterable<string>, seeds: readonly ProjectSeed[], nodes: readonly PaperNode[]): Map<string, EntryPaper> {
  const wanted = new Set(ids);
  const out = new Map<string, EntryPaper>();
  for (const seed of seeds) {
    if (!seed.entries.some((e) => wanted.has(e.id) && !out.has(e.id))) continue;
    const links = resolveEntries(seed, nodes);
    for (const e of seed.entries) {
      const known = out.get(e.id);
      if (!wanted.has(e.id) || (known && known.paper_id !== e.id)) continue;
      out.set(e.id, { paper_id: links.get(e.id)?.node.id ?? e.id, paper_label: `${shortAuthors(e.authors)} ${e.year ?? ""}`.trim(), paper_title: e.title });
    }
  }
  return out;
}

const NONE: ReadonlyMap<string, EntryPaper> = new Map();

/** The papers behind those of `ids` the catalogue does not know. The reading lists are read only when there are some. */
export function useEntryPapers(ids: readonly string[], nodes: ReadonlyMap<string, PaperNode>): ReadonlyMap<string, EntryPaper> {
  return useEntryPapersLoad(ids, nodes).papers;
}

/** As useEntryPapers, with whether the reading lists are still being read. */
export function useEntryPapersLoad(ids: readonly string[], nodes: ReadonlyMap<string, PaperNode>): { papers: ReadonlyMap<string, EntryPaper>; loading: boolean } {
  const [seeds, setSeeds] = useState<readonly ProjectSeed[] | null>(null);
  const unknown = nodes.size ? [...new Set(ids)].filter((id) => !nodes.has(id)).join("\n") : "";
  useEffect(() => {
    if (!unknown || seeds) return;
    let live = true;
    void (async () => {
      const index = (await loadProjectIndex()) ?? [];
      const got = await Promise.all(index.map((item) => loadProjectSeed(item).catch(() => null)));
      if (live) setSeeds(got.filter((s): s is ProjectSeed => Array.isArray(s?.entries)));
    })();
    return () => {
      live = false;
    };
  }, [unknown, seeds]);
  const papers = useMemo(() => (unknown && seeds ? entryPapers(unknown.split("\n"), seeds, [...nodes.values()]) : NONE), [unknown, seeds, nodes]);
  return { papers, loading: !!unknown && !seeds };
}
