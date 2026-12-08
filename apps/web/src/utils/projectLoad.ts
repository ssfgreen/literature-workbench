import type { ProjectIndexItem, ProjectSeed } from "./projectTypes.ts";

// Fetches the project index and project files on first use. Never throws: the plain reading list must
// not be blocked by this feature.

let indexPromise: Promise<ProjectIndexItem[] | null> | null = null;

function extractProjectList(j: unknown): ProjectIndexItem[] | null {
  const list = Array.isArray(j)
    ? j
    : j && typeof j === "object" && Array.isArray((j as { projects?: unknown }).projects)
      ? (j as { projects: unknown[] }).projects
      : null;
  return list ? (list as ProjectIndexItem[]) : null;
}

/** The project index, or null when it could not be loaded. A failure is not kept: the next call tries again. */
export function loadProjectIndex(): Promise<ProjectIndexItem[] | null> {
  indexPromise ??= (async () => {
    try {
      const apiRes = await fetch("/api/projects?index=1");
      if (apiRes.ok) {
        const apiList = extractProjectList(await apiRes.json());
        if (apiList && apiList.length > 0) return apiList;
      }
    } catch {
      // Fall back cleanly to static /projects/index.json.
    }

    try {
      const staticRes = await fetch("/projects/index.json");
      if (!staticRes.ok) throw new Error(`HTTP ${staticRes.status}`);
      const list = extractProjectList(await staticRes.json());
      if (!list) throw new Error("not a list");
      return list;
    } catch {
      indexPromise = null;
      return null;
    }
  })();
  return indexPromise;
}

const seeds = new Map<string, Promise<ProjectSeed>>();

export function loadProjectSeed(item: ProjectIndexItem): Promise<ProjectSeed> {
  let p = seeds.get(item.id);
  if (!p) {
    p = fetch(`/api/projects?seed=${encodeURIComponent(item.id)}`)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json() as Promise<ProjectSeed>;
      })
      .catch(() =>
        fetch(`/projects/${item.file}`).then((r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.json() as Promise<ProjectSeed>;
        })
      );
    seeds.set(item.id, p);
    p.catch(() => seeds.delete(item.id));
  }
  return p;
}

export function resetProjectLoadCache(): void {
  indexPromise = null;
  seeds.clear();
}
