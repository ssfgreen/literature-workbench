import React, { useEffect, useMemo, useRef, useState } from "react";
import { zoteroSelectUrl } from "../utils/zoteroLink";
import { ReadingListSyncButton } from "./ReadingListSync";
import { FindItButtons, OpenInZoteroLink, sourceRank } from "./FindItLinks";
import { ColumnLabel } from "./ColumnLabel";
import { RelevanceBar } from "./RelevanceBadge";
import { RelevanceAgentHeader, ScoreStrip } from "./AgentScore";
import { compareByAgentKey } from "../utils/agentScore";
import { DISCIPLINE_COLORS, agentScreenOf, relevanceOf, stageOf, type PaperNode, type RelevancePart } from "../types";
import { type LibraryLinkCounts } from "../utils/libraryLinks";
import {
  normalizeProjects,
  READING_STATUS_LABELS,
  type ReadingList,
  type ReadingListItem,
  type ReadingStatus,
  READING_DEPTHS,
  READING_DEPTH_HINTS,
  READING_DEPTH_LABELS,
  type ReadingDepth,
} from "../utils/readingListStore";
import { VenueCell } from "./VenueTier";
import { FilterLayout, FilterSection, FilterToggle, SearchBox, useFilterSidebar } from "./FilterSidebar";
import { UnifiedFilterSections, useUnifiedCount } from "./UnifiedFilters";
import { useUnifiedFilters } from "../utils/filterStore";
import { SEARCH_PLACEHOLDER, matchesUnifiedFilters, searchTextOf } from "../utils/unifiedFilters";
import { notesPlain } from "../utils/notesText";
import { requestFullScreen } from "./projects/FocusFrame";
import { ReadingListFocus } from "./ReadingListFocus";
import { FullTextChip, hasFullText } from "./FocusReading";
import { useFocusIndex } from "../utils/focusReadingStore";
import { WorkBadges } from "./WorkBadges";
import { ReadingGuide } from "./ReadingGuide";
import { splitReadingList, shortCite, chapterSearchWork, type ChapterLineData, type ListWork } from "../utils/workGuide";
import { buildLibraryDiscoveryUrl } from "../utils/viewerConfig";
import { useViewerConfig } from "../utils/useViewerConfig";
import { BookIcon, DiscoverEdIcon } from "./ActionIcons";
import { loadProjectIndex } from "../utils/projectLoad";
import { buildProjectTagTree, childLabel, hasTag, inProject, primaryTag } from "../utils/projectTags";

const BROWSER_ONLY_LINE = "No database connection here: the reading list is kept in this browser only.";

const BookmarkIcon: React.FC<{ filled: boolean }> = ({ filled }) => (
  <svg width="13" height="13" viewBox="0 0 16 16" fill={filled ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" aria-hidden="true">
    <path d="M4 2.5h8v11.5l-4-3-4 3z" />
  </svg>
);

const PROJECT_PALETTE: Array<{ background: string; color: string; borderColor: string }> = [
  { background: "#eef2ff", color: "#3730a3", borderColor: "#c7d2fe" }, // indigo
  { background: "#ecfdf5", color: "#065f46", borderColor: "#a7f3d0" }, // emerald
  { background: "#fff7ed", color: "#9a3412", borderColor: "#fed7aa" }, // orange
  { background: "#fdf2f8", color: "#9d174d", borderColor: "#fbcfe8" }, // pink
  { background: "#f0f9ff", color: "#075985", borderColor: "#bae6fd" }, // sky
  { background: "#faf5ff", color: "#6b21a8", borderColor: "#e9d5ff" }, // purple
  { background: "#fefce8", color: "#854d0e", borderColor: "#fde68a" }, // amber
];

/** Consistent visual badge style per project tag name. */
export function projectTagStyle(tag: string): { background: string; color: string; borderColor: string } {
  const key = tag.trim().toLowerCase();
  if (key === "reading" || key === "core") return PROJECT_PALETTE[0];
  if (key === "thesis" || key === "phd") return PROJECT_PALETTE[1];
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) | 0;
  return PROJECT_PALETTE[Math.abs(hash) % PROJECT_PALETTE.length];
}

interface ButtonProps {
  onList: boolean;
  onToggle: () => void;
  /** Icon only, for table rows. */
  compact?: boolean;
  mode: ReadingList["mode"];
}

/** "Add to reading list" toggle, shown for catalogue works (stage 3 and above). */
export const ReadingListButton: React.FC<ButtonProps> = ({ onList, onToggle, compact, mode }) => {
  const label = onList ? "On reading list: click to remove" : "Add to reading list";
  const title = mode === "browser" ? `${label}. ${BROWSER_ONLY_LINE}` : label;
  if (compact) {
    return (
      <button
        className="ext-link icon-only"
        style={{
          cursor: "pointer",
          fontFamily: "inherit",
          color: onList ? "#047857" : "var(--ink-muted)",
          background: onList ? "#ecfdf5" : undefined,
          borderColor: onList ? "#6ee7b7" : undefined,
        }}
        disabled={mode === "loading" || mode === "error"}
        onClick={onToggle}
        title={title}
        aria-label={label}
        aria-pressed={onList}
        data-reading-toggle
      >
        <BookmarkIcon filled={onList} />
      </button>
    );
  }
  return (
    <button
      className={`pill ${onList ? "active" : ""}`}
      style={onList ? { background: "#ecfdf5", borderColor: "#6ee7b7", color: "#047857" } : { fontWeight: 600, color: "var(--ink)" }}
      disabled={mode === "loading" || mode === "error"}
      onClick={onToggle}
      title={title}
      aria-pressed={onList}
      data-reading-toggle
    >
      <BookmarkIcon filled={onList} />
      {onList ? "On reading list ✓" : "Add to reading list"}
    </button>
  );
};

interface ProjectTagsEditorProps {
  projects: string[];
  allProjects: string[];
  disabled?: boolean;
  onAddTag: (tag: string) => void;
  onRemoveTag: (tag: string) => void;
  /** When true (e.g. in PaperInspector before a paper is on the list), show quick-add pills inline. */
  showQuickAdd?: boolean;
  addLabel?: string;
}

