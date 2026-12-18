// Reading list tags in two levels: projects (Thesis, DIS2027, METR) and the tags inside them (model training,
// METR: capabilities). The list stores one flat set of tags per work, so the levels are read from the tags:
//
// 1. A project is a tag named as one: a project seed's reading list tag or a default project tag from
//    lit.config.yaml. A tag named "P: x" makes P a project too.
// 2. Any other tag sits under the project that carries most of its works, when that project carries at least
//    CONTAINED of them (a reading list sync tags every work with its project as well as its groups).
// 3. A tag no project holds is a project of its own (NeurIPS2026, a list synced on its own), and other such
//    tags can sit inside it, worked out the same way.
//
// Tags compare without case: "thesis" from the config and "Thesis" from a sync are one project.

/** Share of a tag's works that must carry a project for the tag to sit under it. */
export const CONTAINED = 0.8;

export interface TagCount {
  tag: string;
  count: number;
}

export interface ProjectGroup extends TagCount {
  /** Tags inside the project, A to Z, each with the number of the project's works that carry it. */
  children: TagCount[];
}

export interface ProjectTagTree {
  projects: ProjectGroup[];
  untagged: number;
  /** Lower-case tag to the project it sits under (projects map to themselves). */
  parentOf: Map<string, string>;
  /** Lower-case tag to its spelling on the list. */
  spelling: Map<string, string>;
}

const key = (tag: string) => tag.trim().toLowerCase();

/** "METR: capabilities" names METR as its project. */
export function prefixProject(tag: string): string | null {
  const at = tag.indexOf(":");
  if (at <= 0) return null;
  const head = tag.slice(0, at).trim();
  return head && tag.slice(at + 1).trim() ? head : null;
}

export function buildProjectTagTree(items: ReadonlyArray<{ projects: readonly string[] }>, namedProjects: readonly string[] = []): ProjectTagTree {
  // Works per tag (by index), and the most used spelling of each tag.
  const works = new Map<string, Set<number>>();
  const spellings = new Map<string, Map<string, number>>();
  let untagged = 0;
  items.forEach((it, i) => {
    if (it.projects.length === 0) untagged += 1;
    for (const raw of it.projects) {
      const k = key(raw);
      if (!k) continue;
      if (!works.has(k)) works.set(k, new Set());
      works.get(k)!.add(i);
      const s = spellings.get(k) ?? new Map<string, number>();
      s.set(raw.trim(), (s.get(raw.trim()) ?? 0) + 1);
      spellings.set(k, s);
    }
  });
  const spelling = new Map<string, string>();
  for (const [k, s] of spellings) spelling.set(k, [...s.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0]);
  for (const name of namedProjects) if (key(name) && !spelling.has(key(name))) spelling.set(key(name), name.trim());
  const size = (k: string) => works.get(k)?.size ?? 0;

  const projects = new Set<string>();
  for (const name of namedProjects) if (key(name)) projects.add(key(name));
  for (const k of works.keys()) {
    const head = prefixProject(spelling.get(k)!);
    if (head) {
      projects.add(key(head));
      if (!spelling.has(key(head))) spelling.set(key(head), head);
    }
  }

  // The project (from `among`) that carries most of a tag's works, if it carries enough of them.
  const bestHolder = (k: string, among: Iterable<string>): string | null => {
    const mine = works.get(k);
    if (!mine || mine.size === 0) return null;
    let best: string | null = null;
    let bestShare = 0;
    for (const p of among) {
      if (p === k) continue;
      const theirs = works.get(p);
      if (!theirs || theirs.size < mine.size) continue;
      let shared = 0;
      for (const i of mine) if (theirs.has(i)) shared += 1;
      const share = shared / mine.size;
      if (share >= CONTAINED && (share > bestShare || (share === bestShare && best !== null && size(p) > size(best)))) {
        best = p;
        bestShare = share;
      }
    }
    return best;
  };

  const parentOf = new Map<string, string>();
  for (const p of projects) parentOf.set(p, p);
  const loose: string[] = [];
  for (const k of works.keys()) {
    if (projects.has(k)) continue;
    const head = prefixProject(spelling.get(k)!);
    const holder = head ? key(head) : bestHolder(k, projects);
    if (holder) parentOf.set(k, holder);
    else loose.push(k);
  }

  // Loose tags, largest first, so a small tag is not made the project of a larger one that merely overlaps it.
  loose.sort((a, b) => size(b) - size(a) || a.localeCompare(b));
  const roots: string[] = [];
  const pending = new Map<string, string>();
  for (const k of loose) {
    const holder = bestHolder(k, roots);
    if (holder) pending.set(k, holder);
    else roots.push(k);
  }
  for (const k of roots) {
    parentOf.set(k, k);
    projects.add(k);
  }
  for (const [k, holder] of pending) parentOf.set(k, holder);

  const groups: ProjectGroup[] = [...projects].map((p) => {
    const inProject = works.get(p) ?? new Set<number>();
    const children: TagCount[] = [];
    for (const [k, holder] of parentOf) {
      if (holder !== p || k === p) continue;
      let count = 0;
      for (const i of works.get(k) ?? []) if (inProject.has(i)) count += 1;
      children.push({ tag: spelling.get(k)!, count: count || size(k) });
    }
    children.sort((a, b) => childLabel(a.tag, spelling.get(p)!).localeCompare(childLabel(b.tag, spelling.get(p)!), undefined, { sensitivity: "base" }));
    return { tag: spelling.get(p)!, count: inProject.size, children };
  });
  // A project named in the config that no work carries yet is left out.
  for (let i = groups.length - 1; i >= 0; i--) if (groups[i].count === 0) groups.splice(i, 1);
  groups.sort((a, b) => a.tag.localeCompare(b.tag, undefined, { sensitivity: "base" }));

  return { projects: groups, untagged, parentOf, spelling };
}

/** A tag's name inside its project: "METR: capabilities" under METR reads "capabilities". */
export function childLabel(tag: string, project: string): string {
  const head = prefixProject(tag);
  return head && key(head) === key(project) ? tag.slice(tag.indexOf(":") + 1).trim() : tag;
}

/**
 * The tag a work is grouped under inside a project: the first of its tags that sits in that project (a sync
 * writes a work's own group before the other tags it speaks to). With no project, the work's first project.
 */
export function primaryTag(itemTags: readonly string[], tree: Pick<ProjectTagTree, "parentOf" | "spelling">, project: string | null): string | null {
  if (project) {
    const p = key(project);
    for (const t of itemTags) {
      const k = key(t);
      if (k !== p && tree.parentOf.get(k) === p) return tree.spelling.get(k) ?? t;
    }
    return null;
  }
  for (const t of itemTags) {
    const holder = tree.parentOf.get(key(t));
    if (holder) return tree.spelling.get(holder) ?? holder;
  }
  return itemTags.length > 0 ? (tree.spelling.get(key(itemTags[0])) ?? itemTags[0]) : null;
}

/** Does a work carry a tag (without case)? */
export function hasTag(itemTags: readonly string[], tag: string): boolean {
  const k = key(tag);
  return itemTags.some((t) => key(t) === k);
}
