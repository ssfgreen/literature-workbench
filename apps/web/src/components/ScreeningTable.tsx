import React, { useId, useMemo, useState } from "react";
import {
  DISCIPLINE_COLORS,
  RELEVANCE_PART_LABELS,
  agentScreenOf,
  isAdmitted,
  relevanceOf,
  type AdmissionRule,
  type PaperNode,
  type RelevancePart,
  type ScreeningChoice,
} from "../types";
import type { ScreeningSync } from "../App";
import { FilterSection } from "./FilterSidebar";
import { DiscoverFilter, DiscoverHead, DiscoverSearch, SmallSwitch, TextTabs } from "./DiscoverParts";
import { ColumnLabel, hasColumnIcon } from "./ColumnLabel";
import { ZoteroOrFindIt, sourceRank } from "./FindItLinks";
import { RELEVANCE_PART_COLORS, RELEVANCE_PART_ORDER, RelevanceBar, RelevanceLegend } from "./RelevanceBadge";
import { RelevanceAgentHeader, ScoreCard, ScoreStrip, useScreeningScores } from "./AgentScore";
import { UnifiedFilterSections, useUnifiedCount } from "./UnifiedFilters";
import { useUnifiedFilters } from "../utils/filterStore";
import { SEARCH_PLACEHOLDER, matchesUnifiedFilters, searchTextOf, type SectionId } from "../utils/unifiedFilters";
import {
  EMPTY_AGENT_FILTERS,
  compareByAgentKey,
  countAgentFilters,
  isAgentKey,
  matchesAgentFilters,
  parseAgentFilters,
  type AgentFilters,
  type AgentKey,
} from "../utils/agentScore";
import type { ScreeningScoreRow } from "../utils/screeningScores";

interface Props {
  /** Stage 2 works: passed the automatic pre-screen, awaiting a decision. */
  candidates: PaperNode[];
  allNodes: Map<string, PaperNode>;
  weights?: Record<RelevancePart, { points: number; saturates_at: string }> | null;
  decisions: Record<string, ScreeningChoice>;
  onDecide: (id: string, choice: ScreeningChoice | null) => void;
  onExport: () => void;
  onShowInGraph: (id: string) => void;
  /** Open the full paper page (abstract, tags and the broken-down extraction). */
  onOpenPage?: (id: string) => void;
  sync: ScreeningSync;
  onRetryLoad: () => void;
  onSubmitPasscode: (code: string) => void;
  onRetrySave: () => void;
  onApply: () => void;
  /** The rule that decides which candidates are admitted to Screening (absent on older snapshots). */
  admissionRule?: AdmissionRule | null;
  /** Lens id to its display name, for the Lens filter. */
  lensNames?: Map<string, string>;
  /** Works on the reading list, for the Reading list filter. */
  readingListIds?: ReadonlySet<string>;
  /** Reading list tags by work id, for the Reading list tag filter. */
  readingListTags?: ReadonlyMap<string, readonly string[]>;
}

import { keywordsOf, shortRef } from "../utils/libraryLinks";
import { TierFilter, VenueCell } from "./VenueTier";
import { matchesTierFilter, tierCounts, type TierKey } from "../utils/venueTier";
import { HighlightableAbstract } from "./HighlightableAbstract";
import { addedOf, shortAddedLabel } from "../utils/addedDate";
import { WorkBadges } from "./WorkBadges";

type SortKey = "score" | "venue" | "citations" | "ancestors" | "descendants" | "year" | "added" | "source";
type AnySortKey = SortKey | AgentKey;
type Scope = "held" | "prescreen" | "you";

const STORE_KEY = "lit.screening.agentFilters";
const SORT_KEYS = new Set<string>(["score", "venue", "citations", "ancestors", "descendants", "year", "added", "source"]);

/** The sort is kept here; the filters moved to the shared filter store (which reads the old filters once). */
function loadSort(): AnySortKey {
  try {
    const o = JSON.parse(localStorage.getItem(STORE_KEY) || "{}");
    return isAgentKey(o.sort) || SORT_KEYS.has(o.sort) ? (o.sort as AnySortKey) : "P";
  } catch {
    return "P";
  }
}
function saveSort(sort: AnySortKey) {
  try {
    const prev = JSON.parse(localStorage.getItem(STORE_KEY) || "{}");
    localStorage.setItem(STORE_KEY, JSON.stringify({ ...prev, sort }));
  } catch {
    /* private mode */
  }
}

