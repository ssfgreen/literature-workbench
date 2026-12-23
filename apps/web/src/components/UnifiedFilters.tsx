// The one filter sidebar used by Library, Graph, Screening, Triage and the Reading List.
// Sections come from VIEW_SECTIONS; counts come from the view's own pool of works.

import React, { useMemo, useState } from "react";
import { DISCIPLINE_COLORS, DISCIPLINE_ORDER, agentScreenOf, type Discipline, type PaperNode, type RelevancePart } from "../types";
import { CRITERIA, FLAGS, KIND_LABELS, KIND_ORDER, proximityHistogram } from "../utils/agentScore";
import { tierCounts, type TierKey } from "../utils/venueTier";
import {
  DEFAULT_OPEN,
  PROXIMITY_CUTS,
  RELEVANCE_CUTS,
  VIEW_SECTIONS,
  clearUnifiedFilters,
  countUnifiedFilters,
  keywordsOfWork,
  matchesFullText,
  sectionCount,
  type FullTextFilter,
  type SectionId,
  type UnifiedFilters,
  type ViewId,
} from "../utils/unifiedFilters";
import { FlagMark, FoundationMark, KindIcon, ProximityHistogram, ScoreLegend } from "./AgentScore";
import { FilterKey, FilterSection } from "./FilterSidebar";
import { RelevanceLegend } from "./RelevanceBadge";
import { TierFilter } from "./VenueTier";

const FULL_TEXT_LABELS: Array<[Exclude<FullTextFilter, "all">, string, string]> = [
  ["no_pdf", "No PDF in Zotero", "Not converted yet and no PDF attached in Zotero (not in Zotero, or in Zotero without a PDF)"],
  ["awaiting_ingest", "PDF awaiting conversion", "A PDF is attached in Zotero, but the full text has not been converted yet"],
  ["not_ingested", "Not converted", "The full text has not been converted yet (no PDF, or a PDF awaiting conversion)"],
  ["ingested", "Converted", "The full text has been converted to Markdown in the store"],
];

const TITLES: Record<SectionId, string> = {
  proximity: "Proximity at least",
  kind: "Kind of work",
  tier: "Venue tier",
  discipline: "Discipline",
  flags: "Flags and suggestion",
  criteria: "Criteria at least",
  relevance: "Relevance at least",
  lens: "Lens",
  fullText: "Full text",
  readingList: "Reading list",
  keywords: "Keywords",
};

const HINTS: Partial<Record<SectionId, string>> = {
  proximity: "Agent proximity to the thesis, 0 to 10 (an agent draft). Unscored works show only when this is All.",
  tier: "Venue prestige: rubric rating of the canonical venue, SJR quartile for other journals",
  criteria: "Agent criterion scores, 0 to 3",
  relevance: "Relevance score, 0 to 100, from links to included works, searches, terms and citations",
};

/** The view's active filter count and a Clear that only clears what the view shows. */
export function useUnifiedCount(view: ViewId, f: UnifiedFilters, onChange: (f: UnifiedFilters) => void) {
  return { count: countUnifiedFilters(f, view), clear: () => onChange(clearUnifiedFilters(f, view)) };
}

