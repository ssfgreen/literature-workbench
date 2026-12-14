import React, { useMemo, useState } from "react";
import {
  DISCIPLINE_COLORS,
  DISCIPLINE_ORDER,
  RELEVANCE_PART_LABELS,
  agentScreenOf,
  formatSearchableRef,
  relevanceOf,
  stageOf,
  type Discipline,
  type PaperNode,
  type PipelineStage,
  type RelevancePart,
} from "../types";
import { formatOwnerReadLabel } from "../utils/viewerConfig";
import { useViewerConfig } from "../utils/useViewerConfig";
import { keywordsOf, shortRef, type LibraryLinkCounts } from "../utils/libraryLinks";
import type { ReadingList } from "../utils/readingListStore";
import type { ZoteroJobsState } from "../utils/zoteroJobs";
import { triggerZoteroResync } from "../utils/zoteroResync";
import { CheckIcon, CopyIcon, RefreshIcon } from "./ActionIcons";
import { ZoteroOrFindIt } from "./FindItLinks";
import type { ZoteroSyncPatch } from "./PaperInspector";
import { projectTagStyle, ReadingListButton } from "./ReadingListTable";
import { RELEVANCE_PART_COLORS, RELEVANCE_PART_ORDER, RelevanceBar, RelevanceLegend } from "./RelevanceBadge";
import { ZoteroJobPanel } from "./ZoteroJobPanel";
import { FilterLayout, FilterToggle, SearchBox, useFilterSidebar } from "./FilterSidebar";
import { RelevanceAgentHeader, ScoreCard, ScoreStrip } from "./AgentScore";
import { UnifiedFilterSections, useUnifiedCount } from "./UnifiedFilters";
import { useUnifiedFilters } from "../utils/filterStore";
import { SEARCH_PLACEHOLDER, matchesUnifiedFilters, searchTextOf } from "../utils/unifiedFilters";
import { compareByAgentKey } from "../utils/agentScore";
import { VenueCell } from "./VenueTier";
import { HighlightableAbstract } from "./HighlightableAbstract";

interface Props {
  /** Catalogued library works (stage >= 3). */
  nodes: PaperNode[];
  allNodes: Map<string, PaperNode>;
  libLinks: Map<string, LibraryLinkCounts>;
  pipeline: PipelineStage[];
  weights?: Record<RelevancePart, { points: number; saturates_at: string }> | null;
  readingList: ReadingList;
  onShowInGraph: (id: string) => void;
  /** Open the full paper page (abstract, tags and the broken-down extraction). */
  onOpenPage?: (id: string) => void;
  onZoteroSynced?: (paperId: string, patch: ZoteroSyncPatch) => void;
  zoteroJobs?: ZoteroJobsState;
  onResynced?: () => void;
  /** Lens id to its display name, for the Lens filter. */
  lensNames?: Map<string, string>;
}

type SortKey = "score" | "venue" | "year" | "citations" | "ancestors" | "descendants" | "P";

