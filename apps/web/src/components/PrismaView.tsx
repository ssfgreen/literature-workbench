import React, { useCallback, useEffect, useMemo, useState } from "react";
import type { PipelineStage, PrismaSummary } from "../types";
import { requestQueueView } from "../utils/queueView";
import { NewSearchModal, SearchJobsList, earlierSearchCount } from "./NewSearchPanel";
import { isActiveJob, plural, useJobs } from "../utils/jobs";
import type { SearchJob } from "../utils/searchJobs";
import { useFilterSidebar } from "./FilterSidebar";
import { DiscoverChromeContext, DiscoverHead, type DiscoverChrome } from "./DiscoverParts";
import { CoverageMatrix } from "./prisma/CoverageMatrix";
import { PipelinePath } from "./prisma/PipelinePath";
import { ProvenanceAudit } from "./prisma/ProvenanceAudit";
import { RunTable, useHitView } from "./prisma/RunTable";

interface Props {
  prisma?: PrismaSummary;
  onFilterByRun: (runId: string) => void;
  onFilterUnverified: () => void;
  onSelectPaper: (id: string) => void;
  onOpenQueue: () => void;
  pipeline?: PipelineStage[];
  onOpenStage?: (stage: number) => void;
  onOpenScreening?: () => void;
  /** Discover: which of its pages is open. The Log is this view's own; Screening and Triage come in as children. */
  active?: DiscoverTab;
  onOpenTab?: (tab: DiscoverTab) => void;
  /** Candidates waiting in Screening, for its entry in the sidebar; null while they load. */
  screeningCount?: number | null;
  /** Works still to fetch, for Triage's entry in the sidebar. */
  triageCount?: number | null;
  /** The Log, or one of the two search audit pages reached from it (and from the top bar's "..." menu). */
  section?: PrismaSection;
  onSection?: (section: PrismaSection) => void;
  /** The Screening or Triage page, shown beside the sidebar when one of them is open. */
  children?: React.ReactNode;
}

export type DiscoverTab = "prisma" | "screen" | "queue";

export type PrismaSection = "log" | "pipeline" | "coverage";

const SIDE_OPEN_KEY = "lit.discoverSideOpen";

/**
 * Discover: the sidebar (Candidates, then Searches, then the page's Filter block) beside the page. The Log
 * page is this view's own, with the pipeline and coverage audit pages behind it; Screening and Triage come
 * in as children. Each audit section is its own component under ./prisma/.
 */
