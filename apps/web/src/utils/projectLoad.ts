import type { ProjectIndexItem, ProjectSeed } from "./projectTypes.ts";

// Fetches the project index and project files on first use. Never throws: the plain reading list must
// not be blocked by this feature.

let indexPromise: Promise<ProjectIndexItem[] | null> | null = null;

/** The project index, or null when it could not be loaded. A failure is not kept: the next call tries again. */
export function loadProjectIndex(): Promise<ProjectIndexItem[] | null> {
  indexPromise ??= fetch("/projects/index.json")
    .then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    })
    .then((j) => {
      const list = Array.isArray(j) ? j : j && typeof j === "object" && Array.isArray((j as { projects?: unknown }).projects) ? (j as { projects: unknown[] }).projects : null;
      if (!list) throw new Error("not a list");
      return list as ProjectIndexItem[];
    })
    .catch(() => {
      indexPromise = null;
      return null;
    });
  return indexPromise;
}

const seeds = new Map<string, Promise<ProjectSeed>>();

export function loadProjectSeed(item: ProjectIndexItem): Promise<ProjectSeed> {
  let p = seeds.get(item.id);
  if (!p) {
    p = fetch(`/projects/${item.file}`).then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json() as Promise<ProjectSeed>;
    });
    seeds.set(item.id, p);
    p.catch(() => seeds.delete(item.id));
  }
  return p;
}
