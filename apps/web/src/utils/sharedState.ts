// Two lists split from one share its saved state: a note or a status written in either shows in both.
// Priorities do not carry across, since a work can be key to one paper and background to the other, so
// each such list keeps its own under `list:<list id>:<entry id>` in the shared project's rows.
import type { ProjectEntryState, ProjectState } from "./projectStore.ts";
import type { ProjectIndexItem } from "./projectTypes.ts";

type ListRef = Pick<ProjectIndexItem, "id" | "notes_from">;

/** The project whose rows hold a list's notes and statuses. */
export const stateIdOf = (item: ListRef): string => item.notes_from ?? item.id;

export const priorityRowId = (listId: string, entryId: string): string => `list:${listId}:${entryId}`;

/** The shared rows as one list sees them: shared notes and statuses, its own priorities. */
export function rowsForList(rows: ReadonlyMap<string, ProjectEntryState>, listId: string): Map<string, ProjectEntryState> {
  const out = new Map<string, ProjectEntryState>();
  const prefix = priorityRowId(listId, "");
  for (const [id, row] of rows) {
    if (id.startsWith("list:")) continue;
    const { priority: _other, ...rest } = row;
    out.set(id, rest);
  }
  for (const [id, row] of rows) {
    if (!id.startsWith(prefix) || !row.priority) continue;
    const entry = id.slice(prefix.length);
    out.set(entry, { ...(out.get(entry) ?? { entry_id: entry, notes_rev: 0, updated_at: row.updated_at }), priority: row.priority });
  }
  return out;
}

/** The shared state as one list uses it. A list with no `notes_from` uses its state as it is. */
export function stateForList(shared: ProjectState, item: ListRef): ProjectState {
  if (!item.notes_from) return shared;
  return {
    ...shared,
    projectId: item.id,
    rows: rowsForList(shared.rows, item.id),
    setPriority: (id, priority) => shared.setPriority(priorityRowId(item.id, id), priority),
  };
}