export const UnifiedFilterSections: React.FC<{
  view: ViewId;
  /** The works the view filters, for the counts beside each option. */
  pool: PaperNode[];
  filters: UnifiedFilters;
  onChange: (f: UnifiedFilters) => void;
  lensNames?: Map<string, string>;
  readingListIds?: ReadonlySet<string>;
  /** Reading list tags by paper id, for the tag pills under "Reading list". */
  readingListTags?: ReadonlyMap<string, readonly string[]>;
  /** View-specific sections shown first (the graph's stages) and after the shared ones. */
  before?: React.ReactNode;
  after?: React.ReactNode;
  relevanceWeights?: Record<RelevancePart, { points: number; saturates_at: string }> | null;
  /** The works the proximity histogram counts: by default the pool. The graph passes every work its other filters keep. */
  histPool?: PaperNode[];
}> = ({ view, pool, filters: f, onChange, lensNames, readingListIds, readingListTags, before, after, relevanceWeights, histPool }) => {
  const sections = VIEW_SECTIONS[view];
  const a = f.agent;
  const setAgent = (patch: Partial<UnifiedFilters["agent"]>) => onChange({ ...f, agent: { ...a, ...patch } });
  const toggle = <T,>(list: T[], v: T): T[] => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

  const hist = useMemo(() => (sections.includes("proximity") ? proximityHistogram((histPool ?? pool).map(agentScreenOf)) : null), [histPool, pool, sections]);

  const disciplineCounts = useMemo(() => {
    const m = new Map<Discipline, number>();
    for (const n of pool) m.set(n.discipline, (m.get(n.discipline) ?? 0) + 1);
    return DISCIPLINE_ORDER.filter((d) => m.has(d) || f.disciplines.includes(d)).map((d) => [d, m.get(d) ?? 0] as const);
  }, [pool, f.disciplines]);

  const tierCountMap = useMemo(() => tierCounts(pool.map((n) => n.venue)), [pool]);

  const lensCounts = useMemo(() => {
    const m = new Map<string, { total: number; inferred: number }>();
    for (const n of pool)
      for (const l of n.lenses ?? []) {
        const c = m.get(l.lens_id) ?? { total: 0, inferred: 0 };
        c.total += 1;
        if (l.inferred) c.inferred += 1;
        m.set(l.lens_id, c);
      }
    for (const id of f.lenses) if (!m.has(id)) m.set(id, { total: 0, inferred: 0 });
    return [...m.entries()].sort((x, y) => y[1].total - x[1].total);
  }, [pool, f.lenses]);

  const fullTextCounts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const [k] of FULL_TEXT_LABELS) c[k] = 0;
    for (const n of pool) for (const [k] of FULL_TEXT_LABELS) if (matchesFullText(n, k)) c[k]++;
    return c;
  }, [pool]);

  const onListCount = useMemo(() => (readingListIds ? pool.filter((n) => readingListIds.has(n.id)).length : 0), [pool, readingListIds]);

  // Tags on the reading list entries of the works here, most used first; a chosen tag stays shown at 0.
  const tagCounts = useMemo(() => {
    const m = new Map<string, { key: string; label: string; count: number }>();
    if (readingListTags)
      for (const n of pool)
        for (const t of new Set(readingListTags.get(n.id) ?? [])) {
          const key = t.toLowerCase();
          const e = m.get(key) ?? { key, label: t, count: 0 };
          e.count++;
          m.set(key, e);
        }
    // A chosen tag no work here carries keeps the spelling it has elsewhere on the list.
    const spelling = (key: string) => {
      for (const tags of readingListTags?.values() ?? []) for (const t of tags) if (t.toLowerCase() === key) return t;
      return key;
    };
    for (const key of f.readingListTags) if (!m.has(key)) m.set(key, { key, label: spelling(key), count: 0 });
    return [...m.values()].sort((x, y) => y.count - x.count || x.label.localeCompare(y.label, undefined, { sensitivity: "base" }));
  }, [pool, readingListTags, f.readingListTags]);

  const section = (id: SectionId, body: React.ReactNode) =>
    sections.includes(id) ? (
      <FilterSection key={id} id={id} title={TITLES[id]} hint={HINTS[id]} defaultOpen={DEFAULT_OPEN.has(id)} count={sectionCount(f, id)}>
        {body}
      </FilterSection>
    ) : null;

  const flagPill = (key: "ceOnly" | "hideDifferentSense" | "hideCannotJudge", field: (typeof FLAGS)[number]["field"], text: string) => (
    <button className={`pill ${a[key] ? "active" : ""}`} aria-pressed={a[key]} title={FLAGS.find((x) => x.field === field)!.title} onClick={() => setAgent({ [key]: !a[key] })}>
      <FlagMark field={field} />
      {text}
    </button>
  );

  return (
    <>
      {before}
      {section(
        "proximity",
        <>
          <div className="pill-group" role="group" aria-label="Proximity at least">
            {PROXIMITY_CUTS.map((c) => (
              <button key={c} className={`pill ${a.minProximity === c ? "active" : ""}`} aria-pressed={a.minProximity === c} onClick={() => setAgent({ minProximity: c })}>
                {c === 0 ? "All" : `≥ ${c}`}
              </button>
            ))}
          </div>
          {hist && (
            <div style={{ marginTop: 7 }}>
              <ProximityHistogram bins={hist.bins} cut={a.minProximity} width={176} title="Works here by proximity" />
              <div className="mono fs-sub" style={{ display: "flex", justifyContent: "space-between", width: 176, marginTop: 1 }}>
                <span>0</span>
                <span>{hist.unscored ? `${hist.unscored.toLocaleString()} unscored` : "proximity"}</span>
                <span>10</span>
              </div>
            </div>
          )}
        </>
      )}
      {section(
        "kind",
        <div className="pill-group">
          {KIND_ORDER.map((k) => (
            <button key={k} className={`pill ${a.kinds.includes(k) ? "active" : ""}`} aria-pressed={a.kinds.includes(k)} onClick={() => setAgent({ kinds: toggle(a.kinds, k) })}>
              <KindIcon kind={k} />
              {KIND_LABELS[k]}
            </button>
          ))}
        </div>
      )}
      {section("tier", <TierFilter value={new Set(f.tiers)} onChange={(next) => onChange({ ...f, tiers: [...next] as TierKey[] })} counts={tierCountMap} showLabel={false} />)}
      {section(
        "discipline",
        <div className="pill-group">
          {disciplineCounts.map(([d, c]) => (
            <button key={d} className={`pill ${f.disciplines.includes(d) ? "active" : ""}`} aria-pressed={f.disciplines.includes(d)} onClick={() => onChange({ ...f, disciplines: toggle(f.disciplines, d) })}>
              <span className="dot" style={{ background: DISCIPLINE_COLORS[d] }} />
              {d} {c.toLocaleString()}
            </button>
          ))}
        </div>
      )}
      {section(
        "flags",
        <div className="pill-group">
          <button
            className={`pill ${a.foundationsOnly ? "active" : ""}`}
            aria-pressed={a.foundationsOnly}
            title="Must reads: only source texts (lineage role 3), whatever their proximity. The proximity minimum is ignored while this is on."
            onClick={() => setAgent({ foundationsOnly: !a.foundationsOnly })}
          >
            <FoundationMark />
            Foundations only
          </button>
          {flagPill("ceOnly", "counter_evidence", "Counter evidence only")}
          {flagPill("hideDifferentSense", "different_sense", "Hide different sense")}
          {flagPill("hideCannotJudge", "cannot_judge", "Hide cannot judge")}
          <button className={`pill ${a.suggestedOnly ? "active" : ""}`} aria-pressed={a.suggestedOnly} title="Only works the agent suggests a look at" onClick={() => setAgent({ suggestedOnly: !a.suggestedOnly })}>
            Suggested only
          </button>
        </div>
      )}
      {section(
        "criteria",
        CRITERIA.map((c) => (
          <div key={c.letter} className="fs-crit" role="group" aria-label={c.label}>
            <span className="fs-crit-label" title={c.label}>
              <span className="mono">{c.letter}</span> {c.label}
            </span>
            <span className="pill-group">
              {[0, 1, 2, 3].map((v) => (
                <button key={v} className={`pill ${a.crit[c.letter] === v ? "active" : ""}`} aria-pressed={a.crit[c.letter] === v} onClick={() => setAgent({ crit: { ...a.crit, [c.letter]: v } })}>
                  {v === 0 ? "any" : v}
                </button>
              ))}
            </span>
          </div>
        ))
      )}
      {section(
        "relevance",
        <div className="pill-group" role="group" aria-label="Relevance at least">
          {RELEVANCE_CUTS.map((c) => (
            <button key={c} className={`pill ${f.minRelevance === c ? "active" : ""}`} aria-pressed={f.minRelevance === c} onClick={() => onChange({ ...f, minRelevance: c })}>
              {c === 0 ? "All" : `≥ ${c}`}
            </button>
          ))}
        </div>
      )}
      {section(
        "lens",
        <>
          <div className="pill-group">
            {lensCounts.map(([id, c]) => (
              <button
                key={id}
                className={`pill ${f.lenses.includes(id) ? "active" : ""}`}
                aria-pressed={f.lenses.includes(id)}
                title={c.inferred ? `${c.inferred.toLocaleString()} of these were inferred from keywords and text` : undefined}
                onClick={() => onChange({ ...f, lenses: toggle(f.lenses, id) })}
              >
                {lensNames?.get(id) ?? id} {c.total.toLocaleString()}
              </button>
            ))}
            {lensCounts.length === 0 && <span className="fs-note">No lens here.</span>}
          </div>
          <label className="fs-check" style={{ marginTop: 6 }} title="Works no lens search found, filed under a lens by matching their keywords and text, or by discipline.">
            <input type="checkbox" checked={f.includeInferredLens} onChange={(e) => onChange({ ...f, includeInferredLens: e.target.checked })} />
            Include inferred works
          </label>
        </>
      )}
      {section(
        "fullText",
        <div className="pill-group">
          {FULL_TEXT_LABELS.map(([k, label, title]) => (
            <button key={k} className={`pill ${f.fullText === k ? "active" : ""}`} aria-pressed={f.fullText === k} title={title} onClick={() => onChange({ ...f, fullText: f.fullText === k ? "all" : k })}>
              {label} {fullTextCounts[k].toLocaleString()}
            </button>
          ))}
        </div>
      )}
      {section(
        "readingList",
        <>
          <label className="fs-check">
            <input type="checkbox" checked={f.onReadingList} onChange={(e) => onChange({ ...f, onReadingList: e.target.checked })} />
            Only works on the reading list{readingListIds ? ` (${onListCount.toLocaleString()})` : ""}
          </label>
          {readingListTags && (
            <>
              <div className="fs-note" style={{ marginTop: 6 }}>
                With tag
              </div>
              <div className="pill-group" role="group" aria-label="Reading list tag">
                {tagCounts.map((t) => (
                  <button
                    key={t.key}
                    className={`pill ${f.readingListTags.includes(t.key) ? "active" : ""}`}
                    aria-pressed={f.readingListTags.includes(t.key)}
                    title={`Only works whose reading list entry is tagged "${t.label}"`}
                    onClick={() => onChange({ ...f, readingListTags: toggle(f.readingListTags, t.key) })}
                  >
                    {t.label} ({t.count.toLocaleString()})
                  </button>
                ))}
                {tagCounts.length === 0 && <span className="fs-note">No tagged works here.</span>}
              </div>
            </>
          )}
        </>
      )}
      {section("keywords", <KeywordPicker pool={pool} selected={f.keywords} onChange={(keywords) => onChange({ ...f, keywords })} />)}
      {after}
      <FilterKey>
        {relevanceWeights && (
          <>
            <h4>Relevance (0 to 100)</h4>
            <RelevanceLegend weights={relevanceWeights} inSidebar />
          </>
        )}
        <h4>Agent screen</h4>
        <ScoreLegend inSidebar />
      </FilterKey>
    </>
  );
};