/** "Agent proximity 4+ ..." as it reads mid-sentence; an acronym ("PRISMA ...") is left as it is. */
const lowerFirst = (s: string) => (s.length > 1 && /[A-Z]/.test(s[0]) && /[a-z]/.test(s[1]) ? s[0].toLowerCase() + s.slice(1) : s);

/** Rows built from screening log records, which have no discipline, lens, keywords or relevance of their own. */
const logRows = new WeakSet<PaperNode>();

/** A screening log record shown as a row: it has no abstract and no candidate links. */
const rowToNode = (r: ScreeningScoreRow): PaperNode => {
  const n = rowNode(r);
  logRows.add(n);
  return n;
};

const rowNode = (r: ScreeningScoreRow): PaperNode => ({
  id: r.id,
  work_type: "paper",
  title: r.title,
  authors: r.authors ?? [],
  year: r.year ?? null,
  venue: r.venue,
  doi: r.doi,
  arxiv_id: r.arxiv_id,
  url: r.url,
  citation_count: r.citation_count,
  discipline: "Other",
  version_status: "",
  read_depth: "abstract_only",
  reading_tier: "excluded",
  lenses: [],
  tags: [],
  card: null,
  stage: 1,
  agent_screen: r.agent_screen ?? null,
});

const READ_ONLY_TITLE =
  "Read only: `lit candidates apply` skips records the pipeline already decided, so a reopen from here would not take effect.";

const SORT_VALUE: Record<Exclude<SortKey, "venue">, (n: PaperNode) => number> = {
  score: (n) => relevanceOf(n)?.score ?? -1,
  citations: (n) => n.citation_count ?? -1,
  ancestors: (n) => n.candidate?.cites_included.length ?? 0,
  descendants: (n) => n.candidate?.cited_by_included.length ?? 0,
  year: (n) => n.year ?? 0,
  added: (n) => addedOf(n)?.time ?? -1,
  // Missing links first: the sort is descending, so negate the rank.
  source: (n) => -sourceRank(n),
};

