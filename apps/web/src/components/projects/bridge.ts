import { useSyncExternalStore } from "react";
import type { CatalogueLink } from "../../utils/projectMatch";
import type { ListStatuses } from "../../utils/projectModel";
import type { ProjectState } from "../../utils/projectStore";
import type { ProjectSeed } from "../../utils/projectTypes";

// The sidebar tree and the project view both need one project's seed, the owner's saved state, the catalogue
// links and the list statuses. The sidebar (always on screen on the Reading List tab) owns them, so
// that the counts beside each section and the Table or Read view can never disagree, and publishes
// them here. A module level store keeps App.tsx out of it.

export interface ProjectModel {
  seed: ProjectSeed;
  store: ProjectState;
  links: ReadonlyMap<string, CatalogueLink>;
  listStatuses: ListStatuses;
}

let models: ReadonlyMap<string, ProjectModel> = new Map();
const listeners = new Set<() => void>();

export function publishModel(id: string, model: ProjectModel): void {
  models = new Map(models).set(id, model);
  for (const l of [...listeners]) l();
}

export function withdrawModel(id: string): void {
  if (!models.has(id)) return;
  const next = new Map(models);
  next.delete(id);
  models = next;
  for (const l of [...listeners]) l();
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

export const useModels = (): ReadonlyMap<string, ProjectModel> => useSyncExternalStore(subscribe, () => models, () => models);
export const useModel = (id: string): ProjectModel | undefined => useModels().get(id);

// One attempt counter for every load the sidebar and the view depend on (the index and each project file).
// "Try again" bumps it, so a failed load is made again by whoever owns it, not only by the view that failed.
let attempt = 0;
export function retryProjectLoads(): void {
  attempt++;
  for (const l of [...listeners]) l();
}
export const useLoadAttempt = (): number => useSyncExternalStore(subscribe, () => attempt, () => attempt);
