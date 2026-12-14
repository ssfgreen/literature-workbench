import React, { useCallback, useEffect, useState } from "react";
import type { PipelineStage, PrismaSummary } from "../types";
import { requestQueueView } from "../utils/queueView";
import { NewSearchModal, SearchJobsList } from "./NewSearchPanel";
import { PlusIcon } from "./ActionIcons";
import { isActiveJob, useJobs } from "../utils/jobs";
import type { SearchJob } from "../utils/searchJobs";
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
  /** Discover: which of its pages is open. Searches is this view's own; Screening and Triage come in as children. */
  active?: DiscoverTab;
  onOpenTab?: (tab: DiscoverTab) => void;
  /** Candidates waiting in Screening, for its entry in the sidebar; null while they load. */
  screeningCount?: number | null;
  /** The Screening or Triage page, shown beside the sidebar when one of them is open. */
  children?: React.ReactNode;
}

export type DiscoverTab = "prisma" | "screen" | "queue";

type PrismaSection = "log" | "pipeline" | "coverage";

/**
 * The Searches page: the PRISMA-S run log (with searches under way), the pipeline and provenance
 * audit, and the coverage matrix. Each section is its own component under ./prisma/.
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
  children,
}) => {
  const [section, setSection] = useState<PrismaSection>("log");
  const [searchOpen, setSearchOpen] = useState(false);
  const [queuedNote, setQueuedNote] = useState<string | null>(null);
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);
  const hitView = useHitView();
  // The recent search jobs, polled while this page is open (shown at the top of the Log).
  const searchJobs = useJobs<SearchJob>("search", 10);
  const [scrollToRunId, setScrollToRunId] = useState<string | null>(null);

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
  const sections: { key: PrismaSection; label: string; hint: string; count?: number }[] = [
    { key: "log", label: "Log", hint: "Every PRISMA-S search run and the records it returned, with any search under way at the top", count: runs.length },
    { key: "pipeline", label: "Pipeline", hint: "Provenance audit and the path from identified to synthesised", count: pipeline?.length },
    { key: "coverage", label: "Coverage", hint: "Lens by channel coverage and recall", count: coverage_matrix.length },
  ];
  const activeSearches = searchJobs.jobs.filter((j) => isActiveJob(j) && !j.stale).length;
  const knownRunIds = new Set(runs.map((r) => r.id));
  const onSearches = active === "prisma";
  const candidatePages: { key: DiscoverTab; label: string; hint: string; count?: number | null }[] = [
    { key: "screen", label: "Screening", hint: "Include or exclude the candidates the searches found", count: screeningCount },
    { key: "queue", label: "Triage", hint: "Fetch full texts and abstracts for the library's works" },
  ];

  return (
    <div className="prisma-layout discover-layout">
      <nav className="sidebar prisma-nav" aria-label="PRISMA and audit sections">
        <button
          type="button"
          className="new-search-btn"
          data-testid="new-search-open"
          onClick={() => setSearchOpen(true)}
          title="Submit a query: a worker searches, records the run and screens the results"
        >
          <PlusIcon />
          <span>New search</span>
          {activeSearches > 0 && (
            <span className="mono" title={`${activeSearches} under way`}>
              {activeSearches}
            </span>
          )}
        </button>
        <h3>Searches</h3>
        {sections.map((s) => (
          <button
            key={s.key}
            className={`prisma-nav-btn ${onSearches && section === s.key ? "active" : ""}`}
            aria-current={onSearches && section === s.key ? "page" : undefined}
            onClick={() => {
              setSection(s.key);
              onOpenTab?.("prisma");
            }}
            title={s.hint}
          >
            <span>{s.label}</span>
            {s.count !== undefined && <span className="mono">{s.count.toLocaleString()}</span>}
          </button>
        ))}
        {onOpenTab && (
          <>
            <h3 className="discover-nav-group">Candidates</h3>
            {candidatePages.map((p) => (
              <button
                key={p.key}
                className={`prisma-nav-btn ${active === p.key ? "active" : ""}`}
                aria-current={active === p.key ? "page" : undefined}
                onClick={() => onOpenTab(p.key)}
                title={p.hint}
              >
                <span>{p.label}</span>
                {p.count !== undefined && <span className="mono">{p.count === null ? "…" : p.count.toLocaleString()}</span>}
              </button>
            ))}
          </>
        )}
      </nav>
      {!onSearches ? (
        <div className="discover-main">{children}</div>
      ) : !prisma ? (
        <div className="queue-view prisma-main">
          <h2>PRISMA 2020 &amp; Search Audit</h2>
          <p style={{ color: "var(--ink-faint)" }}>
            No PRISMA metadata in <code>graph.json</code> yet. Run{" "}
            <code>npm run lit -- prisma run-protocol && npm run lit -- export</code>.
          </p>
        </div>
      ) : (
      <div className="queue-view prisma-main">
      <div style={{ maxWidth: 1240 }}>
      <div style={{ marginBottom: 18 }}>
        <h2 style={{ margin: 0, fontFamily: "var(--font-serif)", fontSize: 20 }}>
          PRISMA 2020 Flow, Provenance Verification &amp; Pipeline Inspector
        </h2>
      </div>


      {section === "pipeline" && audit && <ProvenanceAudit audit={audit} onFilterUnverified={onFilterUnverified} />}

      {section === "pipeline" && pipeline && pipeline.length > 0 && (
        <PipelinePath pipeline={pipeline} onOpenStage={onOpenStage} onOpenScreening={onOpenScreening} onOpenQueue={onOpenQueue} />
      )}

      {/* PRISMA-S Search Run Registry with Click-to-Inspect Full Responses */}
      {section === "log" && (
      <div style={{ marginBottom: 28 }}>
        {queuedNote && (
          <div data-testid="ns-status" role="status" style={{ fontSize: 12, fontWeight: 500, color: "#065f46", marginBottom: 8, display: "flex", gap: 8, alignItems: "baseline" }}>
            ✓ {queuedNote}
            <button type="button" className="pill" style={{ fontSize: 11, padding: "1px 8px" }} onClick={() => setQueuedNote(null)}>
              Dismiss
            </button>
          </div>
        )}
        <SearchJobsList
          jobs={searchJobs}
          knownRunIds={knownRunIds}
          onOpenRun={openRunInLog}
          onOpenScreening={onOpenScreening}
          onOpenMissingAbstracts={() => {
            requestQueueView("missing_abstract");
            onOpenQueue();
          }}
        />
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", flexWrap: "wrap", gap: 8, marginBottom: 8 }}>
          <div>
            <h3 style={{ margin: 0, fontFamily: "var(--font-serif)", fontSize: 16 }}>
              PRISMA-S Search Run Log — Click Any Run to Inspect Full Responses ({runs.length} Runs)
            </h3>
            <div style={{ fontSize: 11.5, color: "var(--ink-faint)", marginTop: 2 }}>
              Click any row to open all returned papers (corpus matches &amp; candidates at the top, auto-rejected
              below), then click any paper to inspect its pulled API metadata &amp; screening trace.
            </div>
          </div>
        </div>

        <RunTable
          runs={runs}
          expandedRunId={expandedRunId}
          onToggleRun={toggleRun}
          view={hitView}
          onFilterByRun={onFilterByRun}
          onSelectPaper={onSelectPaper}
        />
      </div>
      )}

      {section === "coverage" && <CoverageMatrix rows={coverage_matrix} />}
      </div>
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
  );
};