/** Reusable inline project-tag chips + quick-pick / custom-tag editor. */
export const ProjectTagsEditor: React.FC<ProjectTagsEditorProps> = ({
  projects,
  allProjects,
  disabled,
  onAddTag,
  onRemoveTag,
  showQuickAdd = false,
  addLabel = "+ project",
}) => {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const currentSet = useMemo(() => new Set(projects.map((p) => p.toLowerCase())), [projects]);
  const suggestions = useMemo(() => allProjects.filter((p) => !currentSet.has(p.toLowerCase())), [allProjects, currentSet]);

  const commitDraft = () => {
    const cleaned = normalizeProjects([draft]);
    if (cleaned.length > 0) {
      onAddTag(cleaned[0]);
      setDraft("");
    }
  };

  return (
    <div className="project-tags">
      {projects.map((tag) => (
        <span key={tag} className="project-chip" style={projectTagStyle(tag)}>
          {tag}
          <button
            type="button"
            className="project-chip-remove"
            disabled={disabled}
            onClick={() => onRemoveTag(tag)}
            title={`Remove project tag "${tag}"`}
            aria-label={`Remove ${tag}`}
          >
            ×
          </button>
        </span>
      ))}
      {showQuickAdd && !open && (
        <>
          {suggestions.slice(0, 4).map((tag) => (
            <button
              key={tag}
              type="button"
              className="project-add-btn"
              disabled={disabled}
              onClick={() => onAddTag(tag)}
              title={`Add to reading list with project "${tag}"`}
            >
              + {tag}
            </button>
          ))}
        </>
      )}
      {open ? (
        <div className="project-inline-editor">
          {suggestions.length > 0 && (
            <div className="project-suggestions">
              {suggestions.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  className="project-add-btn"
                  disabled={disabled}
                  onClick={() => onAddTag(tag)}
                >
                  + {tag}
                </button>
              ))}
            </div>
          )}
          <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
            <input
              className="search-input"
              style={{ width: 120, padding: "2px 6px", fontSize: 11 }}
              autoFocus
              value={draft}
              maxLength={40}
              placeholder="New project…"
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitDraft();
                  setOpen(false);
                } else if (e.key === "Escape") {
                  setDraft("");
                  setOpen(false);
                }
              }}
            />
            <button
              type="button"
              className="pill"
              style={{ padding: "2px 7px", fontSize: 11 }}
              disabled={disabled || !draft.trim()}
              onClick={() => {
                commitDraft();
                setOpen(false);
              }}
            >
              Add
            </button>
            <button
              type="button"
              className="project-add-btn"
              onClick={() => {
                setDraft("");
                setOpen(false);
              }}
              title="Close"
            >
              ✕
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          className="project-add-btn"
          disabled={disabled}
          onClick={() => setOpen(true)}
          title="Add project tag"
        >
          {addLabel}
        </button>
      )}
    </div>
  );
};

/** Passcode prompt and save errors for the reading list, shown over whichever tab is open. */
export const ReadingListNotice: React.FC<{ list: ReadingList }> = ({ list }) => {
  const [passcode, setPasscode] = useState("");
  if (!list.needPasscode && !list.error && !list.loadError) return null;
  return (
    <div className="reading-notice" role="alert">
      {list.needPasscode ? (
        <form
          style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}
          onSubmit={(e) => {
            e.preventDefault();
            if (passcode.trim()) list.submitPasscode(passcode.trim());
          }}
        >
          <span style={{ color: "#b91c1c" }}>Enter the sync passcode to change the reading list:</span>
          <input
            className="search-input"
            style={{ width: 160 }}
            type="password"
            autoFocus
            value={passcode}
            onChange={(e) => setPasscode(e.target.value)}
            placeholder="Passcode"
          />
          <button className="tab-btn" type="submit">
            Save
          </button>
        </form>
      ) : (
        <span style={{ color: "#b91c1c" }}>{list.error ?? list.loadError}</span>
      )}
      {list.loadError && !list.error && !list.needPasscode && (
        <button className="tab-btn" onClick={list.retryLoad}>
          Retry
        </button>
      )}
      {(list.error || list.needPasscode) && (
        <button className="close-btn" onClick={list.dismissError} title="Dismiss" aria-label="Dismiss">
          ✕
        </button>
      )}
    </div>
  );
};

type SortKey = "manual" | "P" | "relevance" | "added" | "year" | "ancestors" | "descendants" | "global" | "venue" | "status" | "depth" | "project" | "source";

const SORTS: Array<{ key: SortKey; label: string; title: string }> = [
  { key: "manual", label: "Manual order", title: "Your own order: use the arrows to rearrange" },
  { key: "project", label: "Tag", title: "Tag, A to Z: the tags inside the chosen project, or projects when none is chosen" },
  { key: "added", label: "Date added", title: "Most recently added first" },
];

/** On a phone the table's header is not shown, so every sort is offered in the filter drawer. */
const PHONE_SORTS: Array<{ key: SortKey; label: string }> = [
  { key: "manual", label: "Manual order" },
  { key: "project", label: "Tag" },
  { key: "added", label: "Date added" },
  { key: "relevance", label: "Relevance" },
  { key: "P", label: "Proximity" },
  { key: "venue", label: "Venue" },
  { key: "year", label: "Year" },
  { key: "global", label: "Cites" },
  { key: "ancestors", label: "Lib-Ancestors" },
  { key: "descendants", label: "Lib-Descendants" },
  { key: "source", label: "Source" },
  { key: "status", label: "Status" },
  { key: "depth", label: "Depth" },
];

const STATUS_RANK: Record<ReadingStatus, number> = { reading: 0, to_read: 1, done: 2 };
/** Deepest first; entries with no depth set come last. */
const DEPTH_RANK: Record<ReadingDepth | "none", number> = { full_read: 0, structured_skim: 1, abstract: 2, none: 3 };
const DEPTH_COLOURS: Record<ReadingDepth | "none", { background: string; color: string; borderColor: string }> = {
  full_read: { background: "#eef2ff", color: "#3730a3", borderColor: "#a5b4fc" },
  structured_skim: { background: "#f0f9ff", color: "#075985", borderColor: "#7dd3fc" },
  abstract: { background: "var(--panel)", color: "var(--ink-muted)", borderColor: "var(--border)" },
  none: { background: "var(--panel)", color: "var(--ink-faint)", borderColor: "var(--border)" },
};
const STATUS_COLOURS: Record<ReadingStatus, { background: string; color: string; borderColor: string }> = {
  to_read: { background: "var(--panel)", color: "var(--ink-muted)", borderColor: "var(--border)" },
  reading: { background: "#fffbeb", color: "#92400e", borderColor: "#fcd34d" },
  done: { background: "#ecfdf5", color: "#047857", borderColor: "#6ee7b7" },
};

interface Props {
  list: ReadingList;
  nodes: Map<string, PaperNode>;
  libLinks: Map<string, LibraryLinkCounts>;
  onSelectPaper: (id: string) => void;
  /** Lens id to its display name, for the Lens filter. */
  lensNames?: Map<string, string>;
  relevanceWeights?: Record<RelevancePart, { points: number; saturates_at: string }> | null;
  /** Open the full paper page (abstract, tags and the broken-down extraction). */
  onOpenPage?: (id: string) => void;
  /** Open focus reading: the paper's full text with the agent's key passages. */
  onOpenReader?: (id: string) => void;
}

