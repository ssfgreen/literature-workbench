// Lets another page open the Triage & Fetch Queue tab on a particular view (the queue reads the
// request once, when it mounts) without threading extra state through App.

export type QueueViewMode = "to_get" | "in_zotero" | "all" | "missing_abstract";

let requested: QueueViewMode | null = null;

export function requestQueueView(mode: QueueViewMode): void {
  requested = mode;
}

export function takeQueueViewRequest(): QueueViewMode | null {
  const mode = requested;
  requested = null;
  return mode;
}
