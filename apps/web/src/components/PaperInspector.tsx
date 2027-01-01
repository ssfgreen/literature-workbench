import React, { useEffect, useState } from "react";
import { zoteroSelectUrl } from "../utils/zoteroLink";
import {
  DISCIPLINE_COLORS,
  agentScreenOf,
  formatSearchableRef,
  getPrismaVerification,
  googleSearchUrl,
  relevanceOf,
  stageOf,
  type GraphEdge,
  type PaperNode,
  type ScreeningChoice,
} from "../types";
import { buildLibraryDiscoveryUrl, formatOwnerReadLabel } from "../utils/viewerConfig";
import { useViewerConfig } from "../utils/useViewerConfig";
import { CheckIcon, CopyIcon, DiscoverEdIcon, DoiIcon, GoogleIcon, RefreshIcon } from "./ActionIcons";
import { RelevanceBar, formatRelevanceInline, formatRelevanceTooltip } from "./RelevanceBadge";
import { ProjectTagsEditor, ReadingListButton } from "./ReadingListTable";
import { ScoreCard, ScoreStrip } from "./AgentScore";
import type { ReadingList } from "../utils/readingListStore";
import { triggerZoteroResync, type ZoteroResyncResponse } from "../utils/zoteroResync";
import { zoteroStateOfPaper, type ZoteroJob } from "../utils/zoteroJobs";
import { ZoteroStateBadge } from "./ZoteroJobPanel";
import { sourceLabel } from "../utils/sourceLabel";
import { VenueTierBadge } from "./VenueTier";
import { HighlightableAbstract } from "./HighlightableAbstract";
import { cancelReveal, revealMark } from "../utils/revealMark";
import { ReadingNote } from "./ReadingNote";
import { CitedNote } from "./PaperNote";
import { WorkBadges } from "./WorkBadges";
import { ReadingGuide } from "./ReadingGuide";
import { formatAward } from "../utils/workGuide";

/** What a single paper check learnt, for the session (the database holds the lasting copy). */
export interface ZoteroSyncPatch {
  zotero_status?: "in_zotero_pdf" | "in_zotero_no_pdf" | "not_in_zotero";
  zotero_item_key?: string;
  zotero_pdf_synced?: false | null;
  abstract?: string;
}

interface Props {
  paper: PaperNode;
  allNodes: Map<string, PaperNode>;
  edges: GraphEdge[];
  onClose: () => void;
  onSelectPaper: (id: string) => void;
  onZoteroSynced?: (patch: ZoteroSyncPatch) => void;
  /** Stage 2 works only: the current screening decision and how to change it. */
  screeningChoice?: ScreeningChoice;
  onDecide?: (choice: ScreeningChoice | null) => void;
  readingList?: ReadingList;
  /** The latest Zotero import job, for the paper's Zotero state badge. */
  zoteroJob?: ZoteroJob | null;
  /** A resync wrote to the database and may have queued a job: App refreshes its live state. */
  onResynced?: (job?: ZoteroJob | null) => void;
  /** Open this paper's Zotero highlights (Highlights tab). */
  onOpenHighlights?: () => void;
  /** Open the full paper page (abstract, tags and the broken-down extraction). */
  onOpenPage?: () => void;
  /** Opens the full text at one of the owner's highlights. */
  onOpenMark: (markId: string) => void;
}