export const ReadingListTable: React.FC<Props> = ({ list, nodes, libLinks, onSelectPaper, lensNames, relevanceWeights, onOpenPage, onOpenReader }) => {
  const focusIndex = useFocusIndex();
  const [sortBy, setSortBy] = useState<SortKey>("manual");
  const [filters, setFilters] = useUnifiedFilters();
  const [statuses, setStatuses] = useState<ReadingStatus[]>([]);
  const [depths, setDepths] = useState<Array<ReadingDepth | "none">>([]);
  const [projectFilter, setProjectFilterRaw] = useState<string>("__all__");
  // A tag inside the chosen project, or null for the whole project.
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const setProjectFilter = (p: string) => {
    setProjectFilterRaw(p);
    setTagFilter(null);
  };
  // Sections per tag in the chosen project (per project when none is chosen); remembered in this browser.
  const [groupByTag, setGroupByTag] = useState(() => {
    try {
      return localStorage.getItem("lit_reading_group_by_tag") === "1";
    } catch {
      return false;
    }
  });
  const toggleGroupByTag = () =>
    setGroupByTag((v) => {
      try {
        localStorage.setItem("lit_reading_group_by_tag", v ? "0" : "1");
      } catch {
        /* private mode */
      }
      return !v;
    });
  // Project seeds name their reading list tag: those tags are projects even before any work carries them.
  const viewerConfig = useViewerConfig();
  const [seedTags, setSeedTags] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    void loadProjectIndex().then((index) => {
      if (live && index) setSeedTags(index.map((p) => p.reading_list_tag).filter((t): t is string => typeof t === "string" && t.trim() !== ""));
    });
    return () => {
      live = false;
    };
  }, []);
  const [query, setQuery] = useState("");
  const [editingNote, setEditingNote] = useState<string | null>(null);
  // Focus mode over the list: the work it opens at ("" for the first not done), or null when closed.
  const [focusAt, setFocusAt] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const noteOpened = useRef("");
  // Hide chapters whose PDF is not in Zotero yet (chapters still to get).
  const [hideChaptersOutsideZotero, setHideChaptersOutsideZotero] = useState(false);
  // Books can be folded away; remembered in this browser.
  const [booksHidden, setBooksHidden] = useState(() => {
    try {
      return localStorage.getItem("lit_reading_books_hidden") === "1";
    } catch {
      return false;
    }
  });
  const toggleBooks = () =>
    setBooksHidden((v) => {
      try {
        localStorage.setItem("lit_reading_books_hidden", v ? "0" : "1");
      } catch {
        /* private mode */
      }
      return !v;
    });

  // Quick-add paper with project tags
  const [addOpen, setAddOpen] = useState(false);
  const [addQuery, setAddQuery] = useState("");
  const [addTags, setAddTags] = useState<string[]>(["reading"]);
  const [newTagInput, setNewTagInput] = useState("");

  const manualRank = useMemo(() => new Map(list.items.map((it, i) => [it.item_id, i + 1])), [list.items]);
  const statusCounts = useMemo(() => {
    const c: Record<ReadingStatus, number> = { to_read: 0, reading: 0, done: 0 };
    for (const it of list.items) c[it.status]++;
    return c;
  }, [list.items]);
  const depthCounts = useMemo(() => {
    const c: Record<ReadingDepth | "none", number> = { full_read: 0, structured_skim: 0, abstract: 0, none: 0 };
    for (const it of list.items) c[it.depth ?? "none"]++;
    return c;
  }, [list.items]);
  const listNodes = useMemo(() => list.items.map((it) => nodes.get(it.item_id)).filter((n): n is PaperNode => !!n), [list.items, nodes]);
  const sidebar = useFilterSidebar();
  const unified = useUnifiedCount("reading", filters, setFilters);
  // On a wide screen the project and tag rows sit above the table, outside the filter panel, so they are not
  // counted here. On a phone they are in the drawer with the rest, so they count, and Clear clears them.
  const phone = sidebar.phone;
  const scopeCount = phone ? (projectFilter !== "__all__" ? 1 : 0) + (tagFilter ? 1 : 0) : 0;
  const activeFilterCount = unified.count + statuses.length + depths.length + scopeCount;
  const clearFilters = () => {
    unified.clear();
    setStatuses([]);
    setDepths([]);
    if (phone) setProjectFilter("__all__");
  };

  // Projects, and the tags inside each: see utils/projectTags.ts for how the two levels are told apart.
  const tagTree = useMemo(
    () => buildProjectTagTree(list.items, [...seedTags, ...viewerConfig.defaultProjectTags]),
    [list.items, seedTags, viewerConfig.defaultProjectTags]
  );
  const chosenProject = projectFilter === "__all__" || projectFilter === "__untagged__" ? null : projectFilter;
  /** The section or sort key of a work: its tag inside the chosen project, or its project when none is chosen. */
  const tagKeyOf = (it: ReadingListItem) => primaryTag(it.projects, tagTree, chosenProject);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const visible = list.items.filter((it) => {
      if (statuses.length > 0 && !statuses.includes(it.status)) return false;
      if (depths.length > 0 && !depths.includes(it.depth ?? "none")) return false;
      const node = nodes.get(it.item_id);
      if (!matchesUnifiedFilters(node, filters, { view: "reading", readingListIds: list.ids })) return false;
      if (q && !(node ? searchTextOf(node) : it.item_id.toLowerCase()).includes(q) && !(it.note ?? "").toLowerCase().includes(q)) return false;
      if (projectFilter === "__all__") return true;
      if (projectFilter === "__untagged__") return it.projects.length === 0;
      return inProject(it.projects, tagTree, projectFilter) && (!tagFilter || hasTag(it.projects, tagFilter));
    });
    if (sortBy === "manual") return visible;
    const num = (v: number | null | undefined) => v ?? -1;
    const compare = (a: ReadingListItem, b: ReadingListItem): number => {
      const pa = nodes.get(a.item_id);
      const pb = nodes.get(b.item_id);
      if (sortBy === "P")
        return compareByAgentKey(
          { score: pa ? agentScreenOf(pa) : null, relevance: num(pa ? relevanceOf(pa)?.score : null) },
          { score: pb ? agentScreenOf(pb) : null, relevance: num(pb ? relevanceOf(pb)?.score : null) },
          "P"
        );
      if (sortBy === "relevance") return num(pb ? relevanceOf(pb)?.score : null) - num(pa ? relevanceOf(pa)?.score : null);
      if (sortBy === "added") return b.added_at.localeCompare(a.added_at);
      if (sortBy === "year") return num(pb?.year) - num(pa?.year);
      if (sortBy === "ancestors") return (libLinks.get(b.item_id)?.ancestors.length ?? 0) - (libLinks.get(a.item_id)?.ancestors.length ?? 0);
      if (sortBy === "descendants") return (libLinks.get(b.item_id)?.descendants.length ?? 0) - (libLinks.get(a.item_id)?.descendants.length ?? 0);
      if (sortBy === "global") return num(pb?.citation_count) - num(pa?.citation_count);
      if (sortBy === "status") return STATUS_RANK[a.status] - STATUS_RANK[b.status];
      if (sortBy === "depth") return DEPTH_RANK[a.depth ?? "none"] - DEPTH_RANK[b.depth ?? "none"];
      if (sortBy === "source") return sourceRank(pa) - sourceRank(pb);
      if (sortBy === "project") {
        const ta = tagKeyOf(a) ?? "";
        const tb = tagKeyOf(b) ?? "";
        if (!ta || !tb) return ta ? -1 : tb ? 1 : 0;
        return childLabel(ta, chosenProject ?? "").localeCompare(childLabel(tb, chosenProject ?? ""), undefined, { sensitivity: "base" });
      }
      const va = (pa?.venue ?? "").trim().toLowerCase();
      const vb = (pb?.venue ?? "").trim().toLowerCase();
      if (!va || !vb) return va ? -1 : vb ? 1 : 0;
      return va.localeCompare(vb);
    };
    // Ties keep the manual order (the list arrives in it, and the sort is stable).
    return [...visible].sort(compare);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list.items, list.ids, nodes, libLinks, sortBy, statuses, depths, projectFilter, tagFilter, tagTree, filters, query]);

  // Books first, then papers and articles, then chapters as one line each (chapter entries, and the chapters
  // each listed book's guide names). Focus mode follows the same order.
  const split = useMemo(() => splitReadingList(rows, nodes as Map<string, ListWork>), [rows, nodes]);
  const allBookRows = split.books;
  const bookRows = booksHidden ? [] : allBookRows;
  // Papers in sections by tag, when grouped: sections follow the list's own order (the order a synced list
  // gives its groups), works without a tag come last, and the sort applies within each section.
  const paperSections = useMemo(() => {
    if (!groupByTag || projectFilter === "__untagged__") return null;
    const sections = new Map<string, { tag: string | null; rows: ReadingListItem[]; first: number }>();
    for (const it of split.papers) {
      const tag = primaryTag(it.projects, tagTree, chosenProject);
      const k = tag ? tag.toLowerCase() : "";
      const sec = sections.get(k) ?? { tag, rows: [], first: Infinity };
      sec.rows.push(it);
      sec.first = Math.min(sec.first, manualRank.get(it.item_id) ?? Infinity);
      sections.set(k, sec);
    }
    return [...sections.values()].sort((a, b) => (a.tag ? 0 : 1) - (b.tag ? 0 : 1) || a.first - b.first);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groupByTag, projectFilter, split.papers, tagTree, manualRank]);
  const paperRows = useMemo(() => (paperSections ? paperSections.flatMap((s) => s.rows) : split.papers), [paperSections, split.papers]);
  const chapterRows = useMemo(
    () => (hideChaptersOutsideZotero ? split.chapters.filter((c) => c.inZotero) : split.chapters),
    [split.chapters, hideChaptersOutsideZotero]
  );
  const hiddenChapters = split.chapters.length - chapterRows.length;
  const focusRows = useMemo(
    () => [...bookRows, ...paperRows, ...chapterRows.flatMap((c) => (c.entry ? [c.entry] : []))],
    [bookRows, paperRows, chapterRows]
  );

  // Catalogue search matches for the "+ Add paper" bar (stage >= 3)
  const catalogueMatches = useMemo(() => {
    const q = addQuery.trim().toLowerCase();
    if (!q) return [];
    const matches: PaperNode[] = [];
    for (const n of nodes.values()) {
      if (stageOf(n) < 3) continue;
      const hay = `${n.id} ${n.title} ${n.authors.join(" ")} ${n.venue ?? ""} ${n.year ?? ""}`.toLowerCase();
      if (hay.includes(q)) matches.push(n);
    }
    matches.sort((a, b) => (b.local_in_degree ?? 0) - (a.local_in_degree ?? 0) || (b.year ?? 0) - (a.year ?? 0));
    return matches.slice(0, 12);
  }, [addQuery, nodes]);

  const toggleAddTag = (tag: string) => {
    const key = tag.toLowerCase();
    setAddTags((prev) =>
      prev.some((t) => t.toLowerCase() === key) ? prev.filter((t) => t.toLowerCase() !== key) : normalizeProjects([...prev, tag])
    );
  };

  const appendCustomAddTag = () => {
    const cleaned = normalizeProjects([newTagInput]);
    if (cleaned.length > 0) {
      setAddTags((prev) => normalizeProjects([...prev, cleaned[0]]));
      setNewTagInput("");
    }
  };

  const saveNote = (id: string) => {
    // Untouched: not saved back, since the note may have changed elsewhere meanwhile.
    if (noteDraft !== noteOpened.current) list.setNote(id, noteDraft);
    setEditingNote(null);
  };

  // Focus mode at one work, full screen. A click on the row does this; the Paper button opens the paper page instead.
  const openFocus = (id: string) => {
    setFocusAt(id);
    requestFullScreen();
  };

  // A row click waits out the double-click delay, so a double or triple click to select text does not open
  // focus mode. A click that closes an inline editor in the row (note or project tag) does not open it either.
  const rowClickTimer = useRef<number | undefined>(undefined);
  const rowClickSkip = useRef(false);
  useEffect(() => () => window.clearTimeout(rowClickTimer.current), []);
  const rowMouseDown = (e: React.MouseEvent<HTMLTableRowElement>) => {
    rowClickSkip.current = e.currentTarget.querySelector("input, textarea, .project-inline-editor") !== null;
  };
  const rowClick = (e: React.MouseEvent<HTMLTableRowElement>, id: string) => {
    window.clearTimeout(rowClickTimer.current);
    // Controls in the row keep their own clicks.
    if ((e.target as HTMLElement).closest("button, a, input, select, textarea, label, [data-row-static]")) return;
    if (rowClickSkip.current || e.detail > 1) return;
    rowClickTimer.current = window.setTimeout(() => {
      if (window.getSelection()?.toString()) return;
      openFocus(id);
    }, 250);
  };

  const renderRow = (it: ReadingListItem, i: number, group: ReadingListItem[]) => {
                const n = nodes.get(it.item_id);
                const prev = group[i - 1];
                const next = group[i + 1];
                const first = list.items[0];
                const links = libLinks.get(it.item_id);
                const ancCount = links?.ancestors.length ?? 0;
                const descCount = links?.descendants.length ?? 0;
                return (
                  <tr
                    key={it.item_id}
                    data-reading-row={it.item_id}
                    className="reading-row"
                    style={it.status === "done" ? { opacity: 0.62 } : undefined}
                    onMouseDown={rowMouseDown}
                    onClick={(e) => rowClick(e, it.item_id)}
                  >
                    <td className="mono">{manualRank.get(it.item_id)}</td>
                    <td style={{ minWidth: 118 }}>
                      {n && <RelevanceBar relevance={relevanceOf(n)} />}
                      {n && (
                        <div className="as-strip-cell">
                          <ScoreStrip score={agentScreenOf(n)} showKindLabel minimal />
                        </div>
                      )}
                    </td>
                    <td style={{ minWidth: 260, maxWidth: 380 }}>
                      {n ? (
                        <>
                          <div style={{ fontWeight: 600, color: "var(--ink)" }} title="Click the row to read it in focus mode" data-reading-title>
                            <span className="dot" style={{ background: DISCIPLINE_COLORS[n.discipline], marginRight: 6 }} />
                            <WorkBadges work={n} />
                            {n.title}
                          </div>
                          <div style={{ color: "var(--ink-faint)", fontSize: 11 }}>
                            {n.authors.slice(0, 3).join(", ")}
                            {n.authors.length > 3 ? " et al." : ""}
                          </div>
                          <ReadingGuide work={n} compact onOpenWork={onOpenPage} inLibrary={(id) => nodes.has(id)} />
                          <div className="link-row reading-open" data-reading-open>
                            <button type="button" className="ext-link" onClick={() => openFocus(it.item_id)} title="Read it in focus mode: the abstract and your note, full screen">
                              Focus
                            </button>
                            <button type="button" className="ext-link" onClick={() => onSelectPaper(n.id)} title="Show it in the citation graph">
                              Graph
                            </button>
                            {onOpenPage && (
                              <button type="button" className="ext-link" onClick={() => onOpenPage(n.id)} title="Open the paper page: abstract, tags and the broken-down extraction">
                                Paper
                              </button>
                            )}
                            {onOpenReader && hasFullText(n, focusIndex.papers.has(n.id)) && (
                              <FullTextChip row={focusIndex.papers.get(n.id)} onOpen={() => onOpenReader(n.id)} />
                            )}
                            {n.zotero_item_key ? (
                              <OpenInZoteroLink work={n} label="Zotero" />
                            ) : (
                              <button type="button" className="ext-link" disabled title="Not in Zotero yet: the Source column has links to find it">
                                Zotero
                              </button>
                            )}
                          </div>
                        </>
                      ) : (
                        <div style={{ color: "var(--ink-faint)" }} title="This work is not in the current catalogue snapshot">
                          <span className="mono">{it.item_id}</span> (not in this snapshot)
                        </div>
                      )}
                      <div style={{ marginTop: 4 }} data-row-static>
                        <ProjectTagsEditor
                          projects={it.projects}
                          allProjects={list.allProjects}
                          disabled={list.mode === "loading" || list.mode === "error"}
                          onAddTag={(tag) => list.addProject(it.item_id, tag)}
                          onRemoveTag={(tag) => list.removeProject(it.item_id, tag)}
                          addLabel="+ tag"
                        />
                      </div>
                      {editingNote === it.item_id ? (
                        <input
                          className="search-input"
                          style={{ marginTop: 4, padding: "3px 7px", fontSize: 11.5 }}
                          autoFocus
                          value={noteDraft}
                          maxLength={2000}
                          placeholder="Note (Enter to save, Esc to cancel)"
                          onChange={(e) => setNoteDraft(e.target.value)}
                          onBlur={() => saveNote(it.item_id)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") saveNote(it.item_id);
                            if (e.key === "Escape") setEditingNote(null);
                          }}
                        />
                      ) : (
                        <button
                          className="reading-note"
                          onClick={() => {
                            // A formatted note is edited in focus mode, which keeps its formatting.
                            if (it.note && /[\n*_`#<>\\$[~]/.test(it.note)) {
                              openFocus(it.item_id);
                              return;
                            }
                            noteOpened.current = it.note ?? "";
                            setNoteDraft(it.note ?? "");
                            setEditingNote(it.item_id);
                          }}
                          title={it.note ? `${notesPlain(it.note)}\n\n(click to edit)` : "Add a note"}
                          aria-label={it.note ? "Edit note" : "Add a note"}
                        >
                          {it.note ? "✎ note" : "+ note"}
                        </button>
                      )}
                    </td>
                    <VenueCell venue={n?.venue} />
                    <td className="mono" style={{ textAlign: "right" }}>
                      {n?.year ?? "–"}
                    </td>
                    <td className="mono" style={{ textAlign: "right" }}>
                      {n?.citation_count !== undefined ? n.citation_count.toLocaleString() : "–"}
                    </td>
                    <td className="mono" style={{ textAlign: "right", color: ancCount ? "#047857" : "var(--ink-faint)" }}>
                      {ancCount}
                    </td>
                    <td className="mono" style={{ textAlign: "right", color: descCount ? "#1d4ed8" : "var(--ink-faint)" }}>
                      {descCount}
                    </td>
                    <td style={{ whiteSpace: "nowrap" }} data-row-static>
                      {/* A work in Zotero opens from its Zotero button under the title. */}
                      {n && (n.zotero_item_key ? <span style={{ color: "var(--ink-faint)", fontSize: 11 }}>In Zotero</span> : <FindItButtons work={n} />)}
                    </td>
                    <td data-row-static>
                      <select
                        className="reading-status"
                        style={STATUS_COLOURS[it.status]}
                        value={it.status}
                        onChange={(e) => list.setStatus(it.item_id, e.target.value as ReadingStatus)}
                        aria-label="Reading status"
                      >
                        {(Object.keys(READING_STATUS_LABELS) as ReadingStatus[]).map((s) => (
                          <option key={s} value={s}>
                            {READING_STATUS_LABELS[s]}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td data-row-static>
                      <select
                        className="reading-status"
                        style={DEPTH_COLOURS[it.depth ?? "none"]}
                        value={it.depth ?? ""}
                        onChange={(e) => list.setDepth(it.item_id, (e.target.value || null) as ReadingDepth | null)}
                        aria-label="Read depth"
                        title={it.depth ? READING_DEPTH_HINTS[it.depth] : "How deeply to read it"}
                      >
                        <option value="">–</option>
                        {READING_DEPTHS.map((d) => (
                          <option key={d} value={d}>
                            {READING_DEPTH_LABELS[d]}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td data-row-static>
                      <div style={{ display: "flex", gap: 4, justifyContent: "flex-end", flexWrap: "nowrap" }}>
                        {sortBy === "manual" && projectFilter === "__all__" && !paperSections && (
                          <>
                            {moveButton("⤒", "Move to top", !first || first.item_id === it.item_id, () => list.move(it.item_id, first.item_id, "before"))}
                            {moveButton("↑", "Move up", !prev, () => list.move(it.item_id, prev.item_id, "before"))}
                            {moveButton("↓", "Move down", !next, () => list.move(it.item_id, next.item_id, "after"))}
                          </>
                        )}
                        <button
                          className="pill reading-move"
                          style={{ color: "var(--danger)" }}
                          onClick={() => list.remove(it.item_id)}
                          title="Remove from reading list"
                          aria-label="Remove from reading list"
                        >
                          ✕
                        </button>
                      </div>
                    </td>
                  </tr>
                );
  };

  const moveButton = (label: string, title: string, disabled: boolean, onClick: () => void) => (
    <button className="pill reading-move" disabled={disabled} onClick={onClick} title={title} aria-label={title}>
      {label}
    </button>
  );

  const groupButton = (
    <button
      className={`pill ${groupByTag ? "active" : ""}`}
      aria-pressed={groupByTag}
      onClick={toggleGroupByTag}
      title="Show the papers in sections: by tag inside the chosen project, or by project when none is chosen"
    >
      Group by tag
    </button>
  );
  const projectBar = (
      <div className="project-bar" role="group" aria-label="Project">
        <div className="project-bar-row">
          <button className={`pill ${projectFilter === "__all__" ? "active" : ""}`} aria-pressed={projectFilter === "__all__"} onClick={() => setProjectFilter("__all__")}>
            All {list.items.length}
          </button>
          {tagTree.projects.map((g) => {
            const active = projectFilter.toLowerCase() === g.tag.toLowerCase();
            return (
              <button
                key={g.tag}
                className={`pill ${active ? "active" : ""}`}
                aria-pressed={active}
                style={active ? projectTagStyle(g.tag) : undefined}
                onClick={() => setProjectFilter(active ? "__all__" : g.tag)}
              >
                {g.tag} {g.count}
              </button>
            );
          })}
          {tagTree.untagged > 0 && (
            <button
              className={`pill ${projectFilter === "__untagged__" ? "active" : ""}`}
              aria-pressed={projectFilter === "__untagged__"}
              onClick={() => setProjectFilter(projectFilter === "__untagged__" ? "__all__" : "__untagged__")}
            >
              Untagged {tagTree.untagged}
            </button>
          )}
        </div>
        {(() => {
          const g = chosenProject ? tagTree.projects.find((p) => p.tag.toLowerCase() === chosenProject.toLowerCase()) : undefined;
          if (!g || g.children.length === 0) return null;
          return (
            <div className="project-bar-row project-bar-tags" role="group" aria-label={`Tags in ${g.tag}`}>
              <span className="project-bar-label">Tags</span>
              {g.children.map((c) => {
                const on = !!tagFilter && tagFilter.toLowerCase() === c.tag.toLowerCase();
                return (
                  <button
                    key={c.tag}
                    className={`pill ${on ? "active" : ""}`}
                    aria-pressed={on}
                    style={on ? projectTagStyle(c.tag) : undefined}
                    title={c.tag}
                    onClick={() => setTagFilter(on ? null : c.tag)}
                  >
                    {childLabel(c.tag, g.tag)} {c.count}
                  </button>
                );
              })}
            </div>
          );
        })()}
      </div>
  );

  return (
    <div className="queue-view">
      {focusAt !== null && <ReadingListFocus list={list} nodes={nodes} rows={focusRows} startId={focusAt || null} onExit={() => setFocusAt(null)} />}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 12, flexWrap: "wrap", gap: 10 }}>
        <div>
          <h2 style={{ margin: 0, fontFamily: "var(--font-serif)", fontSize: 18 }}>
            Reading List ({rows.length}
            {rows.length !== list.items.length ? ` of ${list.items.length}` : ""})
          </h2>
          <div style={{ color: "var(--ink-faint)", fontSize: 12 }}>
            Works you have marked to read, tagged by project. Add works here, from any paper’s inspector, or from the fetch queue.
          </div>
          <div style={{ color: "var(--ink-faint)", fontSize: 11.5, marginTop: 3 }} data-reading-mode={list.mode}>
            {list.mode === "error"
              ? "Database unreachable: nothing is being saved"
              : list.mode === "browser"
              ? BROWSER_ONLY_LINE
              : list.mode === "loading"
                ? "Loading…"
                : list.saving
                  ? "Saving…"
                  : "✓ Saved to the database"}
          </div>
        </div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
          <button
            className={`pill ${addOpen ? "active" : ""}`}
            style={{ fontWeight: 600 }}
            onClick={() => setAddOpen((v) => !v)}
            title="Search the catalogue and add a paper with project tags"
          >
            {addOpen ? "Close add bar" : "+ Add paper with tags"}
          </button>
          <button
            className="pill"
            style={{ fontWeight: 600 }}
            onClick={() => {
              setFocusAt("");
              requestFullScreen();
            }}
            disabled={rows.length === 0}
            title="Full screen: one abstract and your note, in this order"
          >
            Focus mode ⤢
          </button>
          {list.mode === "database" && <ReadingListSyncButton onSynced={list.reload} />}
          {!phone && <span style={{ width: 6 }} />}
          {!phone && SORTS.map((s) => (
            <button key={s.key} className={`pill ${sortBy === s.key ? "active" : ""}`} onClick={() => setSortBy(s.key)} title={s.title}>
              {s.key === "manual" ? s.label : `Sort: ${s.label}`}
            </button>
          ))}
          {!phone && groupButton}
        </div>
      </div>

      {/* Quick-add paper with project tags */}
      {addOpen && (
        <div className="reading-add-bar">
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
            <input
              className="search-input"
              style={{ flex: "1 1 260px", maxWidth: 420 }}
              autoFocus
              value={addQuery}
              onChange={(e) => setAddQuery(e.target.value)}
              placeholder="Search catalogue by title, author, venue, year or id…"
            />
            <div style={{ display: "flex", gap: 5, flexWrap: "wrap", alignItems: "center" }}>
              <span style={{ fontSize: 11.5, color: "var(--ink-faint)" }}>Apply tags:</span>
              {list.allProjects.map((tag) => {
                const selected = addTags.some((t) => t.toLowerCase() === tag.toLowerCase());
                return (
                  <button
                    key={tag}
                    type="button"
                    className={`pill ${selected ? "active" : ""}`}
                    style={selected ? projectTagStyle(tag) : undefined}
                    onClick={() => toggleAddTag(tag)}
                  >
                    {selected ? "✓ " : "+ "}
                    {tag}
                  </button>
                );
              })}
              {addTags
                .filter((t) => !list.allProjects.some((p) => p.toLowerCase() === t.toLowerCase()))
                .map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    className="pill active"
                    style={projectTagStyle(tag)}
                    onClick={() => toggleAddTag(tag)}
                  >
                    ✓ {tag}
                  </button>
                ))}
              <input
                className="search-input"
                style={{ width: 115, padding: "3px 7px", fontSize: 11.5 }}
                value={newTagInput}
                maxLength={40}
                placeholder="Custom tag…"
                onChange={(e) => setNewTagInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    appendCustomAddTag();
                  }
                }}
              />
              {newTagInput.trim() && (
                <button type="button" className="pill" onClick={appendCustomAddTag}>
                  + Use
                </button>
              )}
            </div>
          </div>
          {addQuery.trim() && (
            <div className="reading-add-results">
              {catalogueMatches.length === 0 ? (
                <div style={{ fontSize: 12, color: "var(--ink-faint)", padding: "6px 2px" }}>
                  No catalogue papers match “{addQuery}”.
                </div>
              ) : (
                catalogueMatches.map((n) => {
                  const existing = list.byId.get(n.id);
                  const missingTags = addTags.filter(
                    (t) => !existing?.projects.some((p) => p.toLowerCase() === t.toLowerCase())
                  );
                  return (
                    <div key={n.id} className="reading-add-result-row">
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div style={{ fontWeight: 600, fontSize: 12.5, color: "var(--ink)" }}>
                          <WorkBadges work={n} size={12} />
                          {n.title}{" "}
                          <span className="mono" style={{ color: "var(--ink-faint)", fontWeight: 400 }}>
                            ({n.year ?? "n.d."})
                          </span>
                        </div>
                        <div style={{ fontSize: 11, color: "var(--ink-faint)" }}>
                          {n.authors.slice(0, 3).join(", ")}
                          {n.authors.length > 3 ? " et al." : ""}
                          {n.venue ? ` · ${n.venue}` : ""}
                          {existing && existing.projects.length > 0 ? ` · on list [${existing.projects.join(", ")}]` : ""}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="pill"
                        style={
                          existing && missingTags.length === 0
                            ? { color: "#047857", background: "#ecfdf5", borderColor: "#6ee7b7" }
                            : { fontWeight: 600 }
                        }
                        disabled={list.mode === "loading" || list.mode === "error" || (Boolean(existing) && missingTags.length === 0)}
                        onClick={() => list.add(n.id, addTags)}
                      >
                        {!existing
                          ? addTags.length > 0
                            ? `+ Add (${addTags.join(", ")})`
                            : "+ Add"
                          : missingTags.length > 0
                            ? `+ Tag (${missingTags.join(", ")})`
                            : "Already tagged ✓"}
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          )}
        </div>
      )}

      {/* Projects, then the tags inside the chosen one: two rows above the table on a wide screen, in the
          drawer on a phone. */}
      {!phone && projectBar}

      <div className="fs-toolbar reading-toolbar">
        <FilterToggle state={sidebar} activeCount={activeFilterCount} />
        <SearchBox value={query} onChange={setQuery} placeholder={SEARCH_PLACEHOLDER} />
        <span className="mono fs-shown">
          {rows.length.toLocaleString()} of {list.items.length.toLocaleString()} shown
        </span>
      </div>

      <FilterLayout
        state={sidebar}
        activeCount={activeFilterCount}
        onClear={clearFilters}
        resultLabel={`Show ${rows.length.toLocaleString()} works`}
        sidebar={
          <UnifiedFilterSections
            view="reading"
            pool={listNodes}
            filters={filters}
            onChange={setFilters}
            lensNames={lensNames}
            readingListIds={list.ids}
            relevanceWeights={relevanceWeights}
            before={
              <>
                {phone && (
                  <>
                    <FilterSection id="reading-project" title="Project" count={scopeCount}>
                      {projectBar}
                    </FilterSection>
                    <FilterSection id="reading-sort" title="Sort">
                      <div className="pill-group" role="group" aria-label="Sort">
                        {PHONE_SORTS.map((o) => (
                          <button key={o.key} className={`pill ${sortBy === o.key ? "active" : ""}`} aria-pressed={sortBy === o.key} onClick={() => setSortBy(o.key)}>
                            {o.label}
                          </button>
                        ))}
                      </div>
                      <div className="pill-group" style={{ marginTop: 8 }}>
                        {groupButton}
                      </div>
                    </FilterSection>
                  </>
                )}
                <FilterSection id="reading-status" title="Status" count={statuses.length}>
                  <div className="pill-group">
                    {(Object.keys(READING_STATUS_LABELS) as ReadingStatus[]).map((st) => (
                      <button
                        key={st}
                        className={`pill ${statuses.includes(st) ? "active" : ""}`}
                        aria-pressed={statuses.includes(st)}
                        onClick={() => setStatuses(statuses.includes(st) ? statuses.filter((x) => x !== st) : [...statuses, st])}
                      >
                        {READING_STATUS_LABELS[st]} {statusCounts[st]}
                      </button>
                    ))}
                  </div>
                </FilterSection>
                <FilterSection id="reading-depth" title="Depth" count={depths.length}>
                  <div className="pill-group">
                    {([...READING_DEPTHS, "none"] as Array<ReadingDepth | "none">).map((d) => (
                      <button
                        key={d}
                        className={`pill ${depths.includes(d) ? "active" : ""}`}
                        aria-pressed={depths.includes(d)}
                        title={d === "none" ? "No depth set yet" : READING_DEPTH_HINTS[d]}
                        onClick={() => setDepths(depths.includes(d) ? depths.filter((x) => x !== d) : [...depths, d])}
                      >
                        {d === "none" ? "Not set" : READING_DEPTH_LABELS[d]} {depthCounts[d]}
                      </button>
                    ))}
                  </div>
                </FilterSection>
              </>
            }
          />
        }
      >
      {list.items.length === 0 ? (
        <div style={{ padding: "28px 0", color: "var(--ink-faint)", fontSize: 13 }}>
          {list.mode === "loading" ? "Loading the reading list…" : list.mode === "error" ? "Reading list could not be loaded" : "Nothing on the reading list yet."}
        </div>
      ) : (
        <div className="reading-table-wrap">
          <table className="queue-table work-table reading-table">
            <thead>
              <tr>
                <th style={{ width: 28, cursor: "pointer" }} title="Place in your manual order. Click to sort." onClick={() => setSortBy("manual")}>
                  # {sortBy === "manual" ? "▾" : ""}
                </th>
                <RelevanceAgentHeader
                  relevanceActive={sortBy === "relevance"}
                  relevanceTitle="Unified relevance score (0 to 100), identical to Screening and Triage."
                  onRelevance={() => setSortBy("relevance")}
                  agentKey={sortBy === "P" ? "P" : null}
                  onAgentKey={() => setSortBy("P")}
                  keys={["P"]}
                />
                <th>Work</th>
                <th
                  style={{ cursor: "pointer", whiteSpace: "nowrap" }}
                  title="Publication venue. Click to sort."
                  onClick={() => setSortBy("venue")}
                >
                  Venue {sortBy === "venue" ? "▾" : ""}
                </th>
                <th
                  style={{ cursor: "pointer", textAlign: "right", whiteSpace: "nowrap" }}
                  title="Publication year. Click to sort."
                  onClick={() => setSortBy("year")}
                >
                  Year {sortBy === "year" ? "▾" : ""}
                </th>
                <th
                  className="th-compact"
                  style={{ cursor: "pointer", textAlign: "right", whiteSpace: "nowrap" }}
                  title="Global citation count (OpenAlex). Click to sort."
                  onClick={() => setSortBy("global")}
                >
                  <ColumnLabel label="Cites" /> {sortBy === "global" ? "▾" : ""}
                </th>
                <th
                  className="th-compact"
                  style={{ cursor: "pointer", textAlign: "right", whiteSpace: "nowrap" }}
                  title="Included library works this work cites. Click to sort."
                  onClick={() => setSortBy("ancestors")}
                >
                  <ColumnLabel label="Lib-Ancestors" /> {sortBy === "ancestors" ? "▾" : ""}
                </th>
                <th
                  className="th-compact"
                  style={{ cursor: "pointer", textAlign: "right", whiteSpace: "nowrap" }}
                  title="Included library works that cite this work. Click to sort."
                  onClick={() => setSortBy("descendants")}
                >
                  <ColumnLabel label="Lib-Descendants" /> {sortBy === "descendants" ? "▾" : ""}
                </th>
                <th
                  style={{ cursor: "pointer", whiteSpace: "nowrap" }}
                  title="Links to find this work when it is not in Zotero yet. Click to sort, missing links first."
                  onClick={() => setSortBy("source")}
                >
                  Source {sortBy === "source" ? "▾" : ""}
                </th>
                <th
                  style={{ cursor: "pointer", whiteSpace: "nowrap" }}
                  title="Reading status. Click to sort."
                  onClick={() => setSortBy("status")}
                >
                  Status {sortBy === "status" ? "▾" : ""}
                </th>
                <th
                  style={{ cursor: "pointer", whiteSpace: "nowrap" }}
                  title="How deeply to read it: full read, structured skim or abstract. Click to sort, deepest first."
                  onClick={() => setSortBy("depth")}
                >
                  Depth {sortBy === "depth" ? "▾" : ""}
                </th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {allBookRows.length > 0 && (
                <SectionRow
                  label="Books"
                  count={allBookRows.length}
                  hint={booksHidden ? undefined : "Each has a reading guide: the chapters to get, or papers to read instead."}
                >
                  <button type="button" className={`pill ${booksHidden ? "active" : ""}`} aria-pressed={booksHidden} onClick={toggleBooks}>
                    {booksHidden ? `Show books (${allBookRows.length} hidden)` : "Hide books"}
                  </button>
                </SectionRow>
              )}
              {bookRows.map((it, i) => renderRow(it, i, bookRows))}
              {(paperRows.length > 0 || split.chapters.length > 0) && (
                <SectionRow label="Papers, articles and chapters" count={paperRows.length + chapterRows.length}>
                  {split.chapters.length > 0 && (
                    <button
                      type="button"
                      className={`pill ${hideChaptersOutsideZotero ? "active" : ""}`}
                      aria-pressed={hideChaptersOutsideZotero}
                      onClick={() => setHideChaptersOutsideZotero((v) => !v)}
                      title="Chapters still to get from the library are hidden until their PDF is in Zotero"
                    >
                      {hideChaptersOutsideZotero ? `Show all chapters (${hiddenChapters} hidden)` : "Hide chapters not in Zotero"}
                    </button>
                  )}
                </SectionRow>
              )}
              {paperSections
                ? paperSections.map((sec) => (
                    <React.Fragment key={sec.tag ?? "__none__"}>
                      <SectionRow
                        label={sec.tag ? childLabel(sec.tag, chosenProject ?? "") : chosenProject ? `No tag in ${chosenProject}` : "No project"}
                        count={sec.rows.length}
                        sub
                      />
                      {sec.rows.map((it, i) => renderRow(it, i, sec.rows))}
                    </React.Fragment>
                  ))
                : paperRows.map((it, i) => renderRow(it, i, paperRows))}
              {chapterRows.map((c) => (
                <ChapterLine
                  key={c.key}
                  line={c}
                  status={c.entry?.status}
                  onStatus={c.entry ? (st) => list.setStatus(c.entry!.item_id, st) : undefined}
                  onRemove={c.entry ? () => list.remove(c.entry!.item_id) : undefined}
                  onOpen={onOpenPage}
                />
              ))}
            </tbody>
          </table>
          {rows.length === 0 && split.chapters.length === 0 && (
            <div style={{ padding: "14px 2px", color: "var(--ink-faint)", fontSize: 12.5 }}>
              No works on the list match the filters.
            </div>
          )}
        </div>
      )}
      </FilterLayout>
    </div>
  );
};

const READING_COLUMNS = 12;

/** A heading row between the reading list's groups. */
const SectionRow: React.FC<{ label: string; count: number; hint?: string; sub?: boolean; children?: React.ReactNode }> = ({ label, count, hint, sub, children }) => (
  <tr className={`reading-section-row${sub ? " is-sub" : ""}`}>
    <td colSpan={READING_COLUMNS}>
      <div className="reading-section">
        <span className="reading-section-label">
          {label} <span className="reading-section-count">{count}</span>
        </span>
        {hint && <span className="reading-section-hint">{hint}</span>}
        {children && <span className="reading-section-tools">{children}</span>}
      </div>
    </td>
  </tr>
);

/** One chapter on one line: from a listed book's guide, or a chapter entry on the list. */
const ChapterLine: React.FC<{
  line: ChapterLineData<ReadingListItem>;
  status?: ReadingStatus;
  onStatus?: (s: ReadingStatus) => void;
  onRemove?: () => void;
  onOpen?: (id: string) => void;
}> = ({ line, status, onStatus, onRemove, onOpen }) => {
  const cfg = useViewerConfig();
  const discovery = line.book ? buildLibraryDiscoveryUrl(chapterSearchWork(line, line.book), cfg) : line.work ? buildLibraryDiscoveryUrl(line.work, cfg) : "";
  return (
    <tr className={`reading-chapter-line ${line.inZotero ? "is-in-zotero" : ""}`} style={status === "done" ? { opacity: 0.62 } : undefined}>
      <td colSpan={READING_COLUMNS}>
        <div className="reading-chapter">
          <span className="work-badge work-badge-chapter" title="Chapter in a book" role="img" aria-label="Book chapter">
            <BookIcon size={12} />
            <span className="work-badge-label">Chapter</span>
          </span>
          <span className="reading-chapter-title" title={line.title}>
            {line.label && <strong>{line.label} </strong>}
            {line.title}
          </span>
          {line.book && (
            <span className="reading-chapter-book" title={line.book.title}>
              from {shortCite(line.book)}
            </span>
          )}
          {line.pages && <span className="reading-chapter-faint">pp. {line.pages}</span>}
          <span className="reading-chapter-links">
            {line.work?.zotero_item_key ? (
              <a className="ext-link" href={zoteroSelectUrl(line.work.zotero_item_key) ?? undefined}>
                Zotero
              </a>
            ) : (
              <span className="reading-chapter-faint" title="Get it through the library, then add the PDF to Zotero">
                Not in Zotero
              </span>
            )}
            {line.doi && (
              <a className="ext-link" href={`https://doi.org/${line.doi}`} target="_blank" rel="noreferrer" title={`https://doi.org/${line.doi}`}>
                DOI
              </a>
            )}
            {discovery && !line.work?.zotero_item_key && (
              <a className="ext-link icon-only" href={discovery} target="_blank" rel="noreferrer" style={{ color: "#041e42" }} title="Search Library Discovery" aria-label="Search institutional library discovery">
                <DiscoverEdIcon size={12} />
              </a>
            )}
            {line.work && onOpen && (
              <button type="button" className="ext-link" onClick={() => onOpen(line.work!.id)} title="Open the paper page">
                Paper
              </button>
            )}
            {status && onStatus && (
              <select className="reading-status" style={STATUS_COLOURS[status]} value={status} onChange={(e) => onStatus(e.target.value as ReadingStatus)} aria-label="Reading status">
                {(Object.keys(READING_STATUS_LABELS) as ReadingStatus[]).map((st) => (
                  <option key={st} value={st}>
                    {READING_STATUS_LABELS[st]}
                  </option>
                ))}
              </select>
            )}
            {onRemove && (
              <button className="pill reading-move" style={{ color: "var(--danger)" }} onClick={onRemove} title="Remove from reading list" aria-label="Remove from reading list">
                ✕
              </button>
            )}
          </span>
        </div>
      </td>
    </tr>
  );
};
