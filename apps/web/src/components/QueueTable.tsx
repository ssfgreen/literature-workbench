import React, { useMemo, useState } from "react";
import {
  DISCIPLINE_COLORS,
  formatSearchableRef,
  agentScreenOf,
  relevanceOf,
  stageOf,
  type MissingAbstractRecord,
  type PaperNode,
  type RelevancePart,
} from "../types";
import { formatOwnerReadLabel } from "../utils/viewerConfig";
import { useViewerConfig } from "../utils/useViewerConfig";
import { takeQueueViewRequest, type QueueViewMode } from "../utils/queueView";
import { keywordsOf, type LibraryLinkCounts } from "../utils/libraryLinks";
import { MissingAbstractList } from "./MissingAbstractList";
import { RelevanceBar } from "./RelevanceBadge";
import { FilterLayout, FilterSection, FilterToggle, SearchBox, useFilterSidebar } from "./FilterSidebar";
import { RelevanceAgentHeader, ScoreStrip } from "./AgentScore";
import { UnifiedFilterSections, useUnifiedCount } from "./UnifiedFilters";
import { useUnifiedFilters } from "../utils/filterStore";
import { SEARCH_PLACEHOLDER, matchesUnifiedFilters, searchTextOf } from "../utils/unifiedFilters";
import { compareByAgentKey } from "../utils/agentScore";
import { describeLibraryResync, triggerZoteroResync } from "../utils/zoteroResync";
import { zoteroStateOfPaper, type ZoteroJobsState } from "../utils/zoteroJobs";
import { ColumnLabel, hasColumnIcon } from "./ColumnLabel";
import { ZoteroOrFindIt, sourceRank } from "./FindItLinks";
import { ZoteroJobPanel, ZoteroStateBadge } from "./ZoteroJobPanel";
import { CheckIcon, CopyIcon, RefreshIcon } from "./ActionIcons";
import type { ZoteroSyncPatch } from "./PaperInspector";
import { projectTagStyle, ReadingListButton } from "./ReadingListTable";
import type { ReadingList } from "../utils/readingListStore";
import { VenueCell } from "./VenueTier";
import { WorkBadges } from "./WorkBadges";

interface Props {
  nodes: PaperNode[];
  libLinks: Map<string, LibraryLinkCounts>;
  onSelectPaper: (id: string) => void;
  /** Open the full paper page (abstract, tags and the broken-down extraction). */
  onOpenPage?: (id: string) => void;
  onZoteroSynced?: (paperId: string, patch: ZoteroSyncPatch) => void;
  readingList?: ReadingList;
  /** Records no source has an abstract for: not screened, listed here to be fetched. */
  missingAbstracts?: MissingAbstractRecord[];
  relevanceWeights?: Record<RelevancePart, { points: number; saturates_at: string }> | null;
  /** The latest Zotero import job (polled by App), and a way to refresh it after a resync. */
  zoteroJobs?: ZoteroJobsState;
  /** Called after a resync has written to the database, so that App reloads the live Zotero state. */
  onResynced?: () => void;
  /** Lens id to its display name, for the Lens filter. */
  lensNames?: Map<string, string>;
}

type TriageSortKey = "priority" | "venue" | "year" | "citations" | "ancestors" | "descendants" | "source" | "P";