export const ScreeningTable: React.FC<Props> = ({
  candidates,
  allNodes,
  weights,
  decisions,
  onDecide,
  onExport,
  onShowInGraph,
  onOpenPage,
  sync,
  onSubmitPasscode,
  onRetrySave,
  onRetryLoad,
  onApply,
  admissionRule,
  lensNames,
  readingListIds,
  readingListTags,
}) => {
  const [passcode, setPasscode] = useState("");
  const [sortKey, setSortKeyRaw] = useState<AnySortKey>(loadSort);
  const setSortKey = (k: AnySortKey) => {
    setSortKeyRaw(k);
    saveSort(k);
  };
  const [filters, setFilters] = useUnifiedFilters();
  const [mode, setMode] = useState<"admitted" | "excluded">("admitted");
  const [scope, setScope] = useState<Scope>("held");
  const scores = useScreeningScores(mode === "excluded" && scope !== "held");
  const [query, setQuery] = useState("");
  const [linkedOnly, setLinkedOnly] = useState(false);
  // Papers the owner saved to Zotero come first, newest addition first (they are the strongest
  // signal of relevance); the chosen sort orders the rest, and the Zotero papers among themselves on a tie.
  const [zoteroFirst, setZoteroFirst] = useState(true);
  const [show, setShow] = useState<"pending" | "decided" | "all">("pending");
  const [limit, setLimit] = useState(100);
  const [openId, setOpenId] = useState<string | null>(null);

  const admitted = useMemo(() => candidates.filter(isAdmitted), [candidates]);
  const heldBack = useMemo(() => candidates.filter((n) => !isAdmitted(n)), [candidates]);
  const loadedRows = scores.rows;
  const preScreenRows = useMemo(
    () => (loadedRows ? [...loadedRows.values()].filter((r) => r.decision === "exclude" && r.decided_by !== "human_verified") : []),
    [loadedRows]
  );
  const humanExcludedRows = useMemo(
    () => (loadedRows ? [...loadedRows.values()].filter((r) => r.decision === "exclude" && r.decided_by === "human_verified") : []),
    [loadedRows]
  );
  const youExcludedCandidates = useMemo(() => candidates.filter((n) => decisions[n.id]?.decision === "exclude"), [candidates, decisions]);

  /** Why a hidden row is hidden, shown as a chip under its authors. */
  const reasons = useMemo(() => {
    const m = new Map<string, string>();
    if (mode !== "excluded") return m;
    if (scope === "held") for (const n of heldBack) m.set(n.id, `Held back: ${n.candidate?.admission?.reason ?? "below the admission rule"}`);
    if (scope === "prescreen") for (const r of preScreenRows) m.set(r.id, `Excluded at pre-screen: ${(r.reason ?? "no reason recorded").replace(/_/g, " ")}`);
    if (scope === "you") {
      for (const n of youExcludedCandidates) m.set(n.id, "Excluded by you (not applied yet)");
      for (const r of humanExcludedRows) m.set(r.id, `Excluded by you: ${(r.reason ?? "").replace(/_/g, " ") || "at title and abstract"}`);
    }
    return m;
  }, [mode, scope, heldBack, preScreenRows, youExcludedCandidates, humanExcludedRows]);

  const pool = useMemo((): PaperNode[] => {
    if (mode === "admitted") return admitted;
    if (scope === "held") return heldBack;
    if (scope === "prescreen") return preScreenRows.map(rowToNode);
    return [...youExcludedCandidates, ...humanExcludedRows.map(rowToNode)];
  }, [mode, scope, admitted, heldBack, preScreenRows, youExcludedCandidates, humanExcludedRows]);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    // The Undecided / Decided switch applies to papers that can still be decided here.
    const useShow = mode === "admitted" || scope === "held";
    return pool
      .filter((n) => {
        const decided = Boolean(decisions[n.id]);
        if (useShow && show === "pending" && decided) return false;
        if (useShow && show === "decided" && !decided) return false;
        // A screening log record (rowToNode) has no discipline, lens, keywords or relevance of its own: those filters skip it.
        const skip: SectionId[] | undefined = logRows.has(n) ? ["discipline", "lens", "keywords", "relevance"] : undefined;
        if (!matchesUnifiedFilters(n, filters, { view: "screening", readingListIds, readingListTags, skip })) return false;
        if (linkedOnly && (n.candidate?.cites_included.length ?? 0) + (n.candidate?.cited_by_included.length ?? 0) === 0) return false;
        if (q && !searchTextOf(n).includes(q)) return false;
        return true;
      })
      .sort((a, b) => {
        // Sorting by Source asks for the missing links first, so the Zotero-first pill gives way to it.
        if (zoteroFirst && sortKey !== "source") {
          const za = a.zotero_item_key ? 1 : 0;
          const zb = b.zotero_item_key ? 1 : 0;
          if (za !== zb) return zb - za;
          if (za && zb) {
            const da = a.zotero_added_at ?? "";
            const db = b.zotero_added_at ?? "";
            if (da !== db) return db.localeCompare(da);
          }
        }
        if (isAgentKey(sortKey))
          return compareByAgentKey(
            { score: agentScreenOf(a), relevance: SORT_VALUE.score(a) },
            { score: agentScreenOf(b), relevance: SORT_VALUE.score(b) },
            sortKey
          );
        if (sortKey === "venue") {
          const va = (a.venue ?? "").trim().toLowerCase();
          const vb = (b.venue ?? "").trim().toLowerCase();
          if (!va || !vb) return va ? -1 : vb ? 1 : SORT_VALUE.score(b) - SORT_VALUE.score(a);
          return va.localeCompare(vb) || SORT_VALUE.score(b) - SORT_VALUE.score(a);
        }
        return SORT_VALUE[sortKey](b) - SORT_VALUE[sortKey](a) || SORT_VALUE.score(b) - SORT_VALUE.score(a);
      });
  }, [pool, mode, scope, decisions, show, linkedOnly, zoteroFirst, query, sortKey, filters, readingListIds, readingListTags]);

  // Decisions already applied refer to works that have left stage 2; count only the open ones.
  const openDecisions = useMemo(() => {
    const ids = new Set(candidates.map((n) => n.id));
    return Object.entries(decisions).filter(([id]) => ids.has(id));
  }, [candidates, decisions]);
  const decidedCount = openDecisions.length;
  const includeCount = openDecisions.filter(([, d]) => d.decision === "include").length;

  const header = (key: AnySortKey, label: string, title: string, align: "left" | "right" = "right") => (
    <th
      className={hasColumnIcon(label) ? "th-compact" : undefined}
      style={{ cursor: "pointer", textAlign: align, whiteSpace: "nowrap" }}
      title={`${title} Click to sort.`}
      onClick={() => setSortKey(key)}
    >
      <ColumnLabel label={label} /> {sortKey === key ? "▾" : ""}
    </th>
  );

  const unified = useUnifiedCount("screening", filters, setFilters);
  const activeFilterCount = unified.count + (linkedOnly ? 1 : 0);
  const clearFilters = () => {
    unified.clear();
    setLinkedOnly(false);
  };
  const [showHow, setShowHow] = useState(false);
  const howId = useId();

  const useShow = mode === "admitted" || scope === "held";
  const rowsLabel = !useShow ? "hidden" : show === "pending" ? "undecided" : show === "decided" ? "decided" : mode === "admitted" ? "admitted" : "held back";
  const summary = `${rows.length.toLocaleString()} ${rowsLabel} · ${Math.min(limit, rows.length).toLocaleString()} shown`;
  const ruleLine = admissionRule
    ? `Admitted by rule: ${lowerFirst(admissionRule.label)}.`
    : "Passed the automatic title and abstract pre-screen.";
  const saveState =
    sync.mode === "store"
      ? sync.status === "saved"
        ? { text: "✓ Saved", tone: "is-good", title: sync.message ?? "Every decision is saved to the database" }
        : sync.status === "saving"
          ? { text: "Saving…", tone: "", title: sync.message }
          : sync.status === "unsaved"
            ? { text: `${sync.unsaved} unsaved…`, tone: "is-warn", title: sync.message }
            : sync.status === "passcode"
              ? { text: `${sync.unsaved} unsaved: passcode needed`, tone: "is-bad", title: sync.message }
              : { text: `${sync.unsaved} unsaved: save failed`, tone: "is-bad", title: sync.message }
      : sync.mode === "browser"
        ? { text: "Kept in this browser only", tone: "", title: sync.message }
        : sync.mode === "error"
          ? { text: `Database unreachable${sync.unsaved ? `, ${sync.unsaved} kept here` : ""}`, tone: "is-bad", title: sync.message }
          : null;

  return (
    <div className="queue-view discover-page">
      <DiscoverHead title="Screening" summary={summary} filtered={activeFilterCount > 0}>
        <span className="discover-tally">
          <strong>{includeCount}</strong> include · <strong>{decidedCount - includeCount}</strong> exclude
        </span>
        {saveState && (
          <span className={`discover-save ${saveState.tone}`} title={saveState.title} role="status">
            {saveState.text}
          </span>
        )}
        {sync.mode === "error" && (
          <button type="button" className="bs-link" onClick={onRetryLoad}>
            Retry
          </button>
        )}
        {sync.mode === "store" && sync.status === "error" && (
          <button type="button" className="bs-link" onClick={onRetrySave}>
            Retry save
          </button>
        )}
        {sync.mode === "store" && (
          <button
            type="button"
            className="discover-action"
            disabled={decidedCount === 0 || sync.status === "saving"}
            onClick={onApply}
            title="Move saved decisions into the catalogue and republish the viewer (takes a few minutes)"
          >
            Apply to catalogue ({decidedCount})
          </button>
        )}
        <button type="button" className="bs-link" disabled={decidedCount === 0} onClick={onExport} title="Download your decisions as JSON for `lit candidates apply`">
          Export ({decidedCount})
        </button>
      </DiscoverHead>

      <p className="discover-rule">
        {ruleLine}{" "}
        <button type="button" className="proj-linkbtn" aria-expanded={showHow} aria-controls={howId} onClick={() => setShowHow((v) => !v)}>
          {showHow ? "Hide how this works" : "How this works"}
        </button>
      </p>
      {sync.mode === "error" && (
        <p role="alert" className="discover-line is-bad">
          {sync.message ?? "The database could not be reached."} Decisions you make now are kept in this browser and sent once the database is reachable again (retry or reload).
        </p>
      )}
      <div id={howId} className="discover-helptext" hidden={!showHow}>
        {admissionRule ? (
          <>
            {admitted.length.toLocaleString()} works were admitted to screening by the rule ({admissionRule.label}) and wait for your decision.
          </>
        ) : (
          <>{admitted.length.toLocaleString()} works passed the automatic title/abstract pre-screen and wait for your decision.</>
        )}{" "}
        They are sorted by the agent's proximity score (an agent draft, 0 to 10), then by a relevance score built from how each one connects to the works you have
        already included.{" "}
        {sync.mode === "error" ? (
          <>Decisions you make now are kept in this browser until the database is reachable again.</>
        ) : sync.mode === "browser" ? (
          <>
            The database is not available on this deployment, so decisions are kept in this browser: export them and run{" "}
            <span className="mono">lit candidates apply &lt;file&gt;</span>.
          </>
        ) : (
          <>Each decision is saved to the database as you make it. “Apply to catalogue” then moves the included ones into the catalogue.</>
        )}
      </div>

      {sync.status === "passcode" && (
        <form
          className="discover-passcode"
          onSubmit={(e) => {
            e.preventDefault();
            if (passcode.trim()) onSubmitPasscode(passcode.trim());
          }}
        >
          <span style={{ color: "#b91c1c" }}>Enter the sync passcode to save your decisions to the database:</span>
          <input
            className="search-input"
            type="password"
            value={passcode}
            onChange={(e) => setPasscode(e.target.value)}
            placeholder="Passcode"
            aria-label="Sync passcode"
          />
          <button className="discover-action" type="submit">
            Save
          </button>
        </form>
      )}
      {sync.applyMessage && (
        <div className={`discover-line ${sync.applyUrl ? "is-good" : "is-bad"}`}>
          {sync.applyMessage}{" "}
          {sync.applyUrl && (
            <a href={sync.applyUrl} target="_blank" rel="noreferrer">
              Watch the run ↗
            </a>
          )}
        </div>
      )}

      <div className="discover-toolbar">
        <DiscoverSearch value={query} onChange={setQuery} placeholder={SEARCH_PLACEHOLDER} />
        {useShow && (
          <TextTabs
            label="Decision"
            value={show}
            onChange={setShow}
            items={[
              { key: "pending", label: "Undecided" },
              { key: "decided", label: "Decided" },
              { key: "all", label: "All" },
            ]}
          />
        )}
        <SmallSwitch on={zoteroFirst} onChange={setZoteroFirst} label="Zotero first" title="List the papers you saved to Zotero first, most recently added first" />
      </div>

      <DiscoverFilter count={activeFilterCount} onClear={clearFilters}>
        <UnifiedFilterSections
          view="screening"
          pool={pool}
          filters={filters}
          onChange={setFilters}
          lensNames={lensNames}
          readingListIds={readingListIds}
          readingListTags={readingListTags}
          relevanceWeights={weights}
          after={
            <FilterSection id="links" title="Citation links" defaultOpen={false} count={linkedOnly ? 1 : 0}>
              <label className="fs-check" title="Only works with at least one citation link to or from an included work">
                <input type="checkbox" checked={linkedOnly} onChange={(e) => setLinkedOnly(e.target.checked)} />
                Linked to included works
              </label>
            </FilterSection>
          }
        />
      </DiscoverFilter>

      {mode === "excluded" && (
        <div className="as-exbanner">
          <strong>Showing hidden papers</strong>
          <span className="pill-group">
            {(
              [
                ["held", "Held back by rule", heldBack.length],
                ["prescreen", "Excluded at pre-screen", admissionRule?.counts?.excluded ?? (loadedRows ? preScreenRows.length : null)],
                ["you", "Excluded by you", youExcludedCandidates.length + humanExcludedRows.length],
              ] as const
            ).map(([k, label, count]) => (
              <button key={k} className={`pill ${scope === k ? "active" : ""}`} aria-pressed={scope === k} onClick={() => { setScope(k); setLimit(100); setOpenId(null); }}>
                {label}
                {count != null ? ` ${count.toLocaleString()}` : ""}
              </button>
            ))}
          </span>
          <span style={{ color: "var(--ink-muted)", flex: "1 1 260px" }}>
            {scope === "prescreen"
              ? "Excluded by the automatic pre-screen. Shown read only: the apply step does not reopen records the pipeline already decided."
              : admissionRule?.description
                ? `Rule: ${admissionRule.description}`
                : "This snapshot has no admission rule yet, so every candidate is admitted."}
          </span>
          <button className="pill" style={{ marginLeft: "auto" }} onClick={() => { setMode("admitted"); setLimit(100); setOpenId(null); }}>
            ← Back to admitted
          </button>
        </div>
      )}

      <div className="discover-table-wrap">
      <table className="queue-table work-table screening-table browse-table discover-table">
        <thead>
          <tr>
            <th style={{ width: 28 }}>#</th>
            <RelevanceAgentHeader
              relevanceActive={sortKey === "score"}
              relevanceTitle="Composite relevance score."
              onRelevance={() => setSortKey("score")}
              agentKey={isAgentKey(sortKey) ? sortKey : null}
              onAgentKey={setSortKey}
            />
            <th>Work</th>
            {header("venue", "Venue", "Publication venue.", "left")}
            {header("year", "Year", "Publication year.")}
            {header(
              "added",
              "Added",
              "When you added the paper to Zotero, or, for a paper not in your Zotero, when a search or sync imported it. Newest first."
            )}
            {header("citations", "Cites", "Global citation count (OpenAlex).")}
            {header("ancestors", "Lib-Ancestors", "Included library works this candidate cites.")}
            {header("descendants", "Lib-Descendants", "Included library works that cite this candidate.")}
            {header("source", "Source", "Open this work in Zotero, or find it if it is not in your library yet. Missing links first.", "left")}
            <th className="col-kw">Keywords</th>
            <th className="discover-actions-th">Actions</th>
          </tr>
        </thead>
        <tbody>
          {rows.slice(0, limit).map((n, idx) => {
            const c = n.candidate;
            const d = decisions[n.id];
            const isOpen = openId === n.id;
            const rel = relevanceOf(n);
            const reason = reasons.get(n.id);
            const isRecord = !n.candidate;
            const score = agentScreenOf(n);
            return (
              <React.Fragment key={n.id}>
                <tr
                  className={mode === "excluded" ? "as-muted" : undefined}
                  style={{
                    cursor: "pointer",
                    background: d?.decision === "include" ? "#f0fdf4" : d?.decision === "exclude" ? "#fef2f2" : undefined,
                  }}
                  onClick={() => setOpenId(isOpen ? null : n.id)}
                >
                  <td className="mono" style={{ color: "var(--ink-faint)" }}>
                    {idx + 1}
                  </td>
                  <td style={{ minWidth: 118 }}>
                    <RelevanceBar relevance={rel} emptyText={isRecord ? "Not in the candidate links: no relevance score" : "Not found in OpenAlex: no links available"} />
                    <div className="as-strip-cell">
                      <ScoreStrip score={score} showKindLabel />
                    </div>
                  </td>
                  <td className="discover-work">
                    <div className="as-title discover-work-title">
                      <span className="dot" style={{ background: DISCIPLINE_COLORS[n.discipline], marginRight: 6 }} />
                      <WorkBadges work={n} />
                      {n.title}
                    </div>
                    <div className="discover-work-authors">
                      {n.authors.slice(0, 3).join(", ")}
                      {n.authors.length > 3 ? " et al." : ""}
                    </div>
                    {reason && <span className="as-reason">{reason}</span>}
                    {(n.zotero_item_key || (c?.found_by?.length ?? 0) > 0) && (
                      <div className="discover-work-meta">
                        {n.zotero_item_key && <ZoteroAddedFlag addedAt={n.zotero_added_at} />}
                        {(c?.found_by ?? []).map((f) => (
                          <span key={f.run_id} className="discover-tag" title={`${f.search_id}: ${f.query}`}>
                            {f.search_id}
                          </span>
                        ))}
                      </div>
                    )}
                  </td>
                  <VenueCell venue={n.venue} />
                  <td className="mono" style={{ textAlign: "right" }}>
                    {n.year ?? "–"}
                  </td>
                  <AddedCell work={n} />
                  <td className="mono" style={{ textAlign: "right" }}>
                    {n.citation_count?.toLocaleString() ?? "–"}
                  </td>
                  <td className="mono" style={{ textAlign: "right", color: c?.cites_included.length ? "#047857" : "var(--ink-faint)" }}>
                    {c?.cites_included.length ?? 0}
                  </td>
                  <td className="mono" style={{ textAlign: "right", color: c?.cited_by_included.length ? "#1d4ed8" : "var(--ink-faint)" }}>
                    {c?.cited_by_included.length ?? 0}
                  </td>
                  <td style={{ whiteSpace: "nowrap" }}>
                    <ZoteroOrFindIt work={n} compact />
                  </td>
                  <td className="col-kw">
                    <span className="discover-kw" title={keywordsOf(n).join(" · ") || undefined}>
                      {keywordsOf(n).slice(0, 4).join(" · ") || "–"}
                    </span>
                  </td>
                  <td onClick={(e) => e.stopPropagation()}>
                    {isRecord ? (
                      <span className="badge" title={READ_ONLY_TITLE} style={{ fontWeight: 500 }}>
                        Read only
                      </span>
                    ) : mode === "excluded" && scope === "you" ? (
                      <button type="button" className="discover-decide" title="Withdraw your exclude decision" onClick={() => onDecide(n.id, null)}>
                        Undo
                      </button>
                    ) : (
                    <div className="discover-decide-row">
                      <button
                        type="button"
                        className={`discover-decide is-include ${d?.decision === "include" ? "on" : ""}`}
                        aria-pressed={d?.decision === "include"}
                        onClick={() => onDecide(n.id, d?.decision === "include" ? null : { decision: "include" })}
                      >
                        Include
                      </button>
                      <button
                        type="button"
                        className={`discover-decide is-exclude ${d?.decision === "exclude" ? "on" : ""}`}
                        aria-pressed={d?.decision === "exclude"}
                        onClick={() => onDecide(n.id, d?.decision === "exclude" ? null : { decision: "exclude" })}
                      >
                        Exclude
                      </button>
                    </div>
                    )}
                  </td>
                </tr>
                {isOpen && (
                  <tr>
                    <td />
                    <td colSpan={11} style={{ background: "var(--bg)", fontSize: 12 }}>
                      <div className="stack-on-mobile" style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.6fr) minmax(0, 1fr)", gap: 18 }}>
                        <div>
                          {n.abstract_source === "pdf_excerpt" && (
                            <div style={{ fontSize: 11, color: "#92400e", marginBottom: 3 }}>
                              Not an abstract: the opening of the PDF you added to Zotero (no abstract could be picked out of it).
                            </div>
                          )}
                          {n.abstract ? (
                            <HighlightableAbstract paperId={n.id} text={n.abstract} style={{ lineHeight: 1.5, margin: 0 }} />
                          ) : (
                            <div style={{ lineHeight: 1.5, color: "var(--ink-faint)" }}>No abstract in the screening log for this record.</div>
                          )}
                          {isRecord && (
                            <div style={{ marginTop: 6 }}>
                              <ZoteroOrFindIt work={n} />
                            </div>
                          )}
                          <div style={{ marginTop: 8, display: "flex", gap: 10, flexWrap: "wrap" }}>
                            {n.url && (
                              <a href={n.url} target="_blank" rel="noreferrer">
                                Open record ↗
                              </a>
                            )}
                            {!isRecord && (
                              <a
                                href="#"
                                onClick={(e) => {
                                  e.preventDefault();
                                  onShowInGraph(n.id);
                                }}
                              >
                                Show in graph →
                              </a>
                            )}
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
                            <ScoreCard score={score} />
                          </div>
                          {!isRecord && (
                          <>
                          {(
                            [
                              ["Cites these included works", c?.cites_included ?? []],
                              ["Cited by these included works", c?.cited_by_included ?? []],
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
                          {(c?.found_by?.length ?? 0) > 0 && (
                            <div style={{ marginBottom: 8 }}>
                              <strong>Found by</strong>
                              <div style={{ marginTop: 2 }}>
                                {(c?.found_by ?? []).map((f) => (
                                  <div key={f.run_id} title={f.query}>
                                    <span className="badge" style={{ fontSize: 10 }}>
                                      {f.search_id}
                                    </span>{" "}
                                    <span style={{ color: "var(--ink-muted)" }}>{f.matched.join(", ")}</span>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}
                          {c?.topic && (
                            <div style={{ color: "var(--ink-muted)" }}>
                              <strong>Topic:</strong> {c.topic}
                            </div>
                          )}
                          {c && c.matched_terms.context.length + c.matched_terms.mechanism.length > 0 && (
                            <div style={{ color: "var(--ink-muted)" }}>
                              <strong>Pre-screen terms:</strong> {[...c.matched_terms.context, ...c.matched_terms.mechanism].join(", ")}
                            </div>
                          )}
                          </>
                          )}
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
      </div>
      {mode === "excluded" && scope !== "held" && (scores.loading || scores.error) && (
        <div style={{ padding: "18px 4px", color: scores.error ? "#b91c1c" : "var(--ink-faint)", fontSize: 12.5 }}>
          {scores.error ? `Could not load the excluded records: ${scores.error}` : "Loading excluded records…"}
        </div>
      )}
      {mode === "excluded" && rows.length === 0 && !scores.loading && !scores.error && (
        <div style={{ padding: "18px 4px", color: "var(--ink-faint)", fontSize: 12.5 }}>
          {pool.length === 0 ? "Nothing in this group." : "No paper in this group matches the filters."}
        </div>
      )}
      {mode === "admitted" && (
        <div className="as-hidden-bar">
          <span>
            Hidden: <strong>{(admissionRule?.counts?.held_back ?? heldBack.length).toLocaleString()}</strong> held back by the rule
            {admissionRule ? ` (${admissionRule.label})` : ""}
            {admissionRule?.counts?.excluded != null && (
              <>
                {" "}
                · <strong>{admissionRule.counts.excluded.toLocaleString()}</strong> excluded at pre-screen
              </>
            )}
            {!admissionRule?.counts?.excluded && " · and the papers excluded at pre-screen"}
          </span>
          <button className="pill" style={{ marginLeft: "auto" }} onClick={() => { setMode("excluded"); setScope(heldBack.length ? "held" : "prescreen"); setLimit(100); setOpenId(null); }}>
            See excluded
          </button>
        </div>
      )}
      {rows.length > limit && (
        <div style={{ textAlign: "center", margin: "12px 0" }}>
          <button className="tab-btn" onClick={() => setLimit(limit + 200)}>
            Show 200 more
          </button>
        </div>
      )}
    </div>
  );
};

/** The Added column: Zotero's dateAdded, else the import date (marked as such). */
function AddedCell({ work }: { work: PaperNode }) {
  const a = addedOf(work);
  if (!a) {
    return (
      <td className="mono" style={{ textAlign: "right", color: "var(--ink-faint)" }} title="No date recorded for this record">
        –
      </td>
    );
  }
  return (
    <td
      className="mono"
      style={{ textAlign: "right", whiteSpace: "nowrap" }}
      title={a.from === "zotero" ? `Added to your Zotero on ${a.date.toLocaleString("en-GB")}` : `Imported on ${a.date.toLocaleDateString("en-GB")} (not in your Zotero)`}
    >
      {shortAddedLabel(a.date)}
      <div style={{ fontSize: 10, color: a.from === "zotero" ? "#047857" : "var(--ink-faint)" }}>{a.from === "zotero" ? "Zotero" : "imported"}</div>
    </td>
  );
}

/** "In your Zotero" flag, with the date the paper was added there when known. */
function ZoteroAddedFlag({ addedAt }: { addedAt?: string }) {
  const d = addedAt ? new Date(addedAt) : null;
  const ok = d && !Number.isNaN(d.getTime());
  const label = ok ? `Zotero · added ${d!.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: d!.getFullYear() === new Date().getFullYear() ? undefined : "numeric" })}` : "In your Zotero";
  return (
    <span
      className="discover-zotero"
      title={ok ? `You added this to Zotero on ${d!.toLocaleString("en-GB")}` : "You saved this to Zotero"}
    >
      {label}
    </span>
  );
}