export const PrismaView: React.FC<Props> = ({
  prisma,
  onFilterByRun,
  onFilterUnverified,
  onSelectPaper,
  onOpenQueue,
  pipeline,
  onOpenStage,
  onOpenScreening,
  active = "prisma",
  onOpenTab,
  screeningCount,
  triageCount,
  section: sectionProp,
  onSection,
  children,
}) => {
  const [ownSection, setOwnSection] = useState<PrismaSection>("log");
  const section = sectionProp ?? ownSection;
  const setSection = (s: PrismaSection) => {
    setOwnSection(s);
    onSection?.(s);
  };
  const [searchOpen, setSearchOpen] = useState(false);
  const [queuedNote, setQueuedNote] = useState<string | null>(null);
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);
  const [showEarlier, setShowEarlier] = useState(false);
  const hitView = useHitView();
  // The recent search jobs, polled while this page is open (shown at the top of the Log).
  const searchJobs = useJobs<SearchJob>("search", 10);
  const [scrollToRunId, setScrollToRunId] = useState<string | null>(null);

  // The sidebar: open or closed as you last left it on a wide screen (its own setting), a drawer on a phone.
  const side = useFilterSidebar(SIDE_OPEN_KEY);
  const [filterSlot, setFilterSlot] = useState<HTMLElement | null>(null);
  const closeSide = useCallback(() => {
    side.close();
    requestAnimationFrame(() => document.querySelector<HTMLElement>(".discover-side-open")?.focus());
  }, [side.close]);
  const openSide = useCallback(() => {
    side.show();
    requestAnimationFrame(() => document.querySelector<HTMLElement>(side.phone ? ".discover-side .sidebar-drawer-head button" : ".discover-side-close")?.focus());
  }, [side.show, side.phone]);
  const chrome = useMemo<DiscoverChrome>(() => ({ sideOpen: side.open, sideId: side.id, openSide, filterSlot }), [side.open, side.id, openSide, filterSlot]);
  // On a phone the drawer closes with Escape, and once you pick a page.
  useEffect(() => {
    if (!side.open || !side.phone) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && closeSide();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [side.open, side.phone, closeSide]);
  const leaveDrawer = () => {
    if (side.phone) side.close();
  };

  // A finished search job links to its run: open the Log with that run expanded and bring it into view.
  const openRunInLog = (runId: string) => {
    onOpenTab?.("prisma");
    setSection("log");
    setExpandedRunId(runId);
    setScrollToRunId(runId);
  };
  useEffect(() => {
    if (section !== "log" || !scrollToRunId) return;
    document.getElementById(`prisma-run-${scrollToRunId}`)?.scrollIntoView({ block: "start" });
    setScrollToRunId(null);
  }, [section, scrollToRunId]);

  const closeSearch = useCallback(() => setSearchOpen(false), []);
  const toggleRun = (runId: string) => setExpandedRunId((cur) => (cur === runId ? null : runId));

  const { coverage_matrix = [], runs = [], provenance_audit: audit } = prisma ?? {};
  const activeSearches = searchJobs.jobs.filter((j) => isActiveJob(j) && !j.stale).length;
  const knownRunIds = useMemo(() => new Set(runs.map((r) => r.id)), [runs]);
  const earlierCount = earlierSearchCount(searchJobs, knownRunIds);
  const onSearches = active === "prisma";
  const candidatePages: { key: DiscoverTab; label: string; hint: string; count?: number | null }[] = [
    { key: "screen", label: "Screening", hint: "Include or exclude the candidates the searches found", count: screeningCount },
    { key: "queue", label: "Triage", hint: "Fetch full texts and abstracts for the library's works", count: triageCount },
  ];
  const navBtn = (key: string, label: string, hint: string, count: number | null | undefined, on: boolean, onClick: () => void) => (
    <button key={key} type="button" className={`prisma-nav-btn ${on ? "active" : ""}`} aria-current={on ? "page" : undefined} onClick={onClick} title={hint}>
      <span>{label}</span>
      {count !== undefined && <span className="mono">{count === null ? "…" : count.toLocaleString()}</span>}
    </button>
  );
  const openLog = () => {
    setSection("log");
    onOpenTab?.("prisma");
    leaveDrawer();
  };
  const backToLog = (
    <button type="button" className="bs-link discover-back" onClick={() => setSection("log")}>
      ← Log
    </button>
  );

  return (
    <DiscoverChromeContext.Provider value={chrome}>
      <div className={`prisma-layout discover-layout ${side.open ? "" : "side-closed"}`}>
        {side.open && side.phone && <div className="sidebar-backdrop discover-backdrop" onClick={side.close} aria-hidden="true" />}
        <aside id={side.id} className={`sidebar discover-side browse-side ${side.open ? "open" : ""}`} aria-label="Discover sidebar" hidden={!side.open}>
          <div className="sidebar-drawer-head">
            <strong>Discover</strong>
            <button type="button" className="pill active" onClick={side.close}>
              Done
            </button>
          </div>
          <div className="browse-side-top">
            <button
              type="button"
              className="proj-side-close discover-side-close"
              aria-expanded={true}
              aria-controls={side.id}
              title="Close the sidebar"
              aria-label="Close the sidebar"
              onClick={closeSide}
            >
              «
            </button>
          </div>
          <nav className="discover-nav" aria-label="Discover pages">
            {onOpenTab && (
              <>
                <h3>Candidates</h3>
                {candidatePages.map((p) =>
                  navBtn(p.key, p.label, p.hint, p.count, active === p.key, () => {
                    onOpenTab(p.key);
                    leaveDrawer();
                  })
                )}
              </>
            )}
            <h3 className="discover-nav-group">Searches</h3>
            <button
              type="button"
              className="new-search-btn"
              data-testid="new-search-open"
              onClick={() => {
                setSearchOpen(true);
                leaveDrawer();
              }}
              title="Submit a query: a worker searches, records the run and screens the results"
            >
              + New search
              {activeSearches > 0 && (
                <span className="mono" title={`${activeSearches} under way`}>
                  {activeSearches}
                </span>
              )}
            </button>
            {navBtn(
              "log",
              "Log",
              "Every PRISMA-S search run and the records it returned, with any search under way at the top",
              runs.length,
              onSearches && section === "log",
              openLog
            )}
          </nav>
          {/* Screening and Triage put their Filter block here. */}
          <div ref={setFilterSlot} className="discover-filter-slot" />
        </aside>
        {!onSearches ? (
          <div className="discover-main">{children}</div>
        ) : !prisma ? (
          <div className="queue-view prisma-main discover-page">
            <DiscoverHead title="Search log" />
            <p className="discover-note">
              No PRISMA metadata in <code>graph.json</code> yet. Run <code>npm run lit -- prisma run-protocol && npm run lit -- export</code>.
            </p>
          </div>
        ) : (
          <div className="queue-view prisma-main discover-page">
            {section === "log" && (
              <>
                <DiscoverHead title="Search log" summary={plural(runs.length, "run")}>
                  <span className="discover-audit-links">
                    <button type="button" className="bs-link" onClick={() => setSection("pipeline")} title="Provenance audit and the path from identified to synthesised">
                      Pipeline
                    </button>
                    <span aria-hidden="true">·</span>
                    <button type="button" className="bs-link" onClick={() => setSection("coverage")} title="Lens by channel coverage and recall">
                      Coverage
                    </button>
                  </span>
                  {earlierCount > 0 && (
                    <button type="button" className="bs-link" data-testid="search-jobs-earlier" onClick={() => setShowEarlier((v) => !v)} aria-expanded={showEarlier}>
                      {showEarlier ? "Hide earlier searches" : `Show ${plural(earlierCount, "earlier search", "earlier searches")}`}
                    </button>
                  )}
                </DiscoverHead>
                {queuedNote && (
                  <div data-testid="ns-status" role="status" className="discover-line is-good">
                    ✓ {queuedNote}
                    <button type="button" className="bs-link" onClick={() => setQueuedNote(null)}>
                      Dismiss
                    </button>
                  </div>
                )}
                <SearchJobsList
                  jobs={searchJobs}
                  knownRunIds={knownRunIds}
                  showEarlier={showEarlier}
                  onOpenRun={openRunInLog}
                  onOpenScreening={onOpenScreening}
                  onOpenMissingAbstracts={() => {
                    requestQueueView("missing_abstract");
                    onOpenQueue();
                  }}
                />
                <p className="discover-note">Click a run to inspect what it returned.</p>
                <RunTable
                  runs={runs}
                  expandedRunId={expandedRunId}
                  onToggleRun={toggleRun}
                  view={hitView}
                  onFilterByRun={onFilterByRun}
                  onSelectPaper={onSelectPaper}
                />
              </>
            )}

            {section === "pipeline" && (
              <>
                <DiscoverHead title="Pipeline" summary={pipeline?.length ? plural(pipeline.length, "stage") : undefined}>
                  {backToLog}
                </DiscoverHead>
                <div className="discover-audit">
                  {audit && <ProvenanceAudit audit={audit} onFilterUnverified={onFilterUnverified} />}
                  {pipeline && pipeline.length > 0 && (
                    <PipelinePath pipeline={pipeline} onOpenStage={onOpenStage} onOpenScreening={onOpenScreening} onOpenQueue={onOpenQueue} />
                  )}
                </div>
              </>
            )}

            {section === "coverage" && (
              <>
                <DiscoverHead title="Coverage" summary={plural(coverage_matrix.length, "lens", "lenses")}>
                  {backToLog}
                </DiscoverHead>
                <div className="discover-audit">
                  <CoverageMatrix rows={coverage_matrix} />
                </div>
              </>
            )}
          </div>
        )}
        <NewSearchModal
          open={searchOpen}
          onClose={closeSearch}
          jobs={searchJobs}
          onQueued={(message) => {
            setQueuedNote(message);
            setSection("log");
            onOpenTab?.("prisma");
          }}
        />
      </div>
    </DiscoverChromeContext.Provider>
  );
};