export const QueueTable: React.FC<Props> = ({
  nodes,
  libLinks,
  onSelectPaper,
  onOpenPage,
  onZoteroSynced,
  readingList,
  missingAbstracts = [],
  relevanceWeights,
  zoteroJobs,
  onResynced,
  lensNames,
}) => {
  const viewerConfig = useViewerConfig();
  const [viewMode, setViewMode] = useState<QueueViewMode>(() => takeQueueViewRequest() ?? "to_get");
  const [sortBy, setSortBy] = useState<TriageSortKey>("priority");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [filters, setFilters] = useUnifiedFilters();
  const [query, setQuery] = useState("");
  const [rowStatus, setRowStatus] = useState<Record<string, string>>({});
  const [globalStatus, setGlobalStatus] = useState<{ text: string; tone: "info" | "ok" | "error" } | null>(null);
  const [resyncing, setResyncing] = useState(false);
  const latestJob = zoteroJobs?.latest ?? null;
  const [needPasscode, setNeedPasscode] = useState(false);
  const [passcodeInput, setPasscodeInput] = useState("");
  const [pendingPaper, setPendingPaper] = useState<PaperNode | null>(null);

  const copyRef = (n: PaperNode) => {
    navigator.clipboard?.writeText(formatSearchableRef(n)).then(() => {
      setCopiedId(n.id);
      setTimeout(() => setCopiedId((cur) => (cur === n.id ? null : cur)), 1500);
    });
  };

  const checkRowZotero = async (n: PaperNode, passcodeOverride?: string) => {
    setRowStatus((prev) => ({ ...prev, [n.id]: "Checking..." }));
    const res = await triggerZoteroResync(n, passcodeOverride);
    if (res.passcodeRequired) {
      setPendingPaper(n);
      setNeedPasscode(true);
      setRowStatus((prev) => ({ ...prev, [n.id]: "Enter passcode ↑" }));
      return;
    }
    setNeedPasscode(false);
    setPendingPaper(null);
    if (!res.ok) {
      setRowStatus((prev) => ({ ...prev, [n.id]: res.staticFallback ? "Needs the live site" : "Resync error" }));
      setGlobalStatus({ text: res.error || "The resync failed.", tone: "error" });
      return;
    }
    if (!res.zotero?.found) {
      setRowStatus((prev) => ({ ...prev, [n.id]: "Not in Zotero yet" }));
      return;
    }
    if (onZoteroSynced) {
      onZoteroSynced(n.id, {
        zotero_status: res.zotero.hasPdf ? "in_zotero_pdf" : "in_zotero_no_pdf",
        zotero_item_key: res.zotero.zoteroItemKey ?? undefined,
        zotero_pdf_synced: res.zotero.hasPdf && !res.zotero.pdfSyncedToCloud ? false : null,
        abstract: res.zotero.abstract && !n.abstract ? res.zotero.abstract : undefined,
      });
    }
    if (res.saved) onResynced?.();
    if (res.job) zoteroJobs?.refresh(res.job);
    // The badge in the Zotero column now says where the paper stands; this adds what the click did.
    const said = res.jobError
      ? "Import not started"
      : res.job && !res.jobExisting
        ? "Import queued"
        : res.job
          ? "Import already under way"
          : res.converted
            ? "Already converted"
            : !res.zotero.hasPdf
              ? "No PDF attached"
              : !res.zotero.pdfSyncedToCloud
                ? "PDF not uploaded yet"
                : "PDF in Zotero";
    setRowStatus((prev) => ({ ...prev, [n.id]: said }));
    if (res.jobError) setGlobalStatus({ text: res.jobError, tone: "error" });
  };

  const handleGlobalResync = async (passcodeOverride?: string) => {
    setGlobalStatus({ text: "Reading your Zotero library and matching it against the catalogue and the missing abstract list...", tone: "info" });
    setResyncing(true);
    const res = await triggerZoteroResync(undefined, passcodeOverride);
    setResyncing(false);
    if (res.passcodeRequired) {
      setPendingPaper(null);
      setNeedPasscode(true);
      setGlobalStatus({ text: "Enter your sync passcode below to resync with Zotero.", tone: "info" });
      return;
    }
    setNeedPasscode(false);
    if (!res.ok) {
      setGlobalStatus({ text: res.error || "The resync failed.", tone: "error" });
      return;
    }
    setGlobalStatus({ text: describeLibraryResync(res), tone: res.jobError ? "error" : "ok" });
    if (res.saved) onResynced?.();
    zoteroJobs?.refresh(res.job ?? undefined);
  };

  const submitPasscode = () => {
    const code = passcodeInput.trim();
    if (!code) return;
    if (pendingPaper) checkRowZotero(pendingPaper, code);
    else handleGlobalResync(code);
  };

  const modePool = useMemo(
    () =>
      viewMode === "missing_abstract"
        ? ([] as PaperNode[])
        : viewMode === "to_get"
        ? nodes.filter((n) => !n.markdown_path && n.work_type !== "book" && n.zotero_status !== "in_zotero_pdf")
        : viewMode === "in_zotero"
          ? nodes.filter((n) => !n.markdown_path && n.zotero_status === "in_zotero_pdf")
          : nodes,
    [nodes, viewMode]
  );
  const rows = useMemo(() => {
    const filtered = modePool;
    const scoreOf = (n: PaperNode) => relevanceOf(n)?.score ?? -1;
    const ancOf = (n: PaperNode) => libLinks.get(n.id)?.ancestors.length ?? 0;
    const descOf = (n: PaperNode) => libLinks.get(n.id)?.descendants.length ?? 0;
    const q = query.trim().toLowerCase();
    return filtered
      .filter((n) => matchesUnifiedFilters(n, filters, { view: "triage", readingListIds: readingList?.ids }) && (!q || searchTextOf(n).includes(q)))
      .sort((a, b) => {
      if (sortBy === "P")
        return compareByAgentKey({ score: agentScreenOf(a), relevance: scoreOf(a) }, { score: agentScreenOf(b), relevance: scoreOf(b) }, "P");
      if (sortBy === "citations") return (b.citation_count ?? -1) - (a.citation_count ?? -1) || scoreOf(b) - scoreOf(a);
      if (sortBy === "ancestors") return ancOf(b) - ancOf(a) || scoreOf(b) - scoreOf(a);
      if (sortBy === "descendants") return descOf(b) - descOf(a) || scoreOf(b) - scoreOf(a);
      if (sortBy === "year") return (b.year ?? 0) - (a.year ?? 0) || scoreOf(b) - scoreOf(a);
      if (sortBy === "source") return sourceRank(a) - sourceRank(b) || scoreOf(b) - scoreOf(a);
      if (sortBy === "venue") {
        const va = (a.venue ?? "").trim().toLowerCase();
        const vb = (b.venue ?? "").trim().toLowerCase();
        if (!va || !vb) return va ? -1 : vb ? 1 : scoreOf(b) - scoreOf(a);
        return va.localeCompare(vb) || scoreOf(b) - scoreOf(a);
      }
      return scoreOf(b) - scoreOf(a) || descOf(b) - descOf(a);
    });
  }, [modePool, libLinks, sortBy, filters, query, readingList?.ids]);

  const header = (key: TriageSortKey, label: string, title: string, align: "left" | "right" = "right") => (
    <th
      className={hasColumnIcon(label) ? "th-compact" : undefined}
      style={{ cursor: "pointer", textAlign: align, whiteSpace: "nowrap" }}
      title={`${title} Click to sort.`}
      onClick={() => setSortBy(key)}
    >
      <ColumnLabel label={label} /> {sortBy === key ? "▾" : ""}
    </th>
  );

  const sidebar = useFilterSidebar();
  const unified = useUnifiedCount("triage", filters, setFilters);
  const activeFilterCount = viewMode === "missing_abstract" ? 0 : unified.count;
  const clearFilters = unified.clear;

  return (
    <div className="queue-view">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 10 }}>
        <div>
          <h2 style={{ margin: 0, fontFamily: "var(--font-serif)", fontSize: 18 }}>
            {viewMode === "missing_abstract"
              ? `Missing Abstract: Fetch to Decide (${missingAbstracts.length.toLocaleString()})`
              : viewMode === "to_get"
              ? `Actually To Fetch (${rows.length})`
              : viewMode === "in_zotero"
                ? `Awaiting Conversion: PDF in Zotero, Not Converted Yet (${rows.length})`
                : `All Tracked Works (${rows.length})`}
          </h2>
          <div style={{ color: "var(--ink-faint)", fontSize: 12 }}>
            {viewMode === "missing_abstract"
              ? "Not screened for relevance. Fetch the PDF into Zotero (Zotero Connector), let Zotero desktop finish syncing, then click Resync Zotero: the import job reads the abstract from the PDF, and the record moves to Screening or is excluded."
              : viewMode === "in_zotero"
              ? "These have a PDF in Zotero that is not converted yet. Resync Zotero queues an import job that downloads and converts them (about a minute per PDF). A PDF that Zotero desktop has not finished uploading is skipped until it has."
              : viewMode === "to_get"
              ? "Not in Zotero yet, or in Zotero without a PDF. Save the PDF with Zotero Connector, let Zotero desktop sync, then click Resync Zotero."
              : "Every tracked work, with where it stands between Zotero and the converted full text."}
          </div>
          {globalStatus && (
            <div
              data-testid="resync-status"
              role="status"
              style={{
                fontSize: 11.5,
                color: globalStatus.tone === "error" ? "#991b1b" : globalStatus.tone === "ok" ? "#065f46" : "var(--ink-muted)",
                marginTop: 4,
                fontWeight: 500,
                maxWidth: 760,
              }}
            >
              {globalStatus.tone === "ok" ? "✓ " : ""}
              {globalStatus.text}
            </div>
          )}
          <ZoteroJobPanel job={latestJob} />
          {needPasscode && (
            <div
              style={{
                marginTop: 8,
                background: "#fffbeb",
                border: "1px solid #fcd34d",
                borderRadius: 6,
                padding: "7px 10px",
                fontSize: 11.5,
                display: "inline-flex",
                gap: 6,
                alignItems: "center",
                flexWrap: "wrap",
              }}
            >
              <strong>Sync passcode:</strong>
              <input
                type="password"
                autoFocus
                value={passcodeInput}
                onChange={(e) => setPasscodeInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") submitPasscode();
                }}
                placeholder="Enter passcode..."
                style={{
                  padding: "3px 7px",
                  borderRadius: 4,
                  border: "1px solid var(--border)",
                  fontSize: 11.5,
                  width: 160,
                }}
              />
              <button className="pill active" style={{ fontSize: 11 }} onClick={submitPasscode}>
                Unlock &amp; Sync
              </button>
            </div>
          )}
        </div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          <button
            className="pill"
            style={{ background: "#ecfdf5", borderColor: "#6ee7b7", color: "#065f46", fontWeight: 600 }}
            onClick={() => handleGlobalResync()}
            disabled={resyncing}
            title="Match your Zotero library against the catalogue and the missing abstract list, save the result, and queue an import job for PDFs that are ready"
          >
            {resyncing ? "↻ Resyncing..." : "↻ Resync Zotero"}
          </button>
        </div>
      </div>

      <div className="fs-toolbar">
        <FilterToggle state={sidebar} activeCount={activeFilterCount} />
        {viewMode !== "missing_abstract" && (
          <SearchBox value={query} onChange={setQuery} placeholder={SEARCH_PLACEHOLDER} />
        )}
        <div className="pill-group" role="group" aria-label="Which works">
          <button className={`pill ${viewMode === "to_get" ? "active" : ""}`} onClick={() => setViewMode("to_get")}>
            To fetch
          </button>
          <button className={`pill ${viewMode === "in_zotero" ? "active" : ""}`} onClick={() => setViewMode("in_zotero")}>
            Awaiting conversion
          </button>
          <button className={`pill ${viewMode === "all" ? "active" : ""}`} onClick={() => setViewMode("all")}>
            All works
          </button>
          <button
            className={`pill ${viewMode === "missing_abstract" ? "active" : ""}`}
            onClick={() => setViewMode("missing_abstract")}
            title="Records with no abstract in any source: not screened for relevance until you fetch them"
          >
            Missing abstract ({missingAbstracts.length.toLocaleString()})
          </button>
        </div>
      </div>

      <FilterLayout
        state={sidebar}
        activeCount={activeFilterCount}
        onClear={clearFilters}
        resultLabel={viewMode === "missing_abstract" ? undefined : `Show ${rows.length.toLocaleString()} works`}
        sidebar={
          <>
            {viewMode === "missing_abstract" ? (
              <FilterSection title="Missing abstract">
                <p className="fs-note">These records have no abstract yet, so they have no agent score or venue filter. They are listed by relevance.</p>
              </FilterSection>
            ) : (
              <UnifiedFilterSections
                view="triage"
                pool={modePool}
                filters={filters}
                onChange={setFilters}
                lensNames={lensNames}
                readingListIds={readingList?.ids}
                relevanceWeights={relevanceWeights}
              />
            )}
          </>
        }
      >
      {viewMode === "missing_abstract" && (
        <MissingAbstractList records={missingAbstracts} sortBy={sortBy} onSortChange={setSortBy} job={latestJob} />
      )}

      <table className="queue-table work-table" style={viewMode === "missing_abstract" ? { display: "none" } : undefined}>
        <thead>
          <tr>
            <th style={{ width: 28 }}>#</th>
            <RelevanceAgentHeader
              relevanceActive={sortBy === "priority"}
              relevanceTitle="Unified relevance score (0 to 100), identical to Screening."
              onRelevance={() => setSortBy("priority")}
              agentKey={sortBy === "P" ? "P" : null}
              onAgentKey={() => setSortBy("P")}
              keys={["P"]}
            />
            <th>Work</th>
            {header("venue", "Venue", "Publication venue.", "left")}
            {header("year", "Year", "Publication year.")}
            {header("citations", "Cites", "Global citation count (OpenAlex).")}
            {header("ancestors", "Lib-Ancestors", "Included library works this work cites.")}
            {header("descendants", "Lib-Descendants", "Included library works that cite this work.")}
            {header("source", "Source", "Where the work stands in Zotero, or find it if it is not in your library yet. Missing links first.", "left")}
            <th className="col-kw">Keywords</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((n, idx) => {
            const links = libLinks.get(n.id);
            const ancCount = links?.ancestors.length ?? 0;
            const descCount = links?.descendants.length ?? 0;
            const kws = keywordsOf(n);
            return (
              <tr key={n.id}>
                <td className="mono" style={{ color: "var(--ink-faint)" }}>
                  {idx + 1}
                </td>
                <td style={{ minWidth: 118 }}>
                  <RelevanceBar relevance={relevanceOf(n)} />
                  <div className="as-strip-cell">
                    <ScoreStrip score={agentScreenOf(n)} showKindLabel />
                  </div>
                </td>
                <td style={{ maxWidth: 380 }}>
                  <div
                    style={{ fontWeight: 600, cursor: "pointer", color: "var(--ink)" }}
                    onClick={() => onSelectPaper(n.id)}
                  >
                    <span className="dot" style={{ background: DISCIPLINE_COLORS[n.discipline], marginRight: 6 }} />
                    <WorkBadges work={n} />
                    {n.title}
                  </div>
                  {onOpenPage && (
                    <button type="button" className="pp-open" onClick={(e) => { e.stopPropagation(); onOpenPage(n.id); }} title="Abstract, tags and the broken-down extraction">
                      Paper page →
                    </button>
                  )}
                  <div style={{ color: "var(--ink-faint)", fontSize: 11 }}>
                    {n.authors.slice(0, 3).join(", ")}
                    {n.authors.length > 3 ? " et al." : ""}
                    {" · "}
                    <span>{formatOwnerReadLabel(n.read_depth, true, viewerConfig)}</span>
                  </div>
                  {readingList && (readingList.byId.get(n.id)?.projects.length ?? 0) > 0 && (
                    <div className="project-tags" style={{ marginTop: 4 }}>
                      {readingList.byId.get(n.id)!.projects.map((tag) => (
                        <span key={tag} className="project-chip" style={projectTagStyle(tag)}>
                          {tag}
                        </span>
                      ))}
                    </div>
                  )}
                </td>
                <VenueCell venue={n.venue} />
                <td className="mono" style={{ textAlign: "right" }}>
                  {n.year ?? "–"}
                </td>
                <td className="mono" style={{ textAlign: "right" }}>
                  {n.citation_count?.toLocaleString() ?? "–"}
                </td>
                <td className="mono" style={{ textAlign: "right", color: ancCount ? "#047857" : "var(--ink-faint)" }}>
                  {ancCount}
                </td>
                <td className="mono" style={{ textAlign: "right", color: descCount ? "#1d4ed8" : "var(--ink-faint)" }}>
                  {descCount}
                </td>
                <td style={{ whiteSpace: "nowrap" }}>
                  <div style={{ display: "flex", flexDirection: "column", gap: 4, alignItems: "flex-start" }}>
                    <ZoteroStateBadge state={zoteroStateOfPaper(n, latestJob)} />
                    <div className="link-row" style={{ flexWrap: "nowrap" }}>
                      <ZoteroOrFindIt work={n} compact />
                      {n.oa_pdf_url && (
                        <a className="ext-link" href={n.oa_pdf_url} target="_blank" rel="noreferrer">
                          OA PDF
                        </a>
                      )}
                      {n.arxiv_id && !n.oa_pdf_url && (
                        <a
                          className="ext-link"
                          href={`https://arxiv.org/pdf/${n.arxiv_id}.pdf`}
                          target="_blank"
                          rel="noreferrer"
                        >
                          arXiv
                        </a>
                      )}
                    </div>
                  </div>
                </td>
                <td className="col-kw" style={{ fontSize: 11, color: "var(--ink-muted)", maxWidth: 170 }}>{kws.slice(0, 4).join(" · ") || "–"}</td>
                <td>
                  <div className="link-row" style={{ flexWrap: "nowrap" }}>
                    {readingList && stageOf(n) >= 3 && (
                      <ReadingListButton compact mode={readingList.mode} onList={readingList.ids.has(n.id)} onToggle={() => readingList.toggle(n.id)} />
                    )}
                    <button
                      className="ext-link icon-only"
                      style={{ cursor: "pointer", fontFamily: "inherit", color: "var(--ink-muted)" }}
                      onClick={() => copyRef(n)}
                      title={copiedId === n.id ? "Copied!" : `Copy ref: ${formatSearchableRef(n)}`}
                      aria-label="Copy searchable reference"
                    >
                      {copiedId === n.id ? <CheckIcon /> : <CopyIcon />}
                    </button>
                    {!n.markdown_path && (
                      <button
                        className={`ext-link ${rowStatus[n.id] && rowStatus[n.id] !== "Checking..." ? "" : "icon-only"}`}
                        style={{
                          cursor: rowStatus[n.id] === "Checking..." ? "wait" : "pointer",
                          fontFamily: "inherit",
                          color: "#065f46",
                        }}
                        disabled={rowStatus[n.id] === "Checking..."}
                        onClick={() => checkRowZotero(n)}
                        title="Check this paper in Zotero now (and queue its import if the PDF is ready)"
                        aria-label="Check this paper in Zotero"
                      >
                        <RefreshIcon spinning={rowStatus[n.id] === "Checking..."} />
                        {rowStatus[n.id] && rowStatus[n.id] !== "Checking..." && (
                          <span>{rowStatus[n.id]}</span>
                        )}
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      </FilterLayout>
    </div>
  );
};