export const PaperInspector: React.FC<Props> = ({
  paper,
  allNodes,
  edges,
  onClose,
  onSelectPaper,
  onZoteroSynced,
  screeningChoice,
  onDecide,
  readingList,
  zoteroJob = null,
  onResynced,
  onOpenHighlights,
  onOpenPage,
  onOpenMark,
}) => {
  useEffect(() => cancelReveal, [paper.id]);
  const viewerConfig = useViewerConfig();
  const [copied, setCopied] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState<ZoteroResyncResponse | null>(null);
  const [needPasscode, setNeedPasscode] = useState(false);
  const [passcodeInput, setPasscodeInput] = useState("");
  const [copiedCmd, setCopiedCmd] = useState(false);

  const outgoing = edges.filter((e) => e.source_id === paper.id && e.edge_type !== "missing_bridge");
  const incoming = edges.filter((e) => e.target_id === paper.id && e.edge_type !== "missing_bridge");
  const contexts = incoming.filter((e) => e.context_sentence);
  const isSamRead = paper.read_depth === "human_read_deep" || paper.read_depth === "human_skimmed";

  useEffect(() => {
    setSyncResult(null);
    setNeedPasscode(false);
  }, [paper.id]);

  const handleZoteroResync = async (passcodeOverride?: string) => {
    setSyncing(true);
    setNeedPasscode(false);
    const res = await triggerZoteroResync(paper, passcodeOverride);
    setSyncing(false);
    if (res.passcodeRequired) {
      setNeedPasscode(true);
      setSyncResult(res);
      return;
    }
    setSyncResult(res);
    if (res.ok && res.zotero?.found && onZoteroSynced) {
      onZoteroSynced({
        zotero_status: res.zotero.hasPdf ? "in_zotero_pdf" : "in_zotero_no_pdf",
        zotero_item_key: res.zotero.zoteroItemKey ?? undefined,
        zotero_pdf_synced: res.zotero.hasPdf && !res.zotero.pdfSyncedToCloud ? false : null,
        abstract: res.zotero.abstract && !paper.abstract ? res.zotero.abstract : undefined,
      });
    }
    if (res.ok && (res.saved || res.job)) onResynced?.(res.job);
  };

  const copyRef = () => {
    const text = formatSearchableRef(paper);
    navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    });
  };

  const syncCliCmd = `npm run lit -- zotero sync && npm run lit -- zotero ingest --paper ${paper.id}`;
  const copySyncCmd = () => {
    navigator.clipboard?.writeText(syncCliCmd).then(() => {
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 1600);
    });
  };

  return (
    <aside className="inspector">
      <div className="inspector-header">
        <div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 6 }}>
            <span
              className="badge"
              style={{
                background: `${DISCIPLINE_COLORS[paper.discipline]}18`,
                color: DISCIPLINE_COLORS[paper.discipline],
                borderColor: `${DISCIPLINE_COLORS[paper.discipline]}44`,
              }}
            >
              {paper.discipline}
            </span>
            {(paper.lenses ?? []).map((l) => (
              <span
                key={l.lens_id}
                className="badge"
                style={l.inferred ? { borderStyle: "dashed", fontWeight: 500 } : undefined}
                title={
                  l.inferred
                    ? `${l.rationale ?? "Lens inferred by the export."}${l.confidence != null ? ` Confidence ${Math.round(l.confidence * 100)}%.` : ""}`
                    : l.rationale ?? "Found by a search run under this lens."
                }
              >
                {l.lens_id}
                {l.inferred ? " (inferred)" : ""}
              </span>
            ))}
            <span className={`badge ${isSamRead ? "human" : paper.read_depth === "agent_extracted" ? "agent" : ""}`}>
              {formatOwnerReadLabel(paper.read_depth, false, viewerConfig)}
            </span>
            {(() => {
              const rel = relevanceOf(paper);
              if (!rel) return null;
              return (
                <span
                  className={`badge ${rel.score >= 60 ? "tier1" : ""}`}
                  title={formatRelevanceTooltip(rel)}
                >
                  Relevance {rel.score}
                </span>
              );
            })()}
            <span className="badge">{paper.work_type}</span>
            {paper.awards?.map((a) => (
              <span key={`${a.venue}-${a.name}`} className={`badge award-badge is-${a.tier}`} title={a.source ? `Source: ${a.source}` : undefined}>
                {formatAward(a)}
              </span>
            ))}
            {!paper.candidate && !paper.markdown_path && <ZoteroStateBadge state={zoteroStateOfPaper(paper, zoteroJob)} />}
          </div>
          <h2>
            <WorkBadges work={paper} size={16} />
            {paper.title}
          </h2>
          {onOpenPage && (
            <button type="button" className="tab-btn" style={{ marginTop: 8 }} onClick={onOpenPage} title="Abstract, tags and the broken-down extraction on one page">
              Open paper page →
            </button>
          )}
        </div>
        <button className="close-btn" onClick={onClose} title="Close">
          ✕
        </button>
      </div>

      <div style={{ color: "var(--ink-muted)", fontSize: 12 }}>
        <div>{paper.authors.join(", ") || "Unknown authors"}</div>
        <div style={{ marginTop: 2 }}>
          <strong>{paper.year ?? "n.d."}</strong>
          {paper.venue ? (
            <>
              {" · "}
              <VenueTierBadge venue={paper.venue} />
              {paper.venue}
            </>
          ) : (
            ""
          )}
          {paper.citation_count !== undefined ? ` · ${paper.citation_count.toLocaleString()} global cites` : ""}
          {` · ${paper.local_in_degree ?? 0} in-library cites`}
        </div>
        {!paper.candidate && relevanceOf(paper) && (
          <div style={{ marginTop: 5, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 11.5 }}>
            <RelevanceBar relevance={relevanceOf(paper)} />
            <span style={{ color: "var(--ink-faint)" }}>{formatRelevanceInline(relevanceOf(paper)!)}</span>
          </div>
        )}
        <div className="mono" style={{ marginTop: 3, color: "var(--ink-faint)" }}>
          id: {paper.id}
          {paper.zotero_key ? ` · zotero: ${paper.zotero_key}` : ""}
          {` · version: ${paper.version_status}`}
        </div>
        <ReadingGuide work={paper} onOpenWork={onSelectPaper} inLibrary={(id) => allNodes.has(id)} />
        {paper.check_note && (
          <div
            style={{
              marginTop: 6,
              padding: "6px 8px",
              background: "#fef3c7",
              border: "1px solid #fde68a",
              borderRadius: 5,
              color: "#92400e",
              fontSize: 11.5,
            }}
          >
            <strong>Verify:</strong> {paper.check_note}
          </div>
        )}
      </div>

      {readingList && stageOf(paper) >= 3 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div>
            <ReadingListButton mode={readingList.mode} onList={readingList.ids.has(paper.id)} onToggle={() => readingList.toggle(paper.id)} />
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <span style={{ fontSize: 11, color: "var(--ink-faint)" }}>
              {readingList.ids.has(paper.id) ? "Project(s):" : "Add with project:"}
            </span>
            <ProjectTagsEditor
              projects={readingList.byId.get(paper.id)?.projects ?? []}
              allProjects={readingList.allProjects}
              disabled={readingList.mode === "loading" || readingList.mode === "error"}
              showQuickAdd
              onAddTag={(tag) => readingList.addProject(paper.id, tag)}
              onRemoveTag={(tag) => readingList.removeProject(paper.id, tag)}
              addLabel="+ new"
            />
          </div>
        </div>
      )}

      <div className="link-row">
        <button
          className="ext-link icon-only"
          style={{ cursor: "pointer", fontFamily: "inherit", color: "var(--ink-muted)" }}
          onClick={copyRef}
          title={copied ? "Copied!" : `Copy ref: ${formatSearchableRef(paper)}`}
          aria-label="Copy searchable reference"
        >
          {copied ? <CheckIcon /> : <CopyIcon />}
        </button>
        <a
          className="ext-link icon-only"
          href={googleSearchUrl(paper)}
          target="_blank"
          rel="noreferrer"
          title={`Google Search: ${formatSearchableRef(paper)}`}
          aria-label="Search on Google"
        >
          <GoogleIcon />
        </a>
        {(() => {
          const discoveryUrl = buildLibraryDiscoveryUrl(paper, viewerConfig);
          return discoveryUrl ? (
            <a
              className="ext-link icon-only"
              href={discoveryUrl}
              target="_blank"
              rel="noreferrer"
              style={{ color: "#041e42" }}
              title={`Search Library Discovery: ${paper.title}`}
              aria-label="Search institutional library discovery"
            >
              <DiscoverEdIcon />
            </a>
          ) : null;
        })()}
        {paper.doi && (
          <a
            className="ext-link"
            href={`https://doi.org/${paper.doi}`}
            target="_blank"
            rel="noreferrer"
            title={`https://doi.org/${paper.doi}`}
          >
            <DoiIcon />
            DOI
          </a>
        )}
        {paper.oa_pdf_url && (
          <a className="ext-link" href={paper.oa_pdf_url} target="_blank" rel="noreferrer">
            OA PDF
          </a>
        )}
        {paper.arxiv_id && (
          <a className="ext-link" href={`https://arxiv.org/abs/${paper.arxiv_id}`} target="_blank" rel="noreferrer">
            arXiv:{paper.arxiv_id}
          </a>
        )}
        {paper.zotero_item_key && onOpenHighlights && (
          <button type="button" className="ext-link" onClick={onOpenHighlights} title="Your Zotero highlights and notes for this paper">
            Highlights{paper.has_human_highlights ? "" : " (none yet)"}
          </button>
        )}
        {paper.zotero_item_key && (
          <a className="ext-link" href={zoteroSelectUrl(paper.zotero_item_key) ?? undefined}>
            Open in Zotero
          </a>
        )}
        {(!paper.markdown_path || !paper.zotero_item_key) && (
          <button
            className="ext-link icon-only"
            style={{
              cursor: syncing ? "wait" : "pointer",
              fontFamily: "inherit",
              color: "#065f46",
            }}
            disabled={syncing}
            onClick={() => handleZoteroResync()}
            title="Check this paper in Zotero now (and queue its import if the PDF is ready)"
            aria-label="Check this paper in Zotero"
          >
            <RefreshIcon spinning={syncing} />
          </button>
        )}
        {paper.markdown_path && (
          <span className="badge mono" title="Local full-text markdown path">
            {paper.markdown_path}
          </span>
        )}
      </div>

      {needPasscode && (
        <div
          style={{
            background: "#fffbeb",
            border: "1px solid #fcd34d",
            borderRadius: 6,
            padding: "8px 10px",
            fontSize: 11.5,
            display: "flex",
            gap: 6,
            alignItems: "center",
            flexWrap: "wrap",
          }}
        >
          <span>Sync passcode:</span>
          <input
            type="password"
            value={passcodeInput}
            onChange={(e) => setPasscodeInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && passcodeInput.trim()) handleZoteroResync(passcodeInput.trim());
            }}
            placeholder="Enter passcode..."
            style={{
              padding: "3px 7px",
              borderRadius: 4,
              border: "1px solid var(--border)",
              fontSize: 11.5,
              width: 150,
            }}
          />
          <button
            className="pill active"
            style={{ fontSize: 11 }}
            onClick={() => handleZoteroResync(passcodeInput.trim())}
          >
            Unlock &amp; Sync
          </button>
        </div>
      )}

      {syncResult && !needPasscode && (
        <div
          style={{
            background: syncResult.ok && syncResult.zotero?.pdfSyncedToCloud ? "#ecfdf5" : "#fffbeb",
            border: `1px solid ${syncResult.ok && syncResult.zotero?.pdfSyncedToCloud ? "#6ee7b7" : "#fcd34d"}`,
            color: syncResult.ok && syncResult.zotero?.pdfSyncedToCloud ? "#065f46" : "#78350f",
            borderRadius: 6,
            padding: "8px 10px",
            fontSize: 11.5,
            display: "flex",
            flexDirection: "column",
            gap: 4,
          }}
        >
          {!syncResult.ok ? (
            <div>
              <strong>Zotero check:</strong> {syncResult.error}
              {syncResult.staticFallback && (
                <div style={{ marginTop: 4 }}>
                  <button className="pill" style={{ fontSize: 10.5 }} onClick={copySyncCmd}>
                    {copiedCmd ? "Copied CLI command ✓" : "Copy CLI Sync Command"}
                  </button>
                </div>
              )}
            </div>
          ) : !syncResult.zotero?.found ? (
            <div>
              <strong>Not found in Zotero yet.</strong> Save it with Zotero Connector, let Zotero desktop sync, and check again.
            </div>
          ) : !syncResult.zotero.hasPdf ? (
            <div>
              <strong>In Zotero ({syncResult.zotero.zoteroItemKey}), but no PDF is attached.</strong> Attach the PDF in Zotero, let it
              sync, and check again.
            </div>
          ) : !syncResult.zotero.pdfSyncedToCloud ? (
            <div>
              <strong>PDF attached in Zotero ({syncResult.zotero.pdfFilename || syncResult.zotero.zoteroPdfKey})</strong>, but its file
              has not been uploaded to Zotero&apos;s cloud storage yet, so it cannot be imported. Let Zotero desktop finish syncing and
              check again.
            </div>
          ) : (
            <>
              <div>
                <strong>✓ The PDF is in Zotero&apos;s cloud</strong> ({syncResult.zotero.pdfFilename || syncResult.zotero.zoteroPdfKey}).
              </div>
              {syncResult.converted ? (
                <div>It is already converted: nothing to import.</div>
              ) : syncResult.jobError ? (
                <div>
                  The import could not be started: {syncResult.jobError}{" "}
                  <button className="pill" style={{ fontSize: 10, padding: "1px 6px" }} onClick={copySyncCmd}>
                    {copiedCmd ? "Copied ✓" : "Copy CLI command"}
                  </button>
                </div>
              ) : syncResult.job && syncResult.jobExisting ? (
                <div>
                  An import job is already {syncResult.job.status}, so a second one was not started. If this paper is not part of it,
                  check again when it has finished.
                </div>
              ) : syncResult.job ? (
                <div>
                  Import job queued: the worker will download the PDF and convert it to Markdown (a few minutes). Progress is shown in
                  the Triage &amp; Fetch Queue.
                </div>
              ) : (
                <div>
                  {syncResult.databaseConfigured === false
                    ? "No database is configured on this deployment, so nothing was saved and no import was started."
                    : "Its Zotero status is saved. No import was started."}
                </div>
              )}
            </>
          )}
        </div>
      )}

      <div className="section-block">
        <ScoreCard score={agentScreenOf(paper)} />
      </div>

      {(() => {
        // Stage 2 works are not in the catalogue yet; their route in is shown in the screening block below.
        if (paper.candidate) return null;
        const events = paper.discovery_events ?? [];
        const verification = getPrismaVerification(paper);
        const formalEvents = events.filter(
          (e) =>
            e.method === "database_search" ||
            e.method === "counter_hypothesis" ||
            e.method === "citation_backward" ||
            e.method === "citation_forward"
        );
        const legacyEvents = events.filter(
          (e) => e.method === "curated_map" || e.method === "zotero_import" || e.method === "hand_search"
        );
        const badgeMeta =
          verification === "database_verified"
            ? { label: "✓ PRISMA Verified (Database Search)", bg: "#ecfdf5", border: "#6ee7b7", color: "#065f46" }
            : verification === "citation_verified"
              ? { label: "✓ PRISMA Verified (Citation Chain)", bg: "#eef2ff", border: "#c7d2fe", color: "#3730a3" }
              : { label: "⚠ Unverified (Curated Import Only)", bg: "#fffbeb", border: "#fcd34d", color: "#92400e" };

        const renderEvent = (ev: (typeof events)[number], idx: number, muted = false) => {
          const parent = ev.parent_paper_id ? allNodes.get(ev.parent_paper_id) : undefined;
          const parentOrigin = parent?.discovery_events?.find(
            (e) => e.method === "database_search" || e.method === "counter_hypothesis"
          ) ?? parent?.discovery_events?.[0];
          const borderLeftColor =
            ev.method === "database_search"
              ? "#059669"
              : ev.method === "counter_hypothesis"
                ? "#d97706"
                : ev.method === "citation_backward" || ev.method === "citation_forward"
                  ? "#4f46e5"
                  : "#a8a29e";
          return (
            <div
              key={`${ev.run_id}-${idx}`}
              style={{
                background: muted ? "transparent" : "var(--bg)",
                border: "1px solid var(--border)",
                borderLeft: `3px solid ${borderLeftColor}`,
                borderRadius: "0 6px 6px 0",
                padding: "7px 9px",
                fontSize: 11.5,
                opacity: muted ? 0.78 : 1,
              }}
            >
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", marginBottom: 3 }}>
                <span className="badge">{ev.method.replace(/_/g, " ")}</span>
                <span className="mono" style={{ color: "var(--ink-faint)" }}>
                  {ev.date} · {sourceLabel(ev.source)}
                </span>
              </div>
              {ev.query && (
                <div style={{ color: "var(--ink)", marginBottom: 2 }}>
                  <strong>Query:</strong> “{ev.query}”
                </div>
              )}
              {parent && (
                <div style={{ marginBottom: 2 }}>
                  <strong>Via parent seed:</strong>{" "}
                  <button
                    className="pill"
                    style={{ padding: "1px 6px", fontSize: 11 }}
                    onClick={() => onSelectPaper(parent.id)}
                  >
                    {parent.authors[0]?.split(" ").pop() ?? parent.id} ({parent.year ?? ""})
                  </button>
                  {parentOrigin && (
                    <span style={{ color: "var(--ink-faint)", fontSize: 10.5 }}>
                      {" "}
                      ← {sourceLabel(parentOrigin.source)} ({parentOrigin.date})
                    </span>
                  )}
                </div>
              )}
              {ev.note && <div style={{ color: "var(--ink-muted)" }}>{ev.note}</div>}
              <div className="mono" style={{ color: "var(--ink-faint)", fontSize: 10, marginTop: 2 }}>
                run: {ev.run_id}
              </div>
            </div>
          );
        };

        return (
          <div className="section-block">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 6 }}>
              <h4 style={{ margin: 0 }}>Why Is This Paper Here? (PRISMA Provenance)</h4>
              <span
                style={{
                  fontSize: 10.5,
                  fontWeight: 600,
                  padding: "2px 7px",
                  borderRadius: 999,
                  background: badgeMeta.bg,
                  border: `1px solid ${badgeMeta.border}`,
                  color: badgeMeta.color,
                }}
              >
                {badgeMeta.label}
              </span>
            </div>

            {formalEvents.length > 0 ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {formalEvents.slice(0, 5).map((ev, idx) => renderEvent(ev, idx, false))}
                {formalEvents.length > 5 && (
                  <div style={{ fontSize: 11, color: "var(--ink-faint)" }}>
                    + {formalEvents.length - 5} more formal PRISMA retrieval events
                  </div>
                )}
              </div>
            ) : (
              <div
                style={{
                  background: "#fffbeb",
                  border: "1px solid #fde68a",
                  borderRadius: 6,
                  padding: "7px 9px",
                  fontSize: 11.5,
                  color: "#78350f",
                  marginBottom: legacyEvents.length > 0 ? 6 : 0,
                }}
              >
                Not yet independently retrieved by a formal PRISMA-S database query or verified citation chain. Refine
                lens search terms, add OpenAlex coverage, or document as expert hand-search.
              </div>
            )}

            {legacyEvents.length > 0 && (
              <details open={formalEvents.length === 0} style={{ marginTop: 6 }}>
                <summary style={{ fontSize: 11, color: "var(--ink-faint)", cursor: "pointer" }}>
                  Initial import history ({legacyEvents.length})
                </summary>
                <div style={{ display: "flex", flexDirection: "column", gap: 5, marginTop: 5 }}>
                  {legacyEvents.map((ev, idx) => renderEvent(ev, idx, true))}
                </div>
              </details>
            )}
          </div>
        );
      })()}

      {paper.candidate && (
        <div className="section-block" style={{ background: "#fffbeb", border: "1px solid #fde68a", borderRadius: 8, padding: 10 }}>
          <h4>Stage 2: Filtered, Awaiting Your Screening</h4>
          <div style={{ fontSize: 12, color: "var(--ink-muted)" }}>
            Not in the catalogue yet. Relevance{" "}
            <strong style={{ color: "var(--ink)" }}>{paper.candidate.relevance?.score ?? "n/a"}</strong> / 100
            {paper.candidate.relevance && `: ${formatRelevanceInline(paper.candidate.relevance)}`}.
          </div>
          <div style={{ fontSize: 12, color: "var(--ink-muted)", marginTop: 4 }}>
            Cites <strong>{paper.candidate.cites_included.length}</strong> included works · cited by{" "}
            <strong>{paper.candidate.cited_by_included.length}</strong> included works
          </div>
          {paper.candidate.found_by.length > 0 && (
            <div style={{ fontSize: 12, color: "var(--ink-muted)", marginTop: 4 }}>
              Found by:{" "}
              {paper.candidate.found_by.map((f) => `${f.search_id}${f.matched.length ? ` (${f.matched.join(", ")})` : ""}`).join(" · ")}
            </div>
          )}
          {paper.candidate.keywords.length > 0 && (
            <div style={{ fontSize: 12, color: "var(--ink-muted)", marginTop: 4 }}>Keywords: {paper.candidate.keywords.join(" · ")}</div>
          )}
          {onDecide && (
            <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
              <button
                className="pill"
                style={screeningChoice?.decision === "include" ? { background: "#047857", borderColor: "#047857", color: "#fff" } : undefined}
                onClick={() => onDecide(screeningChoice?.decision === "include" ? null : { decision: "include" })}
              >
                Include
              </button>
              <button
                className="pill"
                style={screeningChoice?.decision === "exclude" ? { background: "#b91c1c", borderColor: "#b91c1c", color: "#fff" } : undefined}
                onClick={() => onDecide(screeningChoice?.decision === "exclude" ? null : { decision: "exclude" })}
              >
                Exclude
              </button>
            </div>
          )}
        </div>
      )}

      {paper.abstract && (
        <div className="section-block">
          <h4>Abstract</h4>
          <HighlightableAbstract paperId={paper.id} text={paper.abstract} style={{ margin: 0, color: "var(--ink-muted)" }} />
        </div>
      )}

      {readingList?.byId.has(paper.id) && (
        <div className="section-block">
          <h4>Reading note</h4>
          <ReadingNote list={readingList} paperId={paper.id} title={paper.title} zoteroItemKey={paper.zotero_item_key} compact onOpenMark={(h) => (h.source === "abstract" ? void revealMark(h.id) : onOpenMark(h.id))} />
        </div>
      )}
      <CitedNote
        key={paper.id}
        paper={paper}
        frame={(note) => (
          <div className="section-block">
            <h4>Note</h4>
            {note}
          </div>
        )}
      />

      {(paper.tags.length > 0 || (paper.groupings && paper.groupings.length > 0)) && (
        <div className="section-block">
          <h4>Tags &amp; Groupings</h4>
          <div className="pill-group">
            {(paper.groupings ?? []).map((g) => (
              <span key={g} className="badge">
                {g}
              </span>
            ))}
            {paper.tags.map((t) => (
              <span key={t} className="badge">
                {t}
              </span>
            ))}
          </div>
        </div>
      )}

      {paper.card ? (
        <>
          <div className="section-block">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
              <h4 style={{ margin: 0 }}>Structured Paper Card</h4>
              <span className={`badge ${paper.card.provenance === "human_verified" ? "human" : "agent"}`}>
                {paper.card.provenance}
              </span>
            </div>
            <div className="pill-group" style={{ marginBottom: 8 }}>
              <span className="badge">actor: {paper.card.actor_role}</span>
              <span className="badge">epistemics: {paper.card.task_epistemics}</span>
              <span className="badge">setting: {paper.card.setting}</span>
              <span className="badge">horizon: {paper.card.time_horizon}</span>
              <span className="badge">locus: {paper.card.intervention_locus}</span>
            </div>
            <p style={{ margin: "0 0 6px 0" }}>
              <strong>RQ:</strong> {paper.card.research_question}
            </p>
            <p style={{ margin: "0 0 6px 0" }}>
              <strong>Method &amp; Rigor:</strong> {paper.card.method_and_rigor}
            </p>
            {paper.card.models_evaluated.length > 0 && (
              <p style={{ margin: "0 0 6px 0" }}>
                <strong>Models Evaluated:</strong> {paper.card.models_evaluated.join(", ")}
              </p>
            )}
            {paper.card.construct_measures.length > 0 && (
              <div style={{ marginTop: 6 }}>
                <strong>Constructs → Operationalizations:</strong>
                <ul style={{ margin: "4px 0 0 16px", padding: 0 }}>
                  {paper.card.construct_measures.map((cm, idx) => (
                    <li key={idx}>
                      <strong>{cm.construct}:</strong> {cm.operationalization}
                      {cm.page ? ` (p. ${cm.page})` : ""}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          <div className="section-block">
            <h4>Key Claims</h4>
            <ul style={{ margin: "0 0 0 16px", padding: 0 }}>
              {paper.card.key_claims.map((c, idx) => (
                <li key={idx} style={{ marginBottom: 4 }}>
                  {c.claim}
                  {c.page ? <span className="mono" style={{ color: "var(--ink-faint)" }}> [p. {c.page}]</span> : null}
                </li>
              ))}
            </ul>
          </div>

          <div className="section-block">
            <h4>5-Axis Scholarly Critique</h4>
            <div className="critique-grid">
              <div className="critique-axis">
                <strong>Methodological &amp; Measurement Limits</strong>
                {paper.card.critique.methodological_and_measurement_limits}
              </div>
              <div className="critique-axis">
                <strong>Author-Stated vs. Unstated Blind Spots</strong>
                {paper.card.critique.author_stated_vs_unstated_blind_spots}
              </div>
              <div className="critique-axis">
                <strong>Model / Temporal Generalizability</strong>
                {paper.card.critique.model_or_temporal_generalizability}
              </div>
              <div className="critique-axis">
                <strong>Transferability to Teaching &amp; Relational Work</strong>
                {paper.card.critique.transferability_to_teaching_relational_work}
              </div>
              <div className="critique-axis" style={{ borderLeftColor: "var(--danger)" }}>
                <strong>Counter-Evidence / Thesis Tension</strong>
                {paper.card.critique.counter_evidence_or_thesis_tension}
              </div>
            </div>
          </div>

          {paper.card.verbatim_quotes.length > 0 && (
            <div className="section-block">
              <h4>Verbatim Quotes</h4>
              {paper.card.verbatim_quotes.map((q, idx) => (
                <div key={idx} className="quote-box">
                  “{q.quote}”{" "}
                  {q.page && <span className="mono">(p. {q.page})</span>}
                </div>
              ))}
            </div>
          )}
        </>
      ) : (
        <div className="section-block">
          <h4>Structured Paper Card &amp; Critique</h4>
          <p style={{ margin: 0, color: "var(--ink-faint)", fontSize: 12 }}>
            Not yet extracted. Run{" "}
            <code className="mono">npm run lit -- budget estimate --papers {paper.id}</code> to check token cost before
            extracting a 5-axis card.
          </p>
        </div>
      )}

      {contexts.length > 0 && (
        <div className="section-block">
          <h4>How Library Papers Cite This Work ({contexts.length})</h4>
          {contexts.slice(0, 6).map((c, idx) => {
            const citer = allNodes.get(c.source_id);
            return (
              <div key={idx} className="quote-box" style={{ fontStyle: "normal" }}>
                <div style={{ fontWeight: 600, fontSize: 11, marginBottom: 3 }}>
                  {citer ? `${citer.authors[0] ?? citer.id} (${citer.year ?? ""})` : c.source_id}
                </div>
                {c.context_sentence}
              </div>
            );
          })}
        </div>
      )}

      <div className="section-block">
        <h4>Ancestors — Builds On ({outgoing.length})</h4>
        <ul className="mini-list">
          {outgoing.slice(0, 12).map((e, idx) => {
            const t = allNodes.get(e.target_id);
            if (!t) return null;
            return (
              <li key={idx}>
                <button onClick={() => onSelectPaper(t.id)}>
                  <span className={`badge ${e.edge_type !== "cites" ? "bridge" : ""}`} style={{ marginRight: 6 }}>
                    {e.edge_type}
                  </span>
                  <ScoreStrip score={agentScreenOf(t)} density="micro" /> <strong>{t.year ?? "n.d."}</strong> {t.title}
                </button>
              </li>
            );
          })}
          {outgoing.length === 0 && <li style={{ color: "var(--ink-faint)" }}>No upstream links recorded yet.</li>}
        </ul>
      </div>

      <div className="section-block">
        <h4>Descendants — Cited / Extended By ({incoming.length})</h4>
        <ul className="mini-list">
          {incoming.slice(0, 12).map((e, idx) => {
            const s = allNodes.get(e.source_id);
            if (!s) return null;
            return (
              <li key={idx}>
                <button onClick={() => onSelectPaper(s.id)}>
                  <span className={`badge ${e.edge_type !== "cites" ? "bridge" : ""}`} style={{ marginRight: 6 }}>
                    {e.edge_type}
                  </span>
                  <ScoreStrip score={agentScreenOf(s)} density="micro" /> <strong>{s.year ?? "n.d."}</strong> {s.title}
                </button>
              </li>
            );
          })}
          {incoming.length === 0 && <li style={{ color: "var(--ink-faint)" }}>No downstream links recorded yet.</li>}
        </ul>
      </div>
    </aside>
  );
};
