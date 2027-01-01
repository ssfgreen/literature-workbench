import { HighlightsView } from "./components/HighlightsView";
import { tidyPayload } from "./utils/tidyText";
import React, { Suspense, lazy, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { type SizeBy } from "./components/graph/layout";
import { FilterSection, useFilterSidebar } from "./components/FilterSidebar";
import { BrowseHeader, FilterBlock, GraphKey, PaperKeyRows, PaperSizeBy, StageRow } from "./components/BrowseParts";
import { AUTHOR_EDGE_BUDGET } from "./components/graph/authorDraw";
import { UnifiedFilterSections } from "./components/UnifiedFilters";
import { getUnifiedFilters, setUnifiedFilters, useUnifiedFilters } from "./utils/filterStore";
import {
  EMPTY_UNIFIED_FILTERS,
  clearUnifiedFilters,
  countUnifiedFilters,
  matchesUnifiedFilters,
  searchTextOf,
  type SectionId,
  type UnifiedFilters,
} from "./utils/unifiedFilters";
import { AncestryGraph } from "./components/AncestryGraph";
import { GraphFind } from "./components/GraphFind";
import { findSuggestions, matchingAuthorIds, matchingWorkIds, worksOfAuthor, type FindSuggestion } from "./utils/graphFind";
import { AuthorGraph } from "./components/AuthorGraph";
import { AuthorInspector } from "./components/AuthorInspector";
import { AuthorKeyRows, AuthorsBlock } from "./components/AuthorControls";
import { authorIndexOf, resolveAuthorId } from "./utils/authorIdentity";
import { DEFAULT_AUTHOR_OPTIONS, authorStats, buildAuthorGraph, fmtCited, withCredit, type AuthorCredit } from "./utils/authorGraph";
import { LibraryTable } from "./components/LibraryTable";
import { AuthorTable } from "./components/AuthorTable";
import { PaperInspector } from "./components/PaperInspector";
import { PaperPage } from "./components/PaperPage";
import { FocusReadingPage } from "./components/FocusReading";
import { PrismaView, type PrismaSection } from "./components/PrismaView";
import { EvidenceTable } from "./components/EvidenceTable";
import { QueueTable, isToFetch } from "./components/QueueTable";
import { ReadingListNotice, ReadingListTable } from "./components/ReadingListTable";
import { ProjectScopeBar, SideOpener, useSheetAvailable, useSideAvailable } from "./components/projects/ProjectScopeBar";
import { ReadSwitch } from "./components/ReadSwitch";
import { MemoryDueBar } from "./components/memory/MemoryDueBar";
import { MemoryHost } from "./components/memory/MemoryHost";
import { useMemoryDueCount } from "./utils/memoryStore";
import { ProjectView } from "./components/projects/ProjectView";
import { useProjectNav } from "./utils/projectNav";
import { ThesisIdeaView } from "./components/ThesisIdeaView";
import { ScreeningTable } from "./components/ScreeningTable";
import {
  getPrismaVerification,
  hasAbstract,
  isAdmitted,
  agentScreenOf,
  stageOf,
  type GraphPayload,
  type PaperNode,
  type ReadDepth,
  type ScreeningChoice,
} from "./types";
import { buildLibraryLinks } from "./utils/libraryLinks";
import { normalizeVenue, VENUE_CLUSTERS, type VenueClusterId } from "./utils/venues";
import { applyScreeningDecisions, loadScreeningDecisions, saveScreeningDecisions, type ScreeningRemote } from "./utils/screeningStore";
import { ReadingListContext, useReadingList } from "./utils/readingListStore";
import { RevealStatus } from "./components/RevealStatus";
import { CatalogueContext } from "./utils/paperWorks";
import { sendWaitingNotes } from "./utils/paperNotes";
import { AbstractHighlightsContext, useAbstractHighlightStore } from "./utils/abstractHighlightStore";
import {
  applyLiveZotero,
  fetchLiveZotero,
  matchesIngestionFilter,
  syncStageWithZotero,
  useZoteroJobs,
  type IngestionFilter,
  type LiveZotero,
} from "./utils/zoteroJobs";
import { sourceLabel } from "./utils/sourceLabel";
import { isLiveDataSource } from "./utils/dataSource";
import {
  PHONE_QUERY,
  NAV_LABELS,
  NAV_OF,
  TAB_LABELS,
  defaultTop,
  isDiscoverTab,
  isReadTab,
  displayOf,
  isLibraryTab,
  isPhoneNow,
  tabOfDisplay,
  navKeyOf,
  parseUrlState,
  syncBrowserHistory,
  type GraphView,
  type PrismaFilter,
  type TabKey,
  type UrlState,
} from "./utils/urlRouter";
import { loadViewerConfig } from "./utils/viewerConfig";
import { useViewerConfig } from "./utils/useViewerConfig";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { LoadingOverlay, type LoadingStage } from "./components/LoadingOverlay";
import { readCachedGraph, writeCachedGraph } from "./utils/graphCache";
import { mergeCandidateTier } from "./utils/graphMerge";
import type { CandidateTierPayload } from "./types";
import { inheritZoteroLinks } from "./utils/zoteroLink";

/** Where screening decisions are kept ("store" is the database), and whether the latest ones have reached it. */
/** Read JSON `{ error }` or trimmed plain text (up to 200 chars) from a non-OK response and format `HTTP <status>: <detail>`. */
export async function readErrorDetail(res: Response): Promise<string> {
  const base = `HTTP ${res.status}`;
  try {
    const raw = (await res.text()).trim();
    if (!raw) return base;
    let detail = "";
    try {
      const parsed = JSON.parse(raw) as { error?: unknown };
      if (parsed && typeof parsed === "object" && typeof parsed.error === "string" && parsed.error.trim()) {
        detail = parsed.error.trim();
      }
    } catch {
      detail = raw.slice(0, 200);
    }
    return detail ? `${base}: ${detail}` : base;
  } catch {
    return base;
  }
}

export interface ScreeningSync {
  mode: "loading" | "store" | "browser" | "error";
  status: "saved" | "saving" | "unsaved" | "passcode" | "error";
  message?: string;
  unsaved: number;
  applyUrl?: string;
  applyMessage?: string;
}

// The Learn view brings pdf.js with it, so it is loaded only when opened.
const LearnView = lazy(() => import("./components/learn/LearnView"));
const MemoryView = lazy(() => import("./components/memory/MemoryView"));
const WriteView = lazy(() => import("./components/write/WriteView"));

/**
 * Read: the reading list, its highlights, the critical reading lessons, or Memory. Beside the reading list on a wide
 * screen the List / Highlights / Learn / Memory switch is at the top of the sidebar, and on a phone at the top of the
 * sheet that stands for it; elsewhere it sits above the page. With the sidebar closed over the plain list, the
 * button that reopens it takes the switch's place. `onReview` adds the line that says prompts are due.
 */
const ReadLayout: React.FC<{ tab: TabKey; onTab: (t: TabKey) => void; onReview?: () => void; children: React.ReactNode }> = ({ tab, onTab, onReview, children }) => {
  const side = useSideAvailable();
  const nav = useProjectNav();
  const sheet = useSheetAvailable();
  const inSide = tab === "reading" && (side || sheet);
  return (
    <div className="read-layout">
      {!inSide ? (
        <div className="read-switch">
          <ReadSwitch tab={tab} onTab={onTab} />
        </div>
      ) : side && nav.sideClosed && !nav.project ? (
        <div className="read-switch">
          <SideOpener />
        </div>
      ) : null}
      {onReview && <MemoryDueBar onReview={onReview} />}
      <div className="read-body">{children}</div>
    </div>
  );
};

export const App: React.FC = () => {
  const viewerConfig = useViewerConfig();
  // Prompts to review today (docs/specs/memory.md).
  const memoryDue = useMemoryDueCount();
  useEffect(() => {
    void loadViewerConfig();
  }, []);
  useEffect(() => {
    document.title = `${memoryDue > 0 ? `(${memoryDue}) ` : ""}${viewerConfig.projectName}`;
  }, [viewerConfig.projectName, memoryDue]);
  // The installed app's badge, where the browser has one and allows it.
  useEffect(() => {
    try {
      void (memoryDue > 0 ? navigator.setAppBadge?.(memoryDue) : navigator.clearAppBadge?.())?.catch(() => undefined);
    } catch {
      // No badge: the count shows in the page.
    }
  }, [memoryDue]);

  const initial = useMemo(() => {
    const st = parseUrlState();
    // A URL that carries filters (a shared link) replaces the saved ones.
    if (st.filters) setUnifiedFilters(st.filters);
    return st;
  }, []);
  const [data, setRawData] = useState<GraphPayload | null>(null);
  // Markup left in older abstracts and titles is decoded as the data arrives.
  const setData = useCallback((p: GraphPayload | null) => setRawData(tidyPayload(p)), []);
  const [error, setError] = useState<string | null>(null);
  const [loadingStage, setLoadingStage] = useState<LoadingStage>("connecting");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [bgStatus, setBgStatus] = useState<
    | { kind: "none" }
    | { kind: "refreshing"; label: string }
    | { kind: "hydrating"; label: string }
    | { kind: "error"; message: string; retryMode: "all" | "candidates"; coreSnapshot?: GraphPayload }
  >({ kind: "none" });
  const [tab, setTab] = useState<TabKey>(initial.tab);
  const [lesson, setLesson] = useState<string | null>(initial.lesson ?? null);
  // Write: the draft that is open. Kept while another tab is, so that Write reopens it.
  const [draft, setDraft] = useState<string | null>(initial.draft ?? null);
  // Memory: whether a review session is open. Kept while the paper page is, so its Back returns to the session.
  const [review, setReview] = useState(initial.review ?? false);
  // The tab the paper page was opened from, for its Back button.
  const [pageFrom, setPageFrom] = useState<TabKey>("graph");
  const openPaperPage = (id: string, markId?: string) => {
    if (tab !== "paper") setPageFrom(tab);
    setSelectedId(id);
    setTab("paper");
    setReader(false);
    setReaderAt(null);
    setMark(markId ?? null);
  };
  // Focus reading: the paper's full text with the agent's key passages (?tab=paper&reader=1).
  const [reader, setReader] = useState(initial.reader);
  // Whether focus reading was opened from the paper page, so its Back returns there.
  const [readerFromPage, setReaderFromPage] = useState(false);
  // The character offset of the reader text the full text opens at (&at=): a Desk card's passage.
  const [readerAt, setReaderAt] = useState<number | null>(initial.at ?? null);
  // One of the owner's highlights to arrive at (&mark=), from the Highlights in a note.
  const [mark, setMark] = useState<string | null>(initial.mark ?? null);
  const openReader = (id: string, at?: number | null, markId?: string) => {
    setReaderFromPage(tab === "paper" && !reader);
    if (tab !== "paper") setPageFrom(tab);
    setSelectedId(id);
    setTab("paper");
    setReader(true);
    setReaderAt(typeof at === "number" ? at : null);
    setMark(markId ?? null);
  };
  // Focus reading belongs to the paper page: leaving that page leaves it too.
  useEffect(() => {
    if (tab === "paper") return;
    setReader(false);
    setMark(null);
  }, [tab]);
  const [search, setSearch] = useState(initial.q);
  // The input updates at once; filtering and the graph follow the deferred value.
  const deferredSearch = useDeferredValue(search);
  // On the graph the search finds rather than filters: every work stays in place and the matches light up.
  const graphFind = tab === "graph";
  // An author picked from the graph search's list: lights up exactly their works while the box shows their name.
  const [findAuthor, setFindAuthor] = useState<{ id: string; name: string } | null>(null);
  const findAuthorId = findAuthor && findAuthor.name === search ? findAuthor.id : null;
  // A work or author picked from that list, to bring into view.
  const [centreOn, setCentreOn] = useState<{ id: string; seq: number } | null>(null);
  // The shared filters: one set for every view.
  const [uf, setUf] = useUnifiedFilters();
  const ingestionFilter: IngestionFilter = uf.fullText;
  const setIngestionFilter = (v: IngestionFilter) => setUf((f) => ({ ...f, fullText: v }));
  const [selectedDepths, setSelectedDepths] = useState<Set<ReadDepth>>(initial.depth);
  const [selectedVenues, setSelectedVenues] = useState<Set<string>>(initial.venues);
  const [collapsedClusters, setCollapsedClusters] = useState<Set<VenueClusterId>>(
    () => new Set<VenueClusterId>(["cogpsy_journals", "preprints", "reports_books"])
  );
  const [prismaFilter, setPrismaFilter] = useState<PrismaFilter>(initial.prismaFilter);
  const [selectedId, setSelectedId] = useState<string | null>(initial.paper);
  const [activeRunId, setActiveRunId] = useState<string | null>(initial.run);
  const [sizeBy, setSizeBy] = useState<SizeBy>(initial.size);
  const [admittedOnly, setAdmittedOnly] = useState(initial.admittedOnly);
  const [minStage, setMinStage] = useState<number>(initial.stage);
  const [stageOnly, setStageOnly] = useState<boolean>(initial.stageOnly);
  const [screeningDecisions, setScreeningDecisions] = useState<Record<string, ScreeningChoice>>(() => {
    try {
      const raw = localStorage.getItem("lit_screening_decisions_v1");
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  });
  const readingList = useReadingList();
  useEffect(() => {
    const sendThem = () => void sendWaitingNotes();
    sendThem();
    window.addEventListener("online", sendThem);
    return () => window.removeEventListener("online", sendThem);
  }, []);
  const abstractHighlights = useAbstractHighlightStore();
  // The graph's own filters count too: held back candidates shown, PRISMA provenance, venues, and a depth set by a ?depth= link.
  const graphOwnCount =
    (admittedOnly ? 0 : 1) + (prismaFilter !== "all" ? 1 : 0) + (selectedVenues.size > 0 ? 1 : 0) + (selectedDepths.size > 0 ? 1 : 0);
  const graphFilterCount = countUnifiedFilters(uf, "graph") + graphOwnCount;
  const clearGraphFilters = () => {
    setUf(clearUnifiedFilters(uf, "graph"));
    setAdmittedOnly(true);
    setPrismaFilter("all");
    setSelectedVenues(new Set());
    setSelectedDepths(new Set());
  };
  const projectNav = useProjectNav();
  const isPoppingRef = useRef(false);
  // Set when an adjustment follows a change in the same step, so it replaces the history entry.
  const replaceNextRef = useRef(false);
  // The Full text value the stage adjustment last saw (declared with that effect; read by Back/Forward).
  const lastFullTextRef = useRef<{ current: string } | null>(null);
  const lastNavKeyRef = useRef<string>(navKeyOf({ ...initial, filters: initial.filters ?? getUnifiedFilters() }));
  const [graphView, setGraphView] = useState<GraphView>(initial.view);
  const [selectedAuthor, setSelectedAuthor] = useState<string | null>(initial.author);
  const [withAuthor, setWithAuthor] = useState<string | null>(initial.with);
  const [aTop, setATop] = useState<number | null>(initial.atop);
  const [aPapers, setAPapers] = useState(initial.apapers);
  const [aLinks, setALinks] = useState(initial.alinks);
  const [aMinW, setAMinW] = useState(initial.aminw);
  const [aCredit, setACredit] = useState<AuthorCredit>(initial.acredit);
  const [isPhone, setIsPhone] = useState(isPhoneNow);
  useEffect(() => {
    if (!window.matchMedia) return;
    const mq = window.matchMedia(PHONE_QUERY);
    const on = () => setIsPhone(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);

  // Restore state on browser Back / Forward
  useEffect(() => {
    const onPopState = () => {
      isPoppingRef.current = true;
      const next = parseUrlState();
      lastNavKeyRef.current = navKeyOf(next);
      setGraphView(next.view);
      setSelectedAuthor(next.author);
      setWithAuthor(next.with);
      setATop(next.atop);
      setAPapers(next.apapers);
      setALinks(next.alinks);
      setAMinW(next.aminw);
      setACredit(next.acredit);
      setTab(next.tab);
      setLesson(next.lesson ?? null);
      if (next.tab === "write") setDraft(next.draft ?? null);
      if (next.tab === "memory") setReview(next.review ?? false);
      setSelectedId(next.paper);
      setReader(next.reader);
      setReaderAt(next.at ?? null);
      setMark(next.mark ?? null);
      setActiveRunId(next.run);
      // Only a graph entry carries filters and the graph search. Back to another view keeps the
      // shared filters and the graph search as they are, so edits made off the graph are not undone.
      if (isLibraryTab(next.tab)) {
        setUnifiedFilters(next.filters ?? EMPTY_UNIFIED_FILTERS);
        // A restored Full text value comes with its own stage: no adjustment.
        if (lastFullTextRef.current) lastFullTextRef.current.current = (next.filters ?? EMPTY_UNIFIED_FILTERS).fullText;
        setSearch(next.q);
      }
      setSelectedDepths(next.depth);
      setSelectedVenues(next.venues);
      setPrismaFilter(next.prismaFilter);
      setSizeBy(next.size);
      setAdmittedOnly(next.admittedOnly);
      setMinStage(next.stage);
      setStageOnly(next.stageOnly);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  // Push history entry for discrete navigation/filter changes; replaceState for typing in search
  // and for the numeric author controls.
  useEffect(() => {
    const state: UrlState = {
      live: initial.live,
      tab,
      paper: selectedId,
      reader,
      at: reader ? readerAt : null,
      mark,
      lesson,
      draft,
      review,
      run: activeRunId,
      filters: uf,
      depth: selectedDepths,
      venues: selectedVenues,
      prismaFilter,
      size: sizeBy,
      admittedOnly,
      q: search,
      stage: minStage,
      stageOnly,
      view: graphView,
      author: selectedAuthor,
      with: withAuthor,
      atop: aTop,
      apapers: aPapers,
      alinks: aLinks,
      aminw: aMinW,
      acredit: aCredit,
    };
    if (isPoppingRef.current) {
      isPoppingRef.current = false;
      lastNavKeyRef.current = navKeyOf(state);
      return;
    }
    const replaceNext = replaceNextRef.current;
    replaceNextRef.current = false;
    lastNavKeyRef.current = syncBrowserHistory(state, lastNavKeyRef.current, replaceNext);
  }, [tab, lesson, draft, review, selectedId, reader, readerAt, mark, activeRunId, uf, selectedDepths, selectedVenues, prismaFilter, sizeBy, admittedOnly, search, minStage, stageOnly, graphView, selectedAuthor, withAuthor, aTop, aPapers, aLinks, aMinW, aCredit]);

  const [screeningSync, setScreeningSync] = useState<ScreeningSync>({ mode: "loading", status: "saved", unsaved: 0 });
  // Decisions the database has not confirmed yet (null withdraws one). Kept in localStorage too.
  const dirtyRef = useRef<Record<string, ScreeningChoice | null>>(null as unknown as Record<string, ScreeningChoice | null>);
  if (dirtyRef.current === null) {
    try {
      dirtyRef.current = JSON.parse(localStorage.getItem("lit_screening_unsaved_v1") || "{}") ?? {};
    } catch {
      dirtyRef.current = {};
    }
  }
  const flushTimerRef = useRef<number | null>(null);
  const savingRef = useRef(false);
  const syncModeRef = useRef<ScreeningSync["mode"]>("loading");

  const storeLocally = (next: Record<string, ScreeningChoice>) => {
    try {
      localStorage.setItem("lit_screening_decisions_v1", JSON.stringify(next));
    } catch {
      // ignore storage quota errors
    }
  };

  // Decisions not yet confirmed by the database are remembered here, so closing the tab loses nothing.
  const rememberUnsaved = () => {
    try {
      localStorage.setItem("lit_screening_unsaved_v1", JSON.stringify(dirtyRef.current));
    } catch {
      // ignore storage quota errors
    }
  };

  // Send every unsaved decision to the database in one request.
  const flushScreening = async (passcode?: string) => {
    if (syncModeRef.current !== "store") return;
    if (savingRef.current) {
      scheduleFlush();
      return;
    }
    const batch = dirtyRef.current;
    if (Object.keys(batch).length === 0) return;
    dirtyRef.current = {};
    savingRef.current = true;
    setScreeningSync((p) => ({ ...p, status: "saving", message: undefined }));
    const result = await saveScreeningDecisions(batch, passcode);
    savingRef.current = false;
    if (!result.ok) {
      // Keep the batch so nothing is lost; decisions made meanwhile take precedence.
      dirtyRef.current = { ...batch, ...dirtyRef.current };
      rememberUnsaved();
      setScreeningSync((p) => ({
        ...p,
        status: result.passcodeRequired ? "passcode" : "error",
        message: result.error,
        unsaved: Object.keys(dirtyRef.current).length,
      }));
      return;
    }
    const stillDirty = Object.keys(dirtyRef.current).length;
    rememberUnsaved();
    setScreeningSync((p) => ({ ...p, status: stillDirty ? "unsaved" : "saved", message: undefined, unsaved: stillDirty }));
    if (stillDirty) scheduleFlush();
  };

  const scheduleFlush = () => {
    if (flushTimerRef.current) window.clearTimeout(flushTimerRef.current);
    flushTimerRef.current = window.setTimeout(() => {
      flushTimerRef.current = null;
      void flushScreening();
    }, 2500);
  };

  const [screeningRemote, setScreeningRemote] = useState<ScreeningRemote | null>(null);
  const [screeningLoadAttempt, setScreeningLoadAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    void loadScreeningDecisions().then((remote) => {
      if (!cancelled) setScreeningRemote(remote);
    });
    return () => {
      cancelled = true;
    };
  }, [screeningLoadAttempt]);
  const retryScreeningLoad = () => {
    syncModeRef.current = "loading";
    setScreeningSync({ mode: "loading", status: "saved", unsaved: 0 });
    setScreeningRemote(null);
    setScreeningLoadAttempt((n) => n + 1);
  };

  // Once the database has answered, its open decisions are the truth. Only decisions this browser
  // made and could not save yet are sent up; everything else held locally is replaced.
  useEffect(() => {
    if (!screeningRemote || !data || data.partial === "core" || syncModeRef.current !== "loading") return;
    if (screeningRemote.failed) {
      syncModeRef.current = "error";
      setScreeningSync({ mode: "error", status: "error", unsaved: Object.keys(dirtyRef.current).length, message: screeningRemote.error });
      return;
    }
    if (!screeningRemote.available) {
      syncModeRef.current = "browser";
      setScreeningSync({ mode: "browser", status: "saved", unsaved: 0, message: screeningRemote.error });
      return;
    }
    syncModeRef.current = "store";
    const saved = screeningRemote.decisions ?? {};
    const pending = dirtyRef.current;
    dirtyRef.current = {};
    try {
      // First visit since decisions moved to the database: carry over decisions this browser holds
      // for works still waiting to be screened, where the database has none.
      if (!localStorage.getItem("lit_screening_db_v1")) {
        const open = new Set(data.nodes.filter((n) => stageOf(n) === 2).map((n) => n.id));
        for (const [id, choice] of Object.entries(screeningDecisions)) {
          if (open.has(id) && !saved[id] && !(id in pending)) pending[id] = choice;
        }
        localStorage.setItem("lit_screening_db_v1", "1");
      }
    } catch {
      // ignore unreadable storage
    }
    const merged = { ...saved };
    for (const [id, choice] of Object.entries(pending)) {
      const same = choice ? saved[id]?.decision === choice.decision && (saved[id]?.note ?? "") === (choice.note ?? "") : !saved[id];
      if (same) continue;
      dirtyRef.current[id] = choice;
      if (choice) merged[id] = choice;
      else delete merged[id];
    }
    setScreeningDecisions(merged);
    storeLocally(merged);
    rememberUnsaved();
    const unsaved = Object.keys(dirtyRef.current).length;
    setScreeningSync({ mode: "store", status: unsaved ? "unsaved" : "saved", unsaved });
    if (unsaved) scheduleFlush();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screeningRemote, data]);

  const decideCandidate = (id: string, choice: ScreeningChoice | null) => {
    setScreeningDecisions((prev) => {
      const next = { ...prev };
      if (choice) next[id] = choice;
      else delete next[id];
      storeLocally(next);
      return next;
    });
    // Held as unsaved until the database confirms it. Without a database (or before it has answered)
    // it waits here and is sent the next time this browser reaches one.
    dirtyRef.current[id] = choice;
    rememberUnsaved();
    if (syncModeRef.current === "error") {
      setScreeningSync((p) => ({ ...p, unsaved: Object.keys(dirtyRef.current).length }));
    }
    if (syncModeRef.current === "store") {
      setScreeningSync((p) => ({ ...p, status: p.status === "passcode" ? "passcode" : "unsaved", unsaved: Object.keys(dirtyRef.current).length }));
      scheduleFlush();
    }
  };

  const applyScreening = async (passcode?: string) => {
    await flushScreening(passcode);
    if (Object.keys(dirtyRef.current).length > 0) return;
    const result = await applyScreeningDecisions(passcode);
    setScreeningSync((p) => ({
      ...p,
      status: result.passcodeRequired ? "passcode" : p.status,
      applyUrl: result.ok ? result.workflowUrl : undefined,
      applyMessage: result.ok
        ? "Applying: the catalogue and this viewer update in a few minutes."
        : result.error,
    }));
  };

  const exportScreeningDecisions = () => {
    const rows = Object.entries(screeningDecisions).map(([id, d]) => ({ id, ...d }));
    const blob = new Blob([JSON.stringify(rows, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `screening-decisions-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  /** A single paper check: show its Zotero result (including any recovered abstract) for this session. */
  const noteZoteroCheck = (
    id: string,
    patch: { zotero_status?: LiveZotero["zotero_status"]; zotero_item_key?: string; zotero_pdf_synced?: false | null; abstract?: string }
  ) => {
    setZoteroSession((prev) => ({ ...prev, [id]: { ...(prev[id] ?? {}), ...patch } }));
  };

  const hydrateCandidates = useCallback(async (corePayload: GraphPayload, signal?: AbortSignal) => {
    const pendingCount = corePayload.pending_candidates_count ?? 0;
    setBgStatus({
      kind: "hydrating",
      label: pendingCount > 0 ? `Hydrating ${pendingCount.toLocaleString()} candidates…` : "Loading screening queue…",
    });
    const res = await fetch("/api/graph?tier=candidates", { signal });
    if (!res.ok) throw new Error(await readErrorDetail(res));
    const candidatePayload = (await res.json()) as CandidateTierPayload;
    const merged = mergeCandidateTier(corePayload, candidatePayload);
    return merged;
  }, []);

  useEffect(() => {
    const inlineData = (window as unknown as { __INLINE_GRAPH__?: GraphPayload }).__INLINE_GRAPH__;
    if (inlineData) {
      setData(inlineData);
      return;
    }

    let cancelled = false;
    const ac = new AbortController();
    const live = isLiveDataSource();

    if (!live) {
      setError(null);
      setLoadingStage("loading_core");
      fetch("/graph.json", { signal: ac.signal })
        .then((r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.json();
        })
        .then((json: GraphPayload) => {
          if (!cancelled) {
            setLoadingStage("preparing");
            setData(json);
          }
        })
        .catch((err) => {
          if (!cancelled && !ac.signal.aborted) {
            setError(`Failed to load /graph.json (${String(err)}). Run 'lit export' first.`);
          }
        });
      return () => {
        cancelled = true;
        ac.abort();
      };
    }

    (async () => {
      setError(null);
      setLoadingStage("connecting");
      const cached = await readCachedGraph();
      if (cancelled) return;

      if (cached) {
        setData(cached.payload);
        setBgStatus({ kind: "refreshing", label: "Refreshing live data…" });
        try {
          const [coreRes, candRes] = await Promise.all([
            fetch("/api/graph?tier=core", { signal: ac.signal }),
            fetch("/api/graph?tier=candidates", { signal: ac.signal }),
          ]);
          if (!coreRes.ok) throw new Error(await readErrorDetail(coreRes));
          if (!candRes.ok) throw new Error(await readErrorDetail(candRes));
          const [corePayload, candPayload] = (await Promise.all([coreRes.json(), candRes.json()])) as [
            GraphPayload,
            CandidateTierPayload,
          ];
          if (cancelled) return;
          const merged = mergeCandidateTier(corePayload, candPayload);
          setData(merged);
          setBgStatus({ kind: "none" });
          void writeCachedGraph(merged);
        } catch (err) {
          if (!cancelled && !ac.signal.aborted) {
            setBgStatus({
              kind: "error",
              message: `Refresh failed (${err instanceof Error ? err.message : String(err)})`,
              retryMode: "all",
            });
          }
        }
        return;
      }

      // Cold load: fetch tier=core first so Library/Graph/Reading List/Projects render immediately,
      // then hydrate tier=candidates in the background.
      let corePayload: GraphPayload;
      try {
        setLoadingStage("loading_core");
        const coreRes = await fetch("/api/graph?tier=core", { signal: ac.signal });
        if (!coreRes.ok) throw new Error(await readErrorDetail(coreRes));
        corePayload = (await coreRes.json()) as GraphPayload;
        if (cancelled) return;
        setLoadingStage("preparing");
        setData(corePayload);
      } catch (err) {
        if (!cancelled && !ac.signal.aborted) {
          setError(`Failed to load /api/graph?tier=core (${err instanceof Error ? err.message : String(err)}).`);
        }
        return;
      }

      try {
        const merged = await hydrateCandidates(corePayload, ac.signal);
        if (cancelled) return;
        setData(merged);
        setBgStatus({ kind: "none" });
        void writeCachedGraph(merged);
      } catch (err) {
        if (!cancelled && !ac.signal.aborted) {
          setBgStatus({
            kind: "error",
            message: `Candidates failed (${err instanceof Error ? err.message : String(err)})`,
            retryMode: "candidates",
            coreSnapshot: corePayload,
          });
        }
      }
    })();

    return () => {
      cancelled = true;
      ac.abort();
    };
  }, [loadAttempt, hydrateCandidates]);

  const retryLoad = () => {
    setError(null);
    setLoadingStage("connecting");
    setLoadAttempt((n) => n + 1);
  };

  const retryBgLoad = () => {
    if (bgStatus.kind !== "error") return;
    if (bgStatus.retryMode === "candidates" && bgStatus.coreSnapshot) {
      const coreSnapshot = bgStatus.coreSnapshot;
      void hydrateCandidates(coreSnapshot)
        .then((merged) => {
          setData(merged);
          setBgStatus({ kind: "none" });
          void writeCachedGraph(merged);
        })
        .catch((err) => {
          setBgStatus({
            kind: "error",
            message: `Candidates failed (${err instanceof Error ? err.message : String(err)})`,
            retryMode: "candidates",
            coreSnapshot,
          });
        });
      return;
    }
    setLoadAttempt((n) => n + 1);
  };

  // graph.json is a snapshot. The Zotero state of papers that changed in the database since it was
  // generated is fetched once the snapshot has loaded, and again after a resync or a finished import.
  const [liveZotero, setLiveZotero] = useState<Record<string, LiveZotero>>({});
  // What a single paper check learnt in this session (shown at once, before the next live fetch).
  const [zoteroSession, setZoteroSession] = useState<Record<string, Partial<LiveZotero> & { abstract?: string }>>({});
  const generatedAt = data?.generated_at;
  const refreshLiveZotero = useCallback(() => {
    if (!generatedAt) return;
    void fetchLiveZotero(generatedAt).then((live) => {
      setLiveZotero(live);
      setZoteroSession({});
    });
  }, [generatedAt]);
  useEffect(() => refreshLiveZotero(), [refreshLiveZotero]);
  const zoteroJobs = useZoteroJobs(refreshLiveZotero);

  const mergedNodes = useMemo(() => {
    const own = (data?.nodes ?? []).map((raw) => {
      const session = zoteroSession[raw.id];
      const live = liveZotero[raw.id];
      let n = applyLiveZotero(raw, live);
      if (session) {
        n = syncStageWithZotero({
          ...n,
          zotero_status: session.zotero_status ?? n.zotero_status,
          zotero_item_key: session.zotero_item_key ?? n.zotero_item_key,
          zotero_pdf_synced: session.zotero_pdf_synced !== undefined ? session.zotero_pdf_synced : n.zotero_pdf_synced,
          abstract: session.abstract ?? n.abstract,
        });
      }
      return n;
    });
    // A record with no Zotero item takes the item of another record of the same work (same DOI or arXiv id),
    // so that every view of the work agrees on whether it is in Zotero. Last, so that a link found in
    // this session is passed on too, and a fresh reading of a record does not undo it.
    return inheritZoteroLinks(own) as PaperNode[];
  }, [data, liveZotero, zoteroSession]);

  // The graph draws every library work (stage 3 and above), so it shows the same works as the Library
  // tab; a screening candidate (stage 2) is drawn only with an abstract.
  const inGraph = (n: PaperNode) => stageOf(n) >= 3 || hasAbstract(n);
  const stageNodes = useMemo(() => {
    return mergedNodes.filter((n) => inGraph(n) && (stageOnly ? stageOf(n) === minStage : stageOf(n) >= minStage));
  }, [mergedNodes, minStage, stageOnly]);

  const libraryNodes = useMemo(() => mergedNodes.filter((n) => stageOf(n) >= 3), [mergedNodes]);
  const candidateNodes = useMemo(() => mergedNodes.filter((n) => stageOf(n) === 2), [mergedNodes]);
  const admittedCount = useMemo(() => candidateNodes.filter(isAdmitted).length, [candidateNodes]);
  const libLinks = useMemo(() => buildLibraryLinks(mergedNodes, data?.edges ?? []), [mergedNodes, data?.edges]);

  const [overflowOpen, setOverflowOpen] = useState(false);
  const overflowRef = useRef<HTMLDivElement | null>(null);
  // The menu is placed in viewport coordinates under its button, so no ancestor's overflow clips it.
  // (On phones this menu is hidden and its actions sit in the burger menu instead.)
  const [overflowPos, setOverflowPos] = useState<{ top: number; right: number } | null>(null);
  const toggleOverflow = (btn: HTMLElement) => {
    const r = btn.getBoundingClientRect();
    setOverflowPos({ top: r.bottom + 6, right: Math.max(8, window.innerWidth - r.right) });
    setOverflowOpen((v) => !v);
  };
  // Browse's sidebar (search, controls and filters): a column beside the graph or table on wide screens, a
  // drawer on phones. Open or closed as last left on a wide screen (its own setting, carried over from the
  // one the views used to share); a drawer, closed at first, on a phone.
  const graphSidebar = useFilterSidebar("lit.browseSideOpen", "lit.filterSidebarOpen");
  const filtersOpen = graphSidebar.open;
  // Closing the wide sidebar puts the focus on the button that reopens it, and the other way round.
  const closeBrowseSide = useCallback(() => {
    graphSidebar.close();
    if (!graphSidebar.phone) requestAnimationFrame(() => document.querySelector<HTMLElement>(".browse-side-open")?.focus());
  }, [graphSidebar.close, graphSidebar.phone]);
  const openBrowseSide = useCallback(() => {
    graphSidebar.show();
    requestAnimationFrame(() => document.querySelector<HTMLElement>(graphSidebar.phone ? ".browse-side .sidebar-drawer-head button" : ".browse-side-close")?.focus());
  }, [graphSidebar.show, graphSidebar.phone]);
  // On phones the tabs live in a burger menu that drops down under the top bar.
  const [navOpen, setNavOpen] = useState(false);
  const topbarRef = useRef<HTMLElement | null>(null);
  // Each group reopens on the page last used in it.
  const [lastBrowse, setLastBrowse] = useState<TabKey>(isLibraryTab(initial.tab) ? initial.tab : "graph");
  const [lastDiscover, setLastDiscover] = useState<TabKey>(isDiscoverTab(initial.tab) ? initial.tab : "prisma");
  const [lastRead, setLastRead] = useState<TabKey>(isReadTab(initial.tab) ? initial.tab : "reading");
  useEffect(() => {
    if (isLibraryTab(tab)) setLastBrowse(tab);
    else if (isDiscoverTab(tab)) setLastDiscover(tab);
    else if (isReadTab(tab)) setLastRead(tab);
  }, [tab]);
  const startReview = () => {
    setReview(true);
    setTab("memory");
  };
  const goTab = (t: TabKey) => {
    // Chosen from a menu or the switch, Memory opens on its page and not in a session left earlier.
    if (t !== tab || t === "memory") setReview(false);
    setTab(t);
    setNavOpen(false);
  };
  // The dropped-down list may use the height left under the top bar, which grows when the brand row wraps.
  const toggleNav = () => {
    const bottom = topbarRef.current?.getBoundingClientRect().bottom;
    if (bottom != null) topbarRef.current?.style.setProperty("--nav-top", `${Math.ceil(bottom)}px`);
    setNavOpen((v) => !v);
  };
  useEffect(() => {
    if (!isPhone) setNavOpen(false);
  }, [isPhone]);
  useEffect(() => {
    setNavOpen(false);
  }, [tab]);
  useEffect(() => {
    if (!navOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setNavOpen(false);
        topbarRef.current?.querySelector<HTMLButtonElement>(".nav-burger")?.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [navOpen]);
  useEffect(() => {
    if (!overflowOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (overflowRef.current && !overflowRef.current.contains(e.target as Node)) {
        setOverflowOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOverflowOpen(false);
    };
    const close = () => setOverflowOpen(false);
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("touchstart", onPointerDown as unknown as EventListener);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("touchstart", onPointerDown as unknown as EventListener);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", close);
    };
  }, [overflowOpen]);

  const allNodesMap = useMemo(() => {
    return new Map(mergedNodes.map((n) => [n.id, n]));
  }, [mergedNodes]);

  const activeRun = useMemo(() => {
    return data?.prisma?.runs.find((r) => r.id === activeRunId) ?? null;
  }, [data, activeRunId]);

  const venueGroups = useMemo(() => {
    const map = new Map<VenueClusterId, Map<string, number>>();
    for (const n of stageNodes) {
      const { key, cluster } = normalizeVenue(n);
      if (!map.has(cluster)) map.set(cluster, new Map());
      const cm = map.get(cluster)!;
      cm.set(key, (cm.get(key) || 0) + 1);
    }
    return VENUE_CLUSTERS.map((cl) => {
      const cm = map.get(cl.id) ?? new Map<string, number>();
      const items = [...cm.entries()]
        .map(([key, count]) => ({ key, count }))
        .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
      const total = items.reduce((s, it) => s + it.count, 0);
      return { ...cl, items, total };
    }).filter((g) => g.total > 0);
  }, [stageNodes]);

  // The graph's own filters (run, depth, venues, held back, provenance, search), then the shared ones.
  const applyFilters = (pool: typeof mergedNodes, skip?: SectionId[], noSearch = false) => {
    const q = noSearch ? "" : deferredSearch.trim().toLowerCase();
    return pool.filter((n) => {
      if (activeRunId && !(n.discovery_events ?? []).some((e) => e.run_id === activeRunId)) return false;
      if (selectedDepths.size > 0 && !selectedDepths.has(n.read_depth)) return false;
      if (selectedVenues.size > 0 && !selectedVenues.has(normalizeVenue(n).key)) return false;
      if (admittedOnly && stageOf(n) === 2 && !isAdmitted(n)) return false;
      if (prismaFilter !== "all" && stageOf(n) >= 3) {
        const st = getPrismaVerification(n);
        if (prismaFilter === "verified" && st === "unverified_curated") return false;
        if (prismaFilter === "unverified" && st !== "unverified_curated") return false;
      }
      if (!matchesUnifiedFilters(n, uf, { view: "graph", readingListIds: readingList.ids, readingListTags: readingList.tagsById, skip })) return false;
      if (q && !graphFind && !searchTextOf(n).includes(q)) return false;
      return true;
    });
  };
  // Every graph filter except the proximity cut, so the sidebar histogram shows what the cut removes.
  const preProxNodes = useMemo(
    () => applyFilters(stageNodes, ["proximity"]),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [stageNodes, uf, readingList.ids, readingList.tagsById, activeRunId, deferredSearch, graphFind, selectedDepths, selectedVenues, prismaFilter, admittedOnly]
  );
  const minProx = uf.agent.minProximity;
  const filteredNodes = useMemo(
    () => (minProx > 0 ? preProxNodes.filter((n) => (agentScreenOf(n)?.proximity ?? -1) >= minProx) : preProxNodes),
    [preProxNodes, minProx]
  );

  // Authors mode: identities over the whole corpus (never the filtered set), counts over the works shown.
  const authorsMode = graphView === "authors";
  // Authors mode shares the papers graph's size choice; proximity has no author meaning, so it sizes by in-library citations.
  const authorSizeBy: "local" | "global" = sizeBy === "global" ? "global" : "local";
  // Built for the authors view, or once the graph search has something to look up; then kept.
  const authorIndexWantedRef = useRef(false);
  if (authorsMode || (graphFind && deferredSearch.trim().length >= 2)) authorIndexWantedRef.current = true;
  const authorIndexWanted = authorIndexWantedRef.current;
  const authorIndex = useMemo(() => (data && authorIndexWanted ? authorIndexOf(data.nodes) : null), [data, authorIndexWanted]);
  // A URL author id that no longer exists is resolved by name once, or dropped.
  useEffect(() => {
    if (!authorIndex) return;
    if (selectedAuthor && !authorIndex.authors.has(selectedAuthor)) {
      const next = resolveAuthorId(authorIndex, selectedAuthor);
      setSelectedAuthor(next);
      if (!next) setWithAuthor(null);
    }
    if (withAuthor && !authorIndex.authors.has(withAuthor)) setWithAuthor(resolveAuthorId(authorIndex, withAuthor));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authorIndex]);
  const aTopEffective = aTop ?? defaultTop(isPhone);
  const authorStatsFull = useMemo(
    () => (authorsMode && authorIndex && data ? authorStats(filteredNodes, data.edges, authorIndex) : null),
    [authorsMode, authorIndex, filteredNodes, data]
  );
  // Split credit shares each citation among the cited paper's authors, so long author lists stop dominating.
  const authorStatsMap = useMemo(() => (authorStatsFull ? withCredit(authorStatsFull, aCredit) : null), [authorStatsFull, aCredit]);
  const authorExtra = useMemo(() => [selectedAuthor, withAuthor].filter((x): x is string => !!x), [selectedAuthor, withAuthor]);
  const authorGraph = useMemo(
    () =>
      authorStatsMap && authorIndex && data
        ? buildAuthorGraph(authorStatsMap, filteredNodes, data.edges, authorIndex, {
            topN: aTopEffective,
            minPapers: aPapers,
            linksPerAuthor: aLinks,
            minWeight: aMinW,
            extra: authorExtra,
          })
        : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [authorStatsMap, aTopEffective, aPapers, aLinks, aMinW, authorExtra]
  );
  // The ranked top without the selected authors added to it.
  const authorTopIds = useMemo(() => {
    if (!authorStatsMap) return new Set<string>();
    const top = [...authorStatsMap.values()]
      .filter((s) => s.papers >= aPapers && s.cited >= 1)
      .sort((x, y) => y.cited - x.cited || (x.id < y.id ? -1 : 1))
      .slice(0, aTopEffective);
    return new Set(top.map((s) => s.id));
  }, [authorStatsMap, aPapers, aTopEffective]);
  // Graph search: the works (papers view) or authors (authors view) it lights up, and the list under the box.
  const paperHighlight = useMemo(() => {
    if (!graphFind || authorsMode) return null;
    if (findAuthorId && authorIndex) return worksOfAuthor(filteredNodes, authorIndex, findAuthorId);
    return matchingWorkIds(filteredNodes, deferredSearch);
  }, [graphFind, authorsMode, findAuthorId, authorIndex, filteredNodes, deferredSearch]);
  const authorHighlight = useMemo(() => {
    if (!graphFind || !authorsMode || !authorIndex) return null;
    if (findAuthorId) return new Set([findAuthorId]);
    return matchingAuthorIds(authorIndex, deferredSearch);
  }, [graphFind, authorsMode, authorIndex, findAuthorId, deferredSearch]);
  const findCount = useMemo(() => {
    if (authorsMode) {
      if (!authorHighlight || !authorGraph) return null;
      let c = 0;
      for (const a of authorGraph.shown) if (authorHighlight.has(a.id)) c++;
      return c;
    }
    return paperHighlight ? paperHighlight.size : null;
  }, [authorsMode, authorHighlight, authorGraph, paperHighlight]);
  // On the author table the search filters the works, so it would also shrink the authors it suggests:
  // those come from the works shown before the search, as the sidebar's old author finder's did.
  const unsearchedWanted = !graphFind && authorsMode && deferredSearch.trim().length >= 2;
  const unsearchedStats = useMemo(() => {
    if (!unsearchedWanted || !authorIndex || !data) return null;
    const pool = applyFilters(stageNodes, undefined, true).filter((n) => minProx <= 0 || (agentScreenOf(n)?.proximity ?? -1) >= minProx);
    return { works: pool, stats: withCredit(authorStats(pool, data.edges, authorIndex), aCredit) };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unsearchedWanted, authorIndex, data, stageNodes, uf, readingList.ids, readingList.tagsById, activeRunId, selectedDepths, selectedVenues, prismaFilter, admittedOnly, minProx, aCredit]);
  // The stats an author suggestion is ranked and described by.
  const suggestStats = unsearchedStats?.stats ?? authorStatsMap;
  // The list under the search box: authors and works on the graph; on the author table, authors; none on the paper table.
  const findList = useMemo(() => {
    if (!graphFind && !authorsMode) return [];
    const rank = authorsMode && suggestStats ? (id: string) => suggestStats.get(id)?.cited ?? 0 : undefined;
    const limits = !graphFind ? { authors: 10, papers: 0 } : authorsMode ? { authors: 8, papers: 4 } : undefined;
    return findSuggestions(unsearchedStats?.works ?? filteredNodes, authorIndex, deferredSearch, limits, rank);
  }, [graphFind, authorsMode, suggestStats, unsearchedStats, filteredNodes, authorIndex, deferredSearch]);
  const onFindChange = useCallback((v: string) => {
    setSearch(v);
    setFindAuthor(null);
  }, []);
  const onFindPick = (pick: FindSuggestion) => {
    const seq = Date.now();
    // On a phone the drawer closes, so the pick is seen.
    if (isPhoneNow()) graphSidebar.close();
    if (pick.kind === "author" && !graphFind) {
      // The author table: open the author (their row is brought into view), and leave the rows unfiltered.
      setSearch("");
      setFindAuthor(null);
      selectAuthor(pick.id);
      return;
    }
    if (pick.kind === "author") {
      setSearch(pick.name);
      setFindAuthor({ id: pick.id, name: pick.name });
      if (authorsMode) {
        selectAuthor(pick.id);
        setCentreOn({ id: pick.id, seq });
      }
      return;
    }
    if (authorsMode) setGraphView("papers");
    showInGraph(pick.id);
    setCentreOn({ id: pick.id, seq });
  };
  const authorWMax = useMemo(() => {
    let m = 2;
    for (const l of authorGraph?.links ?? []) m = Math.max(m, l.weight);
    return m;
  }, [authorGraph]);
  // The citations drawn among the works shown, for the papers graph's summary (as its count chip counts them).
  const shownCitations = useMemo(() => {
    if (authorsMode || tab !== "graph") return 0;
    const ids = new Set(filteredNodes.map((n) => n.id));
    let c = 0;
    for (const e of data?.edges ?? []) if (e.edge_type === "cites" && ids.has(e.source_id) && ids.has(e.target_id)) c++;
    return c;
  }, [authorsMode, tab, filteredNodes, data?.edges]);
  // How many rows a table shows of how many, for the header's summary.
  const [tableCount, setTableCount] = useState<{ shown: number; total: number } | null>(null);
  const onTableCount = useCallback((shown: number, total: number) => setTableCount({ shown, total }), []);
  // The Key docked on the graph, beside its count.
  const authorKey = useMemo(
    () =>
      authorGraph ? (
        <GraphKey hintPointer="Scroll to zoom · Click an author or a link" hintTouch="Pinch to zoom · Tap an author">
          <AuthorKeyRows graph={authorGraph} wMax={authorWMax} sizeBy={authorSizeBy} />
        </GraphKey>
      ) : null,
    [authorGraph, authorWMax, authorSizeBy]
  );
  const paperKey = useMemo(
    () => (
      <GraphKey hintPointer="Scroll to zoom · Click node to inspect" hintTouch="Pinch to zoom · Tap a node to inspect">
        <PaperKeyRows sizeBy={sizeBy} />
      </GraphKey>
    ),
    [sizeBy]
  );
  // Escape returns focus to the control that opened the author.
  const authorOpenerRef = useRef<HTMLElement | null>(null);
  const selectAuthor = useCallback((id: string | null, partner: string | null = null) => {
    const el = document.activeElement as HTMLElement | null;
    if (id && el && el !== document.body && el.tagName !== "CANVAS" && !el.closest(".inspector")) authorOpenerRef.current = el;
    setSelectedAuthor(id);
    setWithAuthor(id ? partner : null);
  }, []);
  const clearAuthor = useCallback(() => {
    setSelectedAuthor(null);
    setWithAuthor(null);
  }, []);
  const onAuthorPick = useCallback(
    (id: string) => {
      selectAuthor(id);
      if (isPhoneNow()) graphSidebar.close();
    },
    [selectAuthor, graphSidebar.close]
  );
  useEffect(() => {
    if (!authorsMode || !isLibraryTab(tab)) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !selectedAuthor) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) return;
      setSelectedAuthor(null);
      setWithAuthor(null);
      const opener = authorOpenerRef.current;
      if (opener && document.contains(opener)) opener.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [authorsMode, tab, selectedAuthor]);
  // The fetch queue lists every catalogued work, with or without an abstract, and has its own Zotero/conversion filter tabs.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const queueNodes = libraryNodes;
  const toFetchCount = useMemo(() => queueNodes.filter(isToFetch).length, [queueNodes]);
  // The Log, or one of its search audit pages (Pipeline, Coverage), which the "..." menu also opens.
  const [prismaSection, setPrismaSection] = useState<PrismaSection>("log");
  // Leaving Discover puts it back on the Log, as it was when the page kept this itself.
  useEffect(() => {
    if (tab !== "prisma") setPrismaSection("log");
  }, [tab]);
  const openAudit = (s: PrismaSection) => {
    setPrismaSection(s);
    goTab("prisma");
    setOverflowOpen(false);
  };
  const lensNames = useMemo(() => new Map((data?.lenses ?? []).map((l) => [l.id, l.name])), [data?.lenses]);

  const toggleVenue = (vKey: string) => {
    setSelectedVenues((prev) => {
      const next = new Set(prev);
      if (next.has(vKey)) next.delete(vKey);
      else next.add(vKey);
      return next;
    });
  };

  const toggleVenueCluster = (keys: string[]) => {
    setSelectedVenues((prev) => {
      const next = new Set(prev);
      const allSelected = keys.every((k) => next.has(k));
      for (const k of keys) {
        if (allSelected) next.delete(k);
        else next.add(k);
      }
      return next;
    });
  };

  const toggleClusterCollapse = (id: VenueClusterId) => {
    setCollapsedClusters((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const renderStageGlyph = (stage: number) => {
    const ink = "#57534e";
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" style={{ flexShrink: 0 }}>
        {stage >= 6 && <circle cx="8" cy="8" r="7" fill="none" stroke="#1c1917" strokeWidth={stage === 7 ? 2 : 1.1} />}
        <circle
          cx="8"
          cy="8"
          r={stage >= 6 ? 4.2 : 5}
          fill={stage >= 5 ? ink : "#faf9f6"}
          stroke={ink}
          strokeWidth={stage === 2 ? 1.2 : 1.7}
          strokeDasharray={stage === 2 ? "2,1.6" : undefined}
        />
        {stage === 4 && <circle cx="8" cy="8" r="2" fill={ink} />}
        {stage === 5 && <circle cx="8" cy="8" r="1.7" fill="#ffffff" />}
      </svg>
    );
  };

  const pipeline = (data?.pipeline ?? []).filter((p) => p.stage >= 2);
  const pickStage = (stage: number) => {
    const nextStageOnly = stage === minStage ? !stageOnly : false;
    if (stage === minStage) setStageOnly(nextStageOnly);
    else {
      setMinStage(stage);
      setStageOnly(false);
    }
    if (
      (ingestionFilter === "no_pdf" && (stage > 3 || (nextStageOnly && stage !== 3))) ||
      (ingestionFilter === "awaiting_ingest" && (stage > 4 || (nextStageOnly && stage !== 4))) ||
      (ingestionFilter === "not_ingested" && stage >= 5) ||
      (ingestionFilter === "ingested" && nextStageOnly && stage < 5)
    ) {
      setIngestionFilter("all");
    }
  };

  // Choosing a Full text state (in any view) brings the graph back to a stage where such works exist.
  const lastFullText = useRef(uf.fullText);
  lastFullTextRef.current = lastFullText;
  useEffect(() => {
    const next = uf.fullText;
    if (next === lastFullText.current) return;
    lastFullText.current = next;
    const lower =
      (next === "no_pdf" && (minStage > 3 || (stageOnly && minStage !== 3))) ||
      (next === "awaiting_ingest" && (minStage > 4 || (stageOnly && minStage !== 4))) ||
      (next === "not_ingested" && (minStage > 4 || (stageOnly && minStage >= 5))) ||
      (next === "ingested" && stageOnly && minStage < 5);
    if (lower) {
      // One history entry for the filter and the stage together.
      replaceNextRef.current = true;
      setMinStage(3);
      setStageOnly(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uf.fullText]);

  /** Open a work in the graph, lowering the stage and clearing the Full text filter if they would hide it. */
  const showInGraph = (id: string) => {
    const target = allNodesMap.get(id);
    if (target) {
      const st = stageOf(target);
      if (st < minStage || (stageOnly && st !== minStage)) {
        setMinStage(Math.min(minStage, st));
        setStageOnly(false);
      }
      if (st === 2 && admittedOnly && !isAdmitted(target)) setAdmittedOnly(false);
      if (!matchesIngestionFilter(target, ingestionFilter)) setIngestionFilter("all");
    }
    setSelectedId(id);
    setTab("graph");
  };

  if (!data) {
    return (
      <LoadingOverlay
        projectName={viewerConfig.projectName}
        stage={loadingStage}
        error={error}
        onRetry={retryLoad}
      />
    );
  }

  const selectedPaper = selectedId ? allNodesMap.get(selectedId) ?? null : null;
  const selectedIdentity = authorsMode && selectedAuthor && authorIndex ? authorIndex.authors.get(selectedAuthor) ?? null : null;
  const withIdentity = selectedIdentity && withAuthor && withAuthor !== selectedAuthor ? authorIndex?.authors.get(withAuthor) ?? null : null;
  const display = displayOf(tab);
  const isTable = display === "table";
  // The paper table lists catalogued works only (a stage 2 pick on the graph adds no candidates to it).
  const tableNodes = isTable ? filteredNodes.filter((n) => stageOf(n) >= 3) : filteredNodes;
  let tableAuthorCount = 0;
  if (isTable && authorStatsMap) for (const st of authorStatsMap.values()) if (st.papers >= aPapers) tableAuthorCount++;
  // The paper table opens a work in its own row, so the paper inspector belongs to the graph only.
  const hasInspector = authorsMode ? !!selectedIdentity : !!selectedPaper && !isTable;
  // Browse's header summary: what the view shows, in words.
  const fmtN = (n: number) => n.toLocaleString("en-GB");
  const tableShown = tableCount ?? { shown: 0, total: 0 };
  let browseSummary = "";
  if (authorsMode) {
    if (isTable) {
      browseSummary = authorStatsMap
        ? `${fmtN(tableShown.shown)} of ${fmtN(tableShown.total)} authors${aPapers > 1 ? ` with ${aPapers} or more papers here` : ""}`
        : "";
    } else if (authorGraph) {
      const linksAtMin = authorGraph.allLinks.filter((l) => l.weight >= aMinW).length;
      const capped = authorGraph.links.length > AUTHOR_EDGE_BUDGET;
      browseSummary =
        `${fmtN(authorGraph.shown.length)} of ${fmtN(authorGraph.eligible)} authors · ` +
        (capped ? `${fmtN(AUTHOR_EDGE_BUDGET)} strongest of ${fmtN(authorGraph.links.length)} links` : `${fmtN(authorGraph.links.length)} of ${fmtN(linksAtMin)} links`);
    }
  } else {
    browseSummary = isTable ? `${fmtN(tableShown.shown)} of ${fmtN(tableShown.total)} works` : `${fmtN(filteredNodes.length)} works · ${fmtN(shownCitations)} citations`;
  }
  // The one search box, at the top of the sidebar: on the graph it lights up matches, on a table it filters the rows.
  const authorMeta = (sg: { id: string; works: number }) => {
    const st = suggestStats?.get(sg.id);
    if (!st) return `${fmtN(sg.works)} ${sg.works === 1 ? "work" : "works"}`;
    return (
      <>
        cited {fmtCited(st.cited)} · {fmtN(st.papers)} {st.papers === 1 ? "paper" : "papers"}
        {st.ambiguous ? " · initials only, may be several people" : ""}
        {!isTable && !authorTopIds.has(st.id) && <span className="af-out"> · not in the top {fmtN(aTopEffective)}</span>}
      </>
    );
  };
  const findBox = (
    <GraphFind
      className="browse-find"
      value={search}
      onChange={onFindChange}
      placeholder={authorsMode ? "Find an author or work…" : "Find a work, author, venue…"}
      label={isTable ? (authorsMode ? "Find an author, or filter the table" : "Filter the table") : "Find on the graph"}
      suggestions={findList}
      matchCount={isTable ? null : findCount}
      matchNoun={authorsMode ? "author" : "work"}
      matchVerb="lit up"
      onPick={onFindPick}
      enterPicksFirst={!isTable}
      authorMeta={authorsMode ? authorMeta : undefined}
    />
  );
  const screeningCount = Object.keys(screeningDecisions).length;
  // The catalogue's size, kept out of the bar: in the "..." menu, and on hover over the wordmark.
  const statsLine = `${data.stats.total_papers} works · ${data.stats.total_edges} links · ${data.stats.total_cards} cards · ${data.prisma?.runs.length ?? 0} PRISMA runs`;

  // The search audit pages, which the Discover sidebar no longer lists: in the "..." menu (and the Log's header).
  const auditMenu = (itemClass: string, inMenu: boolean) => (
    <div className="topbar-audit" role={inMenu ? "group" : undefined} aria-label="Search audit">
      <p className="topbar-overflow-label" aria-hidden={inMenu || undefined}>
        Search audit
      </p>
      {(
        [
          ["pipeline", "Pipeline", data.pipeline?.length, "Provenance audit and the path from identified to synthesised"],
          ["coverage", "Coverage", data.prisma?.coverage_matrix.length, "Lens by channel coverage and recall"],
        ] as const
      ).map(([key, label, count, hint]) => {
        const on = tab === "prisma" && prismaSection === key;
        return (
          <button key={key} type="button" role={inMenu ? "menuitem" : undefined} className={`${itemClass} topbar-audit-item ${on ? "active" : ""}`} aria-current={on ? "page" : undefined} title={hint} onClick={() => openAudit(key)}>
            <span>{label}</span>
            {count != null && <span className="topbar-audit-count">{count.toLocaleString()}</span>}
          </button>
        );
      })}
    </div>
  );

  return (
    <AbstractHighlightsContext.Provider value={abstractHighlights}>
    <ReadingListContext.Provider value={readingList}>
    <CatalogueContext.Provider value={mergedNodes}>
    <div className="app-shell">
      <header className={`topbar ${navOpen ? "nav-open" : ""}`} ref={topbarRef}>
        <div className="brand">
          <h1>
            <button
              type="button"
              className="brand-link"
              onClick={() => goTab("reading")}
              title={`Go to Read · ${statsLine}`}
            >
              {viewerConfig.projectName}
            </button>
          </h1>
          {bgStatus.kind === "refreshing" || bgStatus.kind === "hydrating" ? (
            <span className="topbar-status-pill" role="status" aria-live="polite">
              <span className="topbar-status-spinner" aria-hidden="true" />
              <span>{bgStatus.label}</span>
            </span>
          ) : bgStatus.kind === "error" ? (
            <span className="topbar-status-pill is-error" role="status" aria-live="polite">
              <span>{bgStatus.message}</span>
              <button type="button" className="topbar-status-retry" onClick={retryBgLoad}>
                Retry
              </button>
            </span>
          ) : null}
        </div>
        <button
          type="button"
          className="nav-burger"
          onClick={toggleNav}
          aria-expanded={navOpen}
          aria-controls="main-nav"
          aria-label={`Menu (${NAV_LABELS[NAV_OF[tab]]})`}
        >
          <span className="nav-burger-label">{NAV_LABELS[NAV_OF[tab]]}</span>
          <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
            {navOpen ? (
              <path d="M4 4l10 10M14 4L4 14" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
            ) : (
              <path d="M3 5h12M3 9h12M3 13h12" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
            )}
          </svg>
        </button>
        <nav id="main-nav" className={`tabs ${navOpen ? "open" : ""}`} aria-label="Views">
          {/* Plain text tabs; their counts are in the tooltips, so the bar stays quiet. */}
          <button
            className={`tab-btn topbar-tab ${isReadTab(tab) ? "active" : ""}`}
            aria-current={isReadTab(tab) ? "page" : undefined}
            onClick={() => goTab(isReadTab(tab) ? tab : lastRead)}
            title={`The reading list and highlights · ${readingList.items.length.toLocaleString()} on the reading list${memoryDue > 0 ? ` · ${memoryDue.toLocaleString()} ${memoryDue === 1 ? "prompt" : "prompts"} to review` : ""}`}
            data-count={readingList.items.length}
          >
            Read
            {memoryDue > 0 && <span className="mm-dot" aria-hidden="true" />}
          </button>
          <button
            className={`tab-btn topbar-tab ${isLibraryTab(tab) ? "active" : ""}`}
            aria-current={isLibraryTab(tab) ? "page" : undefined}
            onClick={() => goTab(isLibraryTab(tab) ? tab : lastBrowse)}
            title={`The library's works and authors, as a graph or a table · ${libraryNodes.length.toLocaleString()} works`}
            data-count={libraryNodes.length}
          >
            Browse
          </button>
          <button
            className={`tab-btn topbar-tab ${isDiscoverTab(tab) ? "active" : ""}`}
            aria-current={isDiscoverTab(tab) ? "page" : undefined}
            onClick={() => goTab(isDiscoverTab(tab) ? tab : lastDiscover)}
            title={`Searches, Screening and Triage${data.partial === "core" ? "" : admittedCount > 0 ? ` · ${admittedCount.toLocaleString()} candidates to screen` : ""}`}
            data-count={data.partial === "core" ? undefined : admittedCount}
          >
            Discover
          </button>
          <button
            className={`tab-btn topbar-tab ${tab === "write" ? "active" : ""}`}
            aria-current={tab === "write" ? "page" : undefined}
            onClick={() => goTab("write")}
            title="Your drafts, with an assistant whose changes stay visible"
          >
            Write
          </button>
          <div className="topbar-overflow" ref={overflowRef}>
            <button
              type="button"
              className={`tab-btn ${overflowOpen || tab === "thesis" ? "active" : ""}`}
              onClick={(e) => toggleOverflow(e.currentTarget)}
              aria-haspopup="menu"
              aria-expanded={overflowOpen}
              aria-label="More actions"
              title="More actions"
            >
              <svg className="topbar-dots" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                <circle cx="3" cy="8" r="1.5" fill="currentColor" />
                <circle cx="8" cy="8" r="1.5" fill="currentColor" />
                <circle cx="13" cy="8" r="1.5" fill="currentColor" />
              </svg>
            </button>
            {overflowOpen && (
              <div
                className="topbar-overflow-menu"
                role="menu"
                style={overflowPos ? { position: "fixed", top: overflowPos.top, right: overflowPos.right } : undefined}
              >
                {auditMenu("topbar-overflow-item", true)}
                <p className="topbar-overflow-note" role="none">
                  {statsLine}
                  <br />
                  {readingList.items.length.toLocaleString()} on the reading list
                  {data.partial === "core" ? "" : ` · ${admittedCount.toLocaleString()} to screen`}
                </p>
                <button
                  type="button"
                  role="menuitem"
                  className={`topbar-overflow-item ${tab === "thesis" ? "active" : ""}`}
                  onClick={() => {
                    goTab("thesis");
                    setOverflowOpen(false);
                  }}
                >
                  Thesis idea
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="topbar-overflow-item"
                  disabled={screeningCount === 0}
                  onClick={() => {
                    exportScreeningDecisions();
                    setOverflowOpen(false);
                  }}
                  title="Download screening decisions for `lit candidates apply`"
                >
                  Export Decisions ({screeningCount})
                </button>
              </div>
            )}
          </div>
          {/* On phones the "more actions" menu is folded into the burger menu. */}
          <div className="nav-actions">
            <p className="topbar-overflow-note">{statsLine}</p>
            {auditMenu("tab-btn", false)}
            <button type="button" className={`tab-btn ${tab === "thesis" ? "active" : ""}`} onClick={() => goTab("thesis")}>
              Thesis idea
            </button>
            <button
              type="button"
              className="tab-btn"
              disabled={screeningCount === 0}
              onClick={() => {
                exportScreeningDecisions();
                setNavOpen(false);
              }}
              title="Download screening decisions for `lit candidates apply`"
            >
              Export Decisions ({screeningCount})
            </button>
          </div>
        </nav>
      </header>
      {navOpen && <div className="nav-backdrop" onClick={() => setNavOpen(false)} aria-hidden="true" />}
      {tab === "reading" && <ProjectScopeBar listCount={readingList.items.length} nodes={allNodesMap} list={readingList} onTab={goTab} />}

      <ErrorBoundary label={TAB_LABELS[tab]} resetKey={tab}>
      {isDiscoverTab(tab) ? (
        <PrismaView
          prisma={data.prisma}
          onFilterByRun={(runId) => {
            setActiveRunId(runId);
            setPrismaFilter("all");
            setTab("graph");
          }}
          onFilterUnverified={() => {
            setActiveRunId(null);
            setPrismaFilter("unverified");
            setTab("graph");
          }}
          onSelectPaper={showInGraph}
          onOpenQueue={() => setTab("queue")}
          pipeline={data.pipeline}
          onOpenStage={(stage) => {
            setMinStage(Math.max(2, stage));
            setStageOnly(false);
            setActiveRunId(null);
            setPrismaFilter("all");
            setIngestionFilter("all");
            setTab("graph");
          }}
          onOpenScreening={() => setTab("screen")}
          active={tab}
          onOpenTab={goTab}
          screeningCount={data.partial === "core" ? null : admittedCount}
          triageCount={toFetchCount}
          section={prismaSection}
          onSection={setPrismaSection}
        >
          {tab === "screen" ? (
            <ScreeningTable
              onOpenPage={openPaperPage}
              candidates={candidateNodes}
              lensNames={lensNames}
              readingListIds={readingList.ids}
              readingListTags={readingList.tagsById}
              admissionRule={data.admission_rule}
              allNodes={allNodesMap}
              weights={data.relevance_weights}
              decisions={screeningDecisions}
              onDecide={decideCandidate}
              onExport={exportScreeningDecisions}
              sync={screeningSync}
              onSubmitPasscode={(code) => void flushScreening(code)}
              onRetrySave={() => void flushScreening()}
              onRetryLoad={retryScreeningLoad}
              onApply={() => void applyScreening()}
              onShowInGraph={showInGraph}
            />
          ) : tab === "queue" ? (
            <QueueTable
              onOpenPage={openPaperPage}
              missingAbstracts={data.missing_abstracts}
              lensNames={lensNames}
              relevanceWeights={data.relevance_weights}
              nodes={queueNodes}
              libLinks={libLinks}
              onSelectPaper={showInGraph}
              onZoteroSynced={noteZoteroCheck}
              zoteroJobs={zoteroJobs}
              onResynced={refreshLiveZotero}
              readingList={readingList}
            />
          ) : null}
        </PrismaView>
      ) : tab === "highlights" ? (
        <ReadLayout tab={tab} onTab={goTab}>
          <HighlightsView
            onOpenPage={openPaperPage}
            nodes={allNodesMap}
            paperId={selectedId}
            onSelectPaper={setSelectedId}
            onOpenInGraph={showInGraph}
          />
        </ReadLayout>
      ) : tab === "learn" ? (
        <ReadLayout tab={tab} onTab={goTab}>
          <Suspense fallback={<div className="learn-loading">Loading the lessons...</div>}>
            <LearnView
              lessonId={lesson}
              onOpenLesson={setLesson}
              findPaper={(id) => {
                const n = allNodesMap.get(id);
                return n ? { title: n.title, doi: n.doi, zoteroPdfKey: n.zotero_pdf_key, zoteroPdfSynced: n.zotero_pdf_synced, authors: n.authors, year: n.year } : undefined;
              }}
            />
          </Suspense>
        </ReadLayout>
      ) : tab === "memory" ? (
        <ReadLayout tab={tab} onTab={goTab}>
          <Suspense fallback={<div className="learn-loading">Loading your prompts...</div>}>
            <MemoryView nodes={allNodesMap} review={review} onReview={setReview} onOpenPage={openPaperPage} onOpenReader={openReader} />
          </Suspense>
        </ReadLayout>
      ) : tab === "evidence" ? (
        <EvidenceTable nodes={libraryNodes} onOpenPage={openPaperPage} />
      ) : tab === "thesis" ? (
        <ThesisIdeaView />
      ) : tab === "write" ? (
        <Suspense fallback={<div className="learn-loading">Loading your drafts...</div>}>
          <WriteView draftId={draft} onOpen={setDraft} />
        </Suspense>
      ) : tab === "paper" && reader && selectedId ? (
        <FocusReadingPage
          paperId={selectedId}
          paper={selectedPaper}
          at={readerAt}
          mark={mark}
          backLabel={readerFromPage ? "Paper" : TAB_LABELS[pageFrom]}
          onBack={() => {
            setReader(false);
            setReaderAt(null);
            setMark(null);
            if (!readerFromPage) setTab(pageFrom);
          }}
        />
      ) : tab === "paper" ? (
        selectedPaper ? (
          <PaperPage
            paper={selectedPaper}
            allNodes={allNodesMap}
            edges={data.edges}
            backLabel={TAB_LABELS[pageFrom]}
            onBack={() => setTab(pageFrom)}
            onOpenPaper={openPaperPage}
            onOpenReader={() => openReader(selectedPaper.id)}
            onOpenMark={(markId) => openReader(selectedPaper.id, null, markId)}
            mark={mark}
            onOpenHighlights={() => setTab("highlights")}
            onOpenInGraph={() => showInGraph(selectedPaper.id)}
            onDecide={selectedPaper.candidate ? (choice) => decideCandidate(selectedPaper.id, choice) : undefined}
            screeningChoice={screeningDecisions[selectedPaper.id]}
            screeningSync={screeningSync}
            onOpenScreening={selectedPaper.candidate ? () => setTab("screen") : undefined}
            readingList={readingList}
          />
        ) : (
          <div style={{ padding: 32, color: "var(--ink-faint)" }}>
            No paper selected.{" "}
            <button className="tab-btn" onClick={() => setTab("graph")}>
              Back to the graph
            </button>
          </div>
        )
      ) : tab === "reading" && projectNav.project ? (
        <ReadLayout tab={tab} onTab={goTab} onReview={startReview}>
          <ProjectView
            list={readingList}
            nodes={allNodesMap}
            papersPending={data.partial === "core" && bgStatus.kind !== "error"}
            onOpenPage={openPaperPage}
            onOpenReader={openReader}
            onSelectPaper={showInGraph}
          />
        </ReadLayout>
      ) : tab === "reading" ? (
        <ReadLayout tab={tab} onTab={goTab} onReview={startReview}>
          <ReadingListTable
            onOpenPage={openPaperPage}
            onOpenReader={openReader}
            list={readingList}
            nodes={allNodesMap}
            lensNames={lensNames}
            relevanceWeights={data.relevance_weights}
            libLinks={libLinks}
            onSelectPaper={showInGraph}
          />
        </ReadLayout>
      ) : (
        <div className={`workspace browse ${hasInspector ? "" : "no-inspector"} ${filtersOpen ? "" : "no-sidebar"}`}>
          {filtersOpen && <div className="sidebar-backdrop" onClick={graphSidebar.close} aria-hidden="true" />}
          <aside id={graphSidebar.id} className={`sidebar fs-graph browse-side ${filtersOpen ? "open" : ""}`} aria-label="Browse sidebar">
            <div className="sidebar-drawer-head">
              <strong>Search and filters</strong>
              <button type="button" className="pill active" onClick={graphSidebar.close}>
                {authorsMode && authorGraph
                  ? `Show ${(isTable ? tableAuthorCount : authorGraph.shown.length).toLocaleString()} authors`
                  : `Show ${(isTable ? tableNodes : filteredNodes).length.toLocaleString()} works`}
              </button>
            </div>
            <div className="browse-side-top">
              <button type="button" className="proj-side-close browse-side-close" aria-expanded={true} aria-controls={graphSidebar.id} title="Close the sidebar" aria-label="Close the sidebar" onClick={closeBrowseSide}>
                «
              </button>
            </div>
            {authorsMode && authorGraph && authorStatsMap && authorIndex ? (
              <AuthorsBlock
                search={findBox}
                graph={authorGraph}
                topN={aTopEffective}
                minPapers={aPapers}
                linksPerAuthor={aLinks}
                minWeight={aMinW}
                sizeBy={authorSizeBy}
                onSizeBy={setSizeBy}
                credit={aCredit}
                onCredit={setACredit}
                table={isTable}
                isDefault={aCredit === "full" && (isTable ? aPapers === DEFAULT_AUTHOR_OPTIONS.minPapers : aTop === null && aPapers === DEFAULT_AUTHOR_OPTIONS.minPapers && aLinks === DEFAULT_AUTHOR_OPTIONS.linksPerAuthor && aMinW === DEFAULT_AUTHOR_OPTIONS.minWeight)}
                selectedId={selectedAuthor}
                onTopN={(n) => setATop(n === defaultTop(isPhone) ? null : n)}
                onMinPapers={setAPapers}
                onLinksPerAuthor={setALinks}
                onMinWeight={setAMinW}
                onReset={() => {
                  setAPapers(DEFAULT_AUTHOR_OPTIONS.minPapers);
                  setACredit("full");
                  if (isTable) return;
                  setATop(null);
                  setAPapers(DEFAULT_AUTHOR_OPTIONS.minPapers);
                  setALinks(DEFAULT_AUTHOR_OPTIONS.linksPerAuthor);
                  setAMinW(DEFAULT_AUTHOR_OPTIONS.minWeight);
                }}
                onPick={onAuthorPick}
              />
            ) : (
              <div className="author-block papers-block">
                {findBox}
                {!isTable && !authorsMode && <PaperSizeBy sizeBy={sizeBy} onSizeBy={setSizeBy} />}
              </div>
            )}
            <FilterBlock count={graphFilterCount} onClear={clearGraphFilters}>
              <UnifiedFilterSections
                view="graph"
                pool={stageNodes}
                histPool={preProxNodes}
                filters={uf}
                onChange={setUf}
                lensNames={lensNames}
                readingListIds={readingList.ids}
                readingListTags={readingList.tagsById}
                relevanceWeights={data.relevance_weights}
                after={
                  <>
                  <FilterSection id="graph-admitted" title="Screening candidates" defaultOpen={false} count={admittedOnly ? 0 : 1}>
                    <label className="fs-check" title="Stage 2 shows only candidates the admission rule lets into Screening. Turn off to draw held back ones too.">
                      <input type="checkbox" checked={admittedOnly} onChange={(e) => setAdmittedOnly(e.target.checked)} />
                      Admitted only (hide held back candidates)
                    </label>
                  </FilterSection>
                  {data.prisma?.provenance_audit && (
                    <FilterSection id="graph-provenance" title="PRISMA provenance" defaultOpen={false} count={prismaFilter !== "all" ? 1 : 0}>
                      <div className="pill-group">
                  <button
                    className={`pill ${prismaFilter === "verified" ? "active" : ""}`}
                    onClick={() => setPrismaFilter(prismaFilter === "verified" ? "all" : "verified")}
                    title="Papers retrieved by formal PRISMA-S DB search or verified citation chain"
                  >
                    ✓ Verified ({data.prisma.provenance_audit.database_verified + data.prisma.provenance_audit.citation_verified})
                  </button>
                  <button
                    className={`pill ${prismaFilter === "unverified" ? "active" : ""}`}
                    onClick={() => setPrismaFilter(prismaFilter === "unverified" ? "all" : "unverified")}
                    title="Papers only from curated_map / hand-search (not yet retrieved by formal PRISMA-S search)"
                  >
                    ⚠ Unverified ({data.prisma.provenance_audit.unverified_curated_only})
                  </button>
                      </div>
                    </FilterSection>
                  )}
                  <FilterSection id="graph-venues" title="Venues" defaultOpen={false} count={selectedVenues.size}>
                    {selectedVenues.size > 0 && (
                      <button className="as-link" style={{ marginBottom: 6 }} onClick={() => setSelectedVenues(new Set())}>
                        Clear {selectedVenues.size} venue{selectedVenues.size === 1 ? "" : "s"}
                      </button>
                    )}
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {venueGroups.map((grp) => {
                    const isCollapsed = collapsedClusters.has(grp.id);
                    const keys = grp.items.map((it) => it.key);
                    const selectedInGroup = keys.filter((k) => selectedVenues.has(k)).length;
                    const allSelected = selectedInGroup === keys.length && keys.length > 0;
                    return (
                      <div
                        key={grp.id}
                        style={{
                          borderLeft: "2px solid var(--border)",
                          paddingLeft: 8,
                        }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 4, marginBottom: isCollapsed ? 0 : 4 }}>
                          <button
                            onClick={() => toggleClusterCollapse(grp.id)}
                            style={{
                              background: "none",
                              border: "none",
                              padding: 0,
                              cursor: "pointer",
                              fontSize: 11,
                              fontWeight: 600,
                              color: "var(--ink-muted)",
                              display: "flex",
                              alignItems: "center",
                              gap: 4,
                              fontFamily: "inherit",
                            }}
                          >
                            <span style={{ fontSize: 9 }}>{isCollapsed ? "▸" : "▾"}</span>
                            <span>{grp.label}</span>
                            <span className="mono" style={{ fontSize: 10, color: "var(--ink-faint)" }}>
                              ({grp.total})
                            </span>
                            {selectedInGroup > 0 && (
                              <span style={{ fontSize: 10, color: "var(--accent)", fontWeight: 700 }}>
                                · {selectedInGroup}
                              </span>
                            )}
                          </button>
                          <button
                            className={`pill ${allSelected ? "active" : ""}`}
                            style={{ padding: "0 5px", fontSize: 9.5 }}
                            onClick={() => toggleVenueCluster(keys)}
                            title={allSelected ? `Deselect all ${grp.label}` : `Select all ${grp.label}`}
                          >
                            {allSelected ? "All ✓" : "All"}
                          </button>
                        </div>

                        {!isCollapsed && (
                          <div className="pill-group" style={{ gap: 4 }}>
                            {grp.items.map((it) => (
                              <button
                                key={it.key}
                                className={`pill ${selectedVenues.has(it.key) ? "active" : ""}`}
                                style={{ fontSize: 11, padding: "2px 7px" }}
                                onClick={() => toggleVenue(it.key)}
                              >
                                {it.key} ({it.count})
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
                  </FilterSection>
                  </>
                }
              />
            </FilterBlock>

            <div className="browse-ledger">
              <strong>Token Spend Ledger:</strong> {data.stats.budget.total_runs} runs · ${data.stats.budget.total_usd.toFixed(2)}
            </div>
          </aside>

          <main className="canvas-area">
            <div className="browse-top">
              <BrowseHeader
                view={graphView}
                onView={setGraphView}
                isTable={isTable}
                onDisplay={(d) => setTab(tabOfDisplay(d))}
                summary={browseSummary}
                sideClosed={!filtersOpen}
                sideId={graphSidebar.id}
                onOpenSide={openBrowseSide}
                filtered={graphFilterCount > 0 || search.trim() !== ""}
              />
              <StageRow stages={pipeline} minStage={minStage} stageOnly={stageOnly} onPick={pickStage} glyph={renderStageGlyph} />
            </div>

            {activeRun && (
              <div className="lineage-banner" style={{ background: "#f0fdf4", borderBottomColor: "#bbf7d0" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                  <div>
                    <strong>PRISMA Run Filter:</strong> <span className="mono">{activeRun.id}</span> ({sourceLabel(activeRun.source)},{" "}
                    {activeRun.date}) — “{activeRun.query}”
                  </div>
                  <button className="close-btn" onClick={() => setActiveRunId(null)}>
                    Clear Run Filter
                  </button>
                </div>
              </div>
            )}

            {isTable ? (
              authorsMode ? (
                authorStatsMap ? (
                  <AuthorTable
                    onCount={onTableCount}
                    stats={authorStatsMap}
                    credit={aCredit}
                    minPapers={aPapers}
                    selectedId={selectedIdentity ? selectedAuthor : null}
                    onSelect={(id) => (id ? selectAuthor(id) : clearAuthor())}
                  />
                ) : (
                  <div className="graph-wrap" />
                )
              ) : (
                <LibraryTable
                  onCount={onTableCount}
                  onOpenPage={openPaperPage}
                  nodes={tableNodes}
                  allNodes={allNodesMap}
                  libLinks={libLinks}
                  pipeline={data.pipeline ?? []}
                  weights={data.relevance_weights}
                  readingList={readingList}
                  onZoteroSynced={noteZoteroCheck}
                  zoteroJobs={zoteroJobs}
                  onResynced={refreshLiveZotero}
                  onShowInGraph={showInGraph}
                />
              )
            ) : authorsMode ? (
              authorGraph && authorIndex ? (
                <AuthorGraph
                  graph={authorGraph}
                  works={filteredNodes}
                  edges={data.edges}
                  index={authorIndex}
                  nodesById={allNodesMap}
                  minWeight={aMinW}
                  sizeBy={authorSizeBy}
                  selectedId={selectedIdentity ? selectedAuthor : null}
                  withId={withIdentity ? withAuthor : null}
                  onSelectAuthor={selectAuthor}
                  onSelectPair={selectAuthor}
                  onClear={clearAuthor}
                  highlight={authorHighlight}
                  centreOn={centreOn}
                  footer={authorKey}
                />
              ) : (
                <div className="graph-wrap" />
              )
            ) : (
              <AncestryGraph
                nodes={filteredNodes}
                edges={data.edges}
                selectedId={selectedId}
                sizeBy={sizeBy}
                onSelect={setSelectedId}
                highlight={paperHighlight}
                centreOn={centreOn}
                footer={paperKey}
              />
            )}
          </main>

          {authorsMode && selectedIdentity && authorIndex && (
            <AuthorInspector
              identity={selectedIdentity}
              stat={authorStatsMap?.get(selectedIdentity.id) ?? null}
              withIdentity={withIdentity}
              works={filteredNodes}
              edges={data.edges}
              index={authorIndex}
              nodesById={allNodesMap}
              stageGlyph={renderStageGlyph}
              onSelectAuthor={selectAuthor}
              onSelectPair={selectAuthor}
              onClearPair={() => setWithAuthor(null)}
              onClose={clearAuthor}
              onOpenPaper={openPaperPage}
            />
          )}

          {!authorsMode && selectedPaper && !isTable && (
            <ErrorBoundary label="paper inspector" resetKey={selectedPaper.id} compact onReset={() => setSelectedId(null)}>
              <PaperInspector
                paper={selectedPaper}
                allNodes={allNodesMap}
                edges={data.edges}
                onClose={() => setSelectedId(null)}
                onSelectPaper={setSelectedId}
                onZoteroSynced={(patch) => noteZoteroCheck(selectedPaper.id, patch)}
                zoteroJob={zoteroJobs.latest}
                onResynced={(job) => {
                  refreshLiveZotero();
                  zoteroJobs.refresh(job ?? undefined);
                }}
                screeningChoice={screeningDecisions[selectedPaper.id]}
                onDecide={selectedPaper.candidate ? (choice) => decideCandidate(selectedPaper.id, choice) : undefined}
                readingList={readingList}
                onOpenHighlights={() => setTab("highlights")}
                onOpenPage={() => openPaperPage(selectedPaper.id)}
                onOpenMark={(markId) => openReader(selectedPaper.id, null, markId)}
              />
            </ErrorBoundary>
          )}
        </div>
      )}
      </ErrorBoundary>
      <ReadingListNotice list={readingList} />
      <MemoryHost nodes={allNodesMap} />
      <RevealStatus />
    </div>
    </CatalogueContext.Provider>
    </ReadingListContext.Provider>
    </AbstractHighlightsContext.Provider>
  );
};