export const LibraryTable: React.FC<Props> = ({
  nodes,
  allNodes,
  libLinks,
  pipeline,
  weights,
  readingList,
  onShowInGraph,
  onOpenPage,
  onZoteroSynced,
  zoteroJobs,
  onResynced,
  lensNames,
}) => {
  const viewerConfig = useViewerConfig();
  const [sortKey, setSortKey] = useState<SortKey>("score");
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useUnifiedFilters();
  const [limit, setLimit] = useState(100);
  const [openId, setOpenId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [rowStatus, setRowStatus] = useState<Record<string, string>>({});
  const [resyncError, setResyncError] = useState<string | null>(null);
  const [needPasscode, setNeedPasscode] = useState(false);
  const [passcodeInput, setPasscodeInput] = useState("");
  const [pendingPaper, setPendingPaper] = useState<PaperNode | null>(null);

  const stageLabels = useMemo(() => new Map(pipeline.map((p) => [p.stage, p.label])), [pipeline]);


  const copyRef = (n: PaperNode) => {
    navigator.clipboard?.writeText(formatSearchableRef(n)).then(() => {
      setCopiedId(n.id);
      setTimeout(() => setCopiedId((cur) => (cur === n.id ? null : cur)), 1500);
    });
  };

  const checkRowZotero = async (n: PaperNode, passcodeOverride?: string) => {
    setRowStatus((prev) => ({ ...prev, [n.id]: "Checking..." }));
    setResyncError(null);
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
      setResyncError(res.error || "The resync failed.");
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
    if (res.jobError) setResyncError(res.jobError);
  };

  const submitPasscode = () => {
    const code = passcodeInput.trim();
    if (!code || !pendingPaper) return;
    void checkRowZotero(pendingPaper, code);
  };

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const scoreOf = (n: PaperNode) => relevanceOf(n)?.score ?? -1;
    const ancOf = (n: PaperNode) => libLinks.get(n.id)?.ancestors.length ?? 0;
    const descOf = (n: PaperNode) => libLinks.get(n.id)?.descendants.length ?? 0;

    return nodes
      .filter((n) => {
        if (!matchesUnifiedFilters(n, filters, { view: "library", readingListIds: readingList.ids, readingListTags: readingList.tagsById })) return false;
        if (q && !searchTextOf(n).includes(q)) return false;
        return true;
      })
      .sort((a, b) => {
        if (sortKey === "P")
          return compareByAgentKey({ score: agentScreenOf(a), relevance: scoreOf(a) }, { score: agentScreenOf(b), relevance: scoreOf(b) }, "P");
        if (sortKey === "venue") {
          const va = (a.venue ?? "").trim().toLowerCase();
          const vb = (b.venue ?? "").trim().toLowerCase();
          if (!va || !vb) return va ? -1 : vb ? 1 : scoreOf(b) - scoreOf(a);
          return va.localeCompare(vb) || scoreOf(b) - scoreOf(a);
        }
        if (sortKey === "year") return (b.year ?? 0) - (a.year ?? 0) || scoreOf(b) - scoreOf(a);
        if (sortKey === "citations") return (b.citation_count ?? -1) - (a.citation_count ?? -1) || scoreOf(b) - scoreOf(a);
        if (sortKey === "ancestors") return ancOf(b) - ancOf(a) || scoreOf(b) - scoreOf(a);
        if (sortKey === "descendants") return descOf(b) - descOf(a) || scoreOf(b) - scoreOf(a);
        return scoreOf(b) - scoreOf(a) || descOf(b) - descOf(a);
      });
  }, [nodes, libLinks, filters, readingList.ids, readingList.tagsById, query, sortKey]);

  const header = (key: SortKey, label: string, title: string, align: "left" | "right" = "right") => (
    <th
      style={{ cursor: "pointer", textAlign: align, whiteSpace: "nowrap" }}
      title={`${title} Click to sort.`}
      onClick={() => setSortKey(key)}
    >
      {label} {sortKey === key ? "▾" : ""}
    </th>
  );

  const sidebar = useFilterSidebar();
  const { count: activeFilterCount, clear: clearFilters } = useUnifiedCount("library", filters, setFilters);

  return (
    <div className="queue-view">
      <div style={{ display: "flex", justifyContent: "space-between", gap: 16, flexWrap: "wrap", alignItems: "flex-start" }}>
        <div style={{ maxWidth: 760 }}>
          <h2 style={{ margin: "0 0 4px", fontFamily: "var(--font-serif)" }}>
            Library ({nodes.length.toLocaleString()})
          </h2>
          <div style={{ fontSize: 12.5, color: "var(--ink-muted)" }}>
            All works included in the catalogue. Click any row to inspect its abstract and citation links, or add it to your reading list.
          </div>
          {resyncError && (
            <div role="status" style={{ fontSize: 11.5, color: "#991b1b", marginTop: 4, fontWeight: 500 }}>
              {resyncError}
            </div>
          )}
          <ZoteroJobPanel job={zoteroJobs?.latest ?? null} />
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
      </div>

      <div className="fs-toolbar">
        <FilterToggle state={sidebar} activeCount={activeFilterCount} />
        <SearchBox value={query} onChange={setQuery} placeholder={SEARCH_PLACEHOLDER} />
        <span className="mono fs-shown">
          {Math.min(limit, rows.length)} of {rows.length.toLocaleString()} shown
        </span>
      </div>

      <FilterLayout
        state={sidebar}
        activeCount={activeFilterCount}
        onClear={clearFilters}
        resultLabel={`Show ${rows.length.toLocaleString()} works`}
        sidebar={
          <UnifiedFilterSections
            view="library"
            pool={nodes}
            filters={filters}
            onChange={setFilters}
            lensNames={lensNames}
            readingListIds={readingList.ids}
            readingListTags={readingList.tagsById}
            relevanceWeights={weights}
          />
        }
      >
      <table className="queue-table work-table">
        <thead>
          <tr>
            <th style={{ width: 28 }}>#</th>
            <RelevanceAgentHeader
              relevanceActive={sortKey === "score"}
              relevanceTitle="Composite relevance score."
              onRelevance={() => setSortKey("score")}
              agentKey={sortKey === "P" ? "P" : null}
              onAgentKey={() => setSortKey("P")}
              keys={["P"]}
            />
            <th>Work</th>
            {header("venue", "Venue", "Publication venue.", "left")}
            {header("year", "Year", "Publication year.")}
            {header("citations", "Cites", "Global citation count (OpenAlex).")}
            {header("ancestors", "Lib-Ancestors", "Included library works this work cites.")}
            {header("descendants", "Lib-Descendants", "Included library works that cite this work.")}
            <th title="Open this work in Zotero, or find it if it is not in your library yet">Source</th>
            <th>Keywords</th>
            <th style={{ width: 110 }}>Actions</th>
          </tr>
        </thead>
        <tbody>
          {rows.slice(0, limit).map((n, idx) => {
            const links = libLinks.get(n.id);
            const ancIds = links?.ancestors ?? [];
            const descIds = links?.descendants ?? [];
            const rel = relevanceOf(n);
            const isOpen = openId === n.id;
            const kws = keywordsOf(n);
            const projects = readingList.byId.get(n.id)?.projects ?? [];
            return (
              <React.Fragment key={n.id}>
                <tr style={{ cursor: "pointer" }} onClick={() => setOpenId(isOpen ? null : n.id)}>
                  <td className="mono" style={{ color: "var(--ink-faint)" }}>
                    {idx + 1}
                  </td>
                  <td style={{ minWidth: 118 }}>
                    <RelevanceBar relevance={rel} />
                    <div className="as-strip-cell">
                      <ScoreStrip score={agentScreenOf(n)} showKindLabel />
                    </div>
                  </td>
                  <td style={{ maxWidth: 380 }}>
                    <div style={{ fontWeight: 600 }}>
                      <span className="dot" style={{ background: DISCIPLINE_COLORS[n.discipline], marginRight: 6 }} />
                      {n.title}
                    </div>
                    <div style={{ color: "var(--ink-muted)", fontSize: 11 }}>
                      {n.authors.slice(0, 3).join(", ")}
                      {n.authors.length > 3 ? " et al." : ""}
                    </div>
                    {projects.length > 0 && (
                      <div className="project-tags" style={{ marginTop: 4 }}>
                        {projects.map((tag) => (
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
                  <td className="mono" style={{ textAlign: "right", color: ancIds.length ? "#047857" : "var(--ink-faint)" }}>
                    {ancIds.length}
                  </td>
                  <td className="mono" style={{ textAlign: "right", color: descIds.length ? "#1d4ed8" : "var(--ink-faint)" }}>
                    {descIds.length}
                  </td>
                  <td style={{ whiteSpace: "nowrap" }} onClick={(e) => e.stopPropagation()}>
                    <div className="link-row" style={{ flexWrap: "nowrap" }}>
                      <ZoteroOrFindIt work={n} />
                      <button
                        className={`ext-link ${rowStatus[n.id] && rowStatus[n.id] !== "Checking..." ? "" : "icon-only"}`}
                        style={{
                          cursor: rowStatus[n.id] === "Checking..." ? "wait" : "pointer",
                          fontFamily: "inherit",
                          color: "#065f46",
                        }}
                        disabled={rowStatus[n.id] === "Checking..."}
                        onClick={() => void checkRowZotero(n)}
                        title="Resync this item with Zotero (and queue its import if the PDF is ready)"
                        aria-label="Resync this item with Zotero"
                      >
                        <RefreshIcon spinning={rowStatus[n.id] === "Checking..."} />
                        {rowStatus[n.id] && rowStatus[n.id] !== "Checking..." && (
                          <span>{rowStatus[n.id]}</span>
                        )}
                      </button>
                    </div>
                  </td>
                  <td style={{ fontSize: 11, color: "var(--ink-muted)", maxWidth: 190 }}>{kws.slice(0, 4).join(" · ") || "–"}</td>
                  <td onClick={(e) => e.stopPropagation()}>
                    <div className="link-row" style={{ flexWrap: "nowrap" }}>
                      <ReadingListButton
                        compact
                        mode={readingList.mode}
                        onList={readingList.ids.has(n.id)}
                        onToggle={() => readingList.toggle(n.id)}
                      />
                      <button
                        className="ext-link icon-only"
                        style={{ cursor: "pointer", fontFamily: "inherit", color: "var(--ink-muted)" }}
                        onClick={() => copyRef(n)}
                        title={copiedId === n.id ? "Copied!" : `Copy ref: ${formatSearchableRef(n)}`}
                        aria-label="Copy searchable reference"
                      >
                        {copiedId === n.id ? <CheckIcon /> : <CopyIcon />}
                      </button>
                      <button
                        className="ext-link"
                        style={{ cursor: "pointer", fontFamily: "inherit" }}
                        onClick={() => onShowInGraph(n.id)}
                        title="Open in Graph"
                      >
                        Graph
                      </button>
                      {onOpenPage && (
                        <button
                          className="ext-link"
                          style={{ cursor: "pointer", fontFamily: "inherit" }}
                          onClick={() => onOpenPage(n.id)}
                          title="Abstract, tags and the broken-down extraction"
                        >
                          Page
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
                {isOpen && (
                  <tr>
                    <td />
                    <td colSpan={10} style={{ background: "var(--bg)", fontSize: 12 }}>
                      <div className="stack-on-mobile" style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.6fr) minmax(0, 1fr)", gap: 18 }}>
                        <div>
                          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 6 }}>
                            <span className="badge" style={{ color: DISCIPLINE_COLORS[n.discipline], borderColor: `${DISCIPLINE_COLORS[n.discipline]}44` }}>
                              {n.discipline}
                            </span>
                            <span className="badge">{stageLabels.get(stageOf(n)) ?? `Stage ${stageOf(n)}`}</span>
                            <span className="badge">{formatOwnerReadLabel(n.read_depth, true, viewerConfig)}</span>
                          </div>
                          {n.abstract ? <HighlightableAbstract paperId={n.id} text={n.abstract} style={{ lineHeight: 1.5, margin: 0 }} /> : <div style={{ lineHeight: 1.5, color: "var(--ink-faint)" }}>No abstract recorded.</div>}
                          <div style={{ marginTop: 8, display: "flex", gap: 10, flexWrap: "wrap" }}>
                            {n.url && (
                              <a href={n.url} target="_blank" rel="noreferrer">
                                Open record ↗
                              </a>
                            )}
                            <a
                              href="#"
                              onClick={(e) => {
                                e.preventDefault();
                                onShowInGraph(n.id);
                              }}
                            >
                              Show in graph →
                            </a>
                            {onOpenPage && (
                              <a
                                href="#"
                                onClick={(e) => {
                                  e.preventDefault();
                                  onOpenPage(n.id);
                                }}
                              >
                                Paper page →
                              </a>
                            )}
                          </div>
                          {rel && (
                            <div style={{ marginTop: 8, color: "var(--ink-muted)" }}>
                              {RELEVANCE_PART_ORDER.map((p) => (
                                <span key={p} style={{ marginRight: 12 }}>
                                  <span style={{ color: RELEVANCE_PART_COLORS[p], fontWeight: 700 }}>{rel.parts[p]}</span>{" "}
                                  {RELEVANCE_PART_LABELS[p].toLowerCase()}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                        <div>
                          <div style={{ marginBottom: 10 }}>
                            <ScoreCard score={agentScreenOf(n)} />
                          </div>
                          {(
                            [
                              ["Cites these library works", ancIds],
                              ["Cited by these library works", descIds],
                            ] as const
                          ).map(([label, ids]) => (
                            <div key={label} style={{ marginBottom: 8 }}>
                              <strong>
                                {label} ({ids.length})
                              </strong>
                              <div>
                                {ids.length === 0 && <span style={{ color: "var(--ink-faint)" }}>None found</span>}
                                {ids.slice(0, 14).map((id) => (
                                  <button
                                    key={id}
                                    className="pill"
                                    style={{ margin: "2px 3px 0 0", fontSize: 10.5 }}
                                    title={allNodes.get(id)?.title}
                                    onClick={() => onShowInGraph(id)}
                                  >
                                    {shortRef(allNodes.get(id), id)}
                                  </button>
                                ))}
                                {ids.length > 14 && <span style={{ color: "var(--ink-faint)" }}> +{ids.length - 14} more</span>}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    </td>
                  </tr>
                )}
              </React.Fragment>
            );
          })}
        </tbody>
      </table>
      {rows.length > limit && (
        <div style={{ textAlign: "center", margin: "12px 0" }}>
          <button className="tab-btn" onClick={() => setLimit(limit + 200)}>
            Show 200 more
          </button>
        </div>
      )}
      </FilterLayout>
    </div>
  );
};
