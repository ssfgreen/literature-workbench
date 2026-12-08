// Pure logic behind the sidebar tree of the Reading List tab: scoping the queue to a section, and what
// the arrow keys do. The component only reads the DOM into `TreeRow`s and acts on the answer.

/** Keeps the works of one theme; no section keeps the whole queue. */
export function scopeToSection<T extends { entry: { theme: string } }>(queue: readonly T[], section: string | null): T[] {
  return section ? queue.filter((q) => q.entry.theme === section) : [...queue];
}

/** One visible node of the tree, in the order it is shown. `expanded` is set only on a node that can open. */
export interface TreeRow {
  id: string;
  parent: string | null;
  expanded?: boolean;
}

export type TreeAction = { focus: string } | { expand: string } | { collapse: string } | { select: string } | null;

/**
 * What a key does from the node `activeId`: Up and Down move through the visible nodes, Right opens a
 * closed node or else enters its first child, Left closes an open node or else goes to the parent,
 * Home and End jump to the ends, Enter and Space select. Anything else is not handled (null).
 */
export function treeMove(rows: readonly TreeRow[], activeId: string, key: string): TreeAction {
  const at = rows.findIndex((r) => r.id === activeId);
  if (at < 0) return null;
  const row = rows[at];
  switch (key) {
    case "ArrowDown":
      return at + 1 < rows.length ? { focus: rows[at + 1].id } : null;
    case "ArrowUp":
      return at > 0 ? { focus: rows[at - 1].id } : null;
    case "Home":
      return { focus: rows[0].id };
    case "End":
      return { focus: rows[rows.length - 1].id };
    case "ArrowRight": {
      if (row.expanded === false) return { expand: row.id };
      const child = rows[at + 1];
      return row.expanded && child && child.parent === row.id ? { focus: child.id } : null;
    }
    case "ArrowLeft":
      if (row.expanded) return { collapse: row.id };
      return row.parent ? { focus: row.parent } : null;
    case "Enter":
    case " ":
      return { select: row.id };
    default:
      return null;
  }
}

/** True when the key event came from somewhere text is typed: the tree must leave those keys alone. */
export function isTypingTarget(t: { tagName?: string; isContentEditable?: boolean } | null): boolean {
  return !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || !!t.isContentEditable);
}

/**
 * The work the Read view shows: the one in the saved navigation if it is in the section, else the first
 * work not done in the queue, else the first in the queue. `all` is every work, `queue` the filtered ones.
 */
export function currentItem<T extends { entry: { id: string; theme: string }; status: string }>(
  all: readonly T[],
  queue: readonly T[],
  entryId: string | null,
  section: string | null,
): T | undefined {
  const byNav = entryId ? all.find((i) => i.entry.id === entryId) : undefined;
  if (byNav && (!section || byNav.entry.theme === section)) return byNav;
  return queue.find((i) => i.status !== "done") ?? queue[0] ?? scopeToSection(all, section)[0];
}

/**
 * What to say beside "Continue" when no work is left to read in the view: all done, or (when filters
 * emptied the view and not every work is done) that nothing matches. `scoped` is the section's works
 * before filters, `queue` the ones the filters leave.
 */
export function nothingToContinue(queue: readonly { status: string }[], scoped: readonly { status: string }[]): string {
  if (queue.length > 0) return "All done in this view";
  if (scoped.length === 0) return "No works in this section";
  return scoped.every((i) => i.status === "done") ? "All done in this view" : "No works match these filters";
}
