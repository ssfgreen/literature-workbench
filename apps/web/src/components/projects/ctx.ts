import type { PaperNode } from "../../types";
import type { ReadingList } from "../../utils/readingListStore";
import type { CatalogueLink } from "../../utils/projectMatch";
import type { Filters, ListStatuses, QueueItem, StateMap } from "../../utils/projectModel";
import type { ProjectState } from "../../utils/projectStore";
import type { ProjectNav } from "../../utils/projectNav";
import type { ProjectEntry, ProjectSeed } from "../../utils/projectTypes";

/** Everything the two views share, built once in ProjectView. */
export interface ProjectCtx {
  seed: ProjectSeed;
  store: ProjectState;
  nav: ProjectNav;
  list: ReadingList;
  links: ReadonlyMap<string, CatalogueLink>;
  entries: ReadonlyMap<string, ProjectEntry>;
  state: StateMap;
  listStatuses: ListStatuses;
  filters: Filters;
  /** The theme id picked in the sidebar tree, or null for the whole project. */
  section: string | null;
  /** The visible works in the section, in order. */
  queue: QueueItem[];
  /** Every work with effective values, before filters (the whole project). */
  all: QueueItem[];
  /** `all`, limited to the section. */
  scoped: QueueItem[];
  /** Entry id of the next work to read: what Read opens when no work is chosen. */
  next: string | null;
  /** True while the owner's state is loading or could not be loaded: controls are disabled. */
  locked: boolean;
  nodes: Map<string, PaperNode>;
  /** The catalogue's papers are still arriving: those on screen are only the first of them. */
  papersPending: boolean;
  /** Opens a paper's page, at one of the owner's highlights on its abstract when one is given. */
  onOpenPage: (id: string, markId?: string) => void;
  onSelectPaper: (id: string) => void;
  /** Opens a paper's full text, at a character offset of its reader text or at one of the owner's highlights when one is given. */
  onOpenReader?: (id: string, at?: number | null, markId?: string) => void;
  openRead: (entryId: string, focus?: boolean) => void;
}