/** Keywords of the works in view, most common first, with a find box. */
const KeywordPicker: React.FC<{ pool: PaperNode[]; selected: string[]; onChange: (k: string[]) => void }> = ({ pool, selected, onChange }) => {
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(20);
  const stats = useMemo(() => {
    const m = new Map<string, { key: string; label: string; count: number }>();
    for (const n of pool)
      for (const k of new Set(keywordsOfWork(n).map((x) => x.trim()).filter(Boolean))) {
        const key = k.toLowerCase();
        const e = m.get(key) ?? { key, label: k, count: 0 };
        e.count++;
        m.set(key, e);
      }
    return [...m.values()].sort((x, y) => y.count - x.count || x.key.localeCompare(y.key));
  }, [pool]);
  const q = query.trim().toLowerCase();
  const matching = stats.filter((k) => !q || k.key.includes(q));
  const chosen = selected.map((key) => stats.find((s) => s.key === key) ?? { key, label: key, count: 0 });
  const rest = matching.filter((k) => !selected.includes(k.key));
  return (
    <>
      <input className="search-input fs-search" placeholder={`Find among ${stats.length.toLocaleString()} keywords…`} value={query} onChange={(e) => setQuery(e.target.value)} />
      <div className="pill-group">
        {[...chosen, ...rest.slice(0, limit)].map((k) => (
          <button
            key={k.key}
            className={`pill ${selected.includes(k.key) ? "active" : ""}`}
            aria-pressed={selected.includes(k.key)}
            onClick={() => onChange(selected.includes(k.key) ? selected.filter((x) => x !== k.key) : [...selected, k.key])}
          >
            {k.label} {k.count.toLocaleString()}
          </button>
        ))}
        {matching.length === 0 && <span className="fs-note">No keywords match.</span>}
      </div>
      {rest.length > limit && (
        <button className="fs-more" onClick={() => setLimit(limit + 40)}>
          Show more
        </button>
      )}
    </>
  );
};
