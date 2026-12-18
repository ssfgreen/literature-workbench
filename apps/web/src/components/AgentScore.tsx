// Haiku agent screening score: the strip, the score card, the legend, sort headers and filters.
// Every view reads a score through `agentScreenOf` and draws it with these components.
import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { AgentScreen, WorkKind } from "../types";
import { DISCIPLINE_COLORS, type Discipline } from "../types";
import {
  AGENT_KEYS,
  AGENT_KEY_LABELS,
  CRITERIA,
  EMPTY_AGENT_FILTERS,
  FLAGS,
  FOUNDATION_TITLE,
  KIND_LABELS,
  KIND_ORDER,
  PROXIMITY_RAMP,
  criteriaTitle,
  describeScore,
  isFoundation,
  levelOf,
  parseAgentFilters,
  provenanceOf,
  proximityAnchor,
  proximityTitle,
  type AgentFilters,
  type AgentKey,
} from "../utils/agentScore";
import { ensureScreeningScores, screeningScoresIfLoaded, type ScreeningScoreRow } from "../utils/screeningScores";

// ---------------------------------------------------------------------------------------------
// Marks

const KIND_PATHS: Record<WorkKind, React.ReactNode> = {
  empirical_study: <path d="M5.5 1.5h5M6.5 1.5v4L2.8 12a1 1 0 0 0 .9 1.5h8.6a1 1 0 0 0 .9-1.5L9.5 5.5v-4M4.6 9.5h6.8" />,
  theory_or_framework: (
    <>
      <circle cx="8" cy="3" r="1.7" />
      <circle cx="3" cy="12" r="1.7" />
      <circle cx="13" cy="12" r="1.7" />
      <path d="M7.2 4.5 3.8 10.5M8.8 4.5l3.4 6M4.7 12h6.6" />
    </>
  ),
  system_or_design: (
    <>
      <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" />
      <path d="M1.5 5.5h13M6 8l-2 2 2 2M10 8l2 2-2 2" />
    </>
  ),
  review_or_synthesis: <path d="M8 1.8 14.2 5 8 8.2 1.8 5zM1.8 8 8 11.2 14.2 8M1.8 11 8 14.2 14.2 11" />,
  benchmark_or_measure: (
    <>
      <rect x="1.5" y="5" width="13" height="6" rx="1" />
      <path d="M4.5 5v2.5M7 5v3.5M9.5 5v2.5M12 5v3.5" />
    </>
  ),
  methods_reference: <path d="M8 3.5C6.5 2.3 4 2 1.8 2.5v10c2.2-.5 4.7-.2 6.2 1 1.5-1.2 4-1.5 6.2-1v-10C12 2 9.5 2.3 8 3.5zM8 3.5v10" />,
  policy_or_commentary: (
    <>
      <path d="M2 2.5h12v8.5H7l-3 2.8V11H2z" />
      <path d="M5 5.5h6M5 8h4" />
    </>
  ),
  other: <circle cx="8" cy="8" r="2.2" />,
};

export const KindIcon: React.FC<{ kind: WorkKind }> = ({ kind }) => (
  <svg className="as-kind" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.2} strokeLinejoin="round" strokeLinecap="round">
    <title>{KIND_LABELS[kind] ?? "Other"}</title>
    {KIND_PATHS[kind] ?? KIND_PATHS.other}
  </svg>
);

export const ProximityChip: React.FC<{ score: AgentScreen | null; large?: boolean }> = ({ score, large }) => {
  if (!score)
    return (
      <span className={`as-px none ${large ? "lg" : ""}`} title="Not scored yet">
        ·
      </span>
    );
  const p = Math.max(0, Math.min(10, Math.round(score.proximity)));
  return (
    <span
      className={`as-px ${score.include ? "" : "skip"} ${large ? "lg" : ""}`}
      style={score.include ? { background: PROXIMITY_RAMP[p], color: p >= 5 ? "#fff" : "#1c1917" } : undefined}
      title={proximityTitle(score)}
    >
      {score.proximity}
    </span>
  );
};

export const CriteriaBars: React.FC<{ score: AgentScreen }> = ({ score }) => (
  <span className={`as-bars ${score.cannot_judge ? "dim" : ""}`} title={criteriaTitle(score)}>
    {CRITERIA.map((c) => (
      <i key={c.letter} className={`l${levelOf(score, c.field)}`} />
    ))}
  </span>
);

export const FlagMark: React.FC<{ field: (typeof FLAGS)[number]["field"] }> = ({ field }) => {
  const f = FLAGS.find((x) => x.field === field)!;
  return (
    <span className={`as-flag ${f.cls}`} title={f.title}>
      {f.glyph}
    </span>
  );
};

/** The must-read mark for a source text (lineage role 3). */
export const FoundationMark: React.FC = () => (
  <span className="as-flag fnd" title={FOUNDATION_TITLE}>
    F
  </span>
);

export const FlagMarks: React.FC<{ score: AgentScreen }> = ({ score }) => (
  <>
    {FLAGS.filter((f) => score[f.field]).map((f) => (
      <FlagMark key={f.field} field={f.field} />
    ))}
  </>
);

const isTouchLayout = () =>
  typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(max-width: 760px), (hover: none) and (pointer: coarse)").matches;

/**
 * The score strip. `micro`: chip and flags. `compact`: chip, bars, kind icon, flags.
 * On touch layouts a tap opens the score card in a bottom sheet (there is no hover there).
 */
export const ScoreStrip: React.FC<{
  score: AgentScreen | null;
  density?: "micro" | "compact";
  showKindLabel?: boolean;
  /** Only the proximity chip and the kind icon: no foundation mark, criteria bars or flags. */
  minimal?: boolean;
}> = ({ score, density = "compact", showKindLabel, minimal }) => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <span
        className="as-strip"
        role="img"
        aria-label={describeScore(score)}
        onClick={(e) => {
          if (!score || !isTouchLayout()) return;
          e.stopPropagation();
          setOpen(true);
        }}
      >
        <ProximityChip score={score} />
        {!minimal && isFoundation(score) && <FoundationMark />}
        {!minimal && score && density === "compact" && <CriteriaBars score={score} />}
        {score && density === "compact" && <KindIcon kind={score.work_kind} />}
        {!minimal && score && <FlagMarks score={score} />}
        {score && showKindLabel && <span className="as-kind-label">{KIND_LABELS[score.work_kind] ?? "Other"}</span>}
      </span>
      {open && score && (
        <BottomSheet title="Agent score" onClose={() => setOpen(false)}>
          <ScoreCard score={score} bare />
        </BottomSheet>
      )}
    </>
  );
};

/** A bottom sheet for phones, rendered on <body>. Clicks inside never reach the row underneath. */
export const BottomSheet: React.FC<{ title: string; onClose: () => void; actions?: React.ReactNode; children: React.ReactNode }> = ({
  title,
  onClose,
  actions,
  children,
}) => {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return createPortal(
    <div className="as-sheet-wrap" onClick={(e) => e.stopPropagation()}>
      <div className="as-sheet-backdrop" onClick={onClose} aria-hidden="true" />
      <div className="as-sheet" role="dialog" aria-label={title}>
        <div className="as-sheet-head">
          <strong>{title}</strong>
          <span style={{ display: "inline-flex", gap: 6 }}>
            {actions}
            <button className="pill" onClick={onClose}>
              Close
            </button>
          </span>
        </div>
        {children}
      </div>
    </div>,
    document.body
  );
};

// ---------------------------------------------------------------------------------------------
// Score card

const LENS_DISCIPLINE: Record<string, Discipline> = {
  "hci-offloading-reliance": "HCI",
  "nlp-behavior-alignment": "NLP",
  "cogpsy-metacognition": "CogPsy",
  "aied-teaching-relational": "AIEd",
};
const lensColour = (id: string): string => {
  const d = LENS_DISCIPLINE[id] ?? (Object.keys(DISCIPLINE_COLORS).find((k) => id.toLowerCase().startsWith(k.toLowerCase())) as Discipline | undefined);
  return d ? DISCIPLINE_COLORS[d] : "#64748b";
};

export const ScoreCard: React.FC<{ score: AgentScreen | null; bare?: boolean }> = ({ score, bare }) => {
  if (!score)
    return (
      <div className={`as-card ${bare ? "bare" : ""}`}>
        <h4>
          <span>Agent screen</span>
        </h4>
        <div style={{ display: "flex", gap: 8, alignItems: "center", color: "var(--ink-faint)" }}>
          <ProximityChip score={null} /> Not scored yet.
        </div>
      </div>
    );
  return (
    <div className={`as-card ${bare ? "bare" : ""}`}>
      <h4>
        <span>Agent screen</span>
        <span className="badge as-draft">agent draft</span>
      </h4>
      <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
        <ProximityChip score={score} large />
        <div>
          <strong>Proximity {score.proximity} of 10</strong> · {proximityAnchor(score.proximity)}
          <br />
          <span style={{ color: "var(--ink-muted)" }}>
            Suggestion: {score.include ? <strong style={{ color: "#047857" }}>look</strong> : <strong>skip</strong>}
          </span>
        </div>
      </div>
      {isFoundation(score) && (
        <div className="as-foundation" title={FOUNDATION_TITLE}>
          <FoundationMark /> <strong>Foundation, must read.</strong> A source text for an idea the thesis builds on. Proximity measures overlap with the thesis, not
          importance, so a foundation usually sits at 4.
        </div>
      )}
      {score.about && <div className="as-about">{score.about}</div>}
      {CRITERIA.map((c) => {
        const v = levelOf(score, c.field);
        return (
          <div key={c.letter} className="as-crow">
            <span className="k">{c.letter}</span>
            <span>{c.label}</span>
            <span className="as-seg">
              {[1, 2, 3].map((i) => (
                <i key={i} className={v >= i ? "on" : ""} />
              ))}
            </span>
            <span className="anchor">
              {v} · {c.anchors[v]}
            </span>
          </div>
        );
      })}
      <div style={{ marginTop: 7, display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
        <span className="pill as-static">
          <KindIcon kind={score.work_kind} /> {KIND_LABELS[score.work_kind] ?? "Other"}
        </span>
        {(score.lenses ?? []).map((l) => (
          <span key={l} className="pill as-static">
            <span className="as-lens" style={{ background: lensColour(l) }} />
            {l}
          </span>
        ))}
        {FLAGS.filter((f) => score[f.field]).map((f) => (
          <span key={f.field} className="pill as-static" title={f.title}>
            <span className={`as-flag ${f.cls}`}>{f.glyph}</span>
            {f.name}
          </span>
        ))}
      </div>
      <div className="as-prov">{provenanceOf(score)} A reading aid, not a screening decision.</div>
    </div>
  );
};

// ---------------------------------------------------------------------------------------------
// Legend

const LEGEND_KEY = "lit.scoreLegendOpen";

/** The agent score key. `inSidebar` drops the box and the phone pill: the filter sidebar gives it a heading. */
export const ScoreLegend: React.FC<{ inSidebar?: boolean }> = ({ inSidebar = false }) => {
  const [open, setOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem(LEGEND_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [sheet, setSheet] = useState(false);
  const toggle = () => {
    const next = !open;
    setOpen(next);
    try {
      localStorage.setItem(LEGEND_KEY, next ? "1" : "0");
    } catch {
      /* private mode */
    }
  };
  const body = (expanded: boolean) => (
    <>
      <span>
        <span className="as-ramp">
          {PROXIMITY_RAMP.map((c, i) => (
            <span key={i} style={{ background: c, color: i >= 5 ? "#fff" : "#1c1917" }}>
              {i}
            </span>
          ))}
        </span>{" "}
        proximity to the thesis
      </span>
      <span>
        <ProximityChip score={{ proximity: 6, include: 1 } as AgentScreen} /> suggests a look
      </span>
      <span>
        <ProximityChip score={{ proximity: 2, include: 0 } as AgentScreen} /> suggests skip
      </span>
      <span>
        <ProximityChip score={null} /> not scored
      </span>
      <span>
        <CriteriaBars score={{ human_thinking: 3, model_behaviour: 2, lineage_role: 1, setting_closeness: 0 } as AgentScreen} />{" "}
        <span className="mono">H M L S</span> human thinking, model behaviour, lineage, setting (0 to 3)
      </span>
      <span>
        <FoundationMark /> foundation, must read (lineage 3)
      </span>
      {FLAGS.map((f) => (
        <span key={f.field}>
          <span className={`as-flag ${f.cls}`}>{f.glyph}</span> {f.name.toLowerCase()}
        </span>
      ))}
      {expanded && (
        <span className="as-legend-more">
          {KIND_ORDER.map((k) => (
            <span key={k}>
              <KindIcon kind={k} />
              {KIND_LABELS[k]}
            </span>
          ))}
          <span style={{ flexBasis: "100%", color: "var(--ink-muted)" }}>
            Proximity anchors: 10 {proximityAnchor(10)}, 8 {proximityAnchor(8)}, 6 {proximityAnchor(6)}, 4 {proximityAnchor(4)}, 2{" "}
            {proximityAnchor(2)}, 0 {proximityAnchor(0)}. Odd values sit between two anchors. Scores are agent drafts.
          </span>
        </span>
      )}
    </>
  );
  if (inSidebar) {
    return (
      <div className="as-legend as-legend-side">
        {body(open)}
        <button className="as-link" onClick={toggle} aria-expanded={open}>
          {open ? "Fewer details ▴" : "Kinds and anchors ▸"}
        </button>
      </div>
    );
  }
  return (
    <>
      <div className="as-legend">
        <strong>Agent screen</strong>
        {body(open)}
        <button className="as-link" onClick={toggle} aria-expanded={open}>
          {open ? "Fewer details ▴" : "Kinds and anchors ▸"}
        </button>
      </div>
      <button className="pill as-legend-pill" onClick={() => setSheet(true)}>
        Agent score legend
      </button>
      {sheet && (
        <BottomSheet title="Agent score legend" onClose={() => setSheet(false)}>
          <div className="as-legend as-legend-sheet">{body(true)}</div>
        </BottomSheet>
      )}
    </>
  );
};

// ---------------------------------------------------------------------------------------------
// Sort header for the second (Relevance) cell

export const RelevanceAgentHeader: React.FC<{
  relevanceActive: boolean;
  relevanceTitle: string;
  onRelevance: () => void;
  agentKey: AgentKey | null;
  onAgentKey: (k: AgentKey) => void;
  /** Light tables offer only P. */
  keys?: AgentKey[];
}> = ({ relevanceActive, relevanceTitle, onRelevance, agentKey, onAgentKey, keys = AGENT_KEYS }) => (
  <th className="rel-agent-th" style={{ whiteSpace: "nowrap", textAlign: "left" }}>
    <button className={`rel-sort ${relevanceActive ? "on" : ""}`} title={`${relevanceTitle} Click to sort.`} aria-pressed={relevanceActive} onClick={onRelevance}>
      Relevance {relevanceActive ? "▾" : ""}
    </button>
    <span className="agent-sort">
      <span className="agent-sort-label">Agent</span>
      {keys.map((k) => (
        <button
          key={k}
          className={`agent-key ${agentKey === k ? "on" : ""}`}
          aria-pressed={agentKey === k}
          title={`${AGENT_KEY_LABELS[k]} (agent draft score). Click to sort.`}
          onClick={() => onAgentKey(k)}
        >
          <span className="d">{k}</span>
          <span className="m">
            {k === "P" ? "Proximity" : k}
            {agentKey === k ? " ▾" : ""}
          </span>
        </button>
      ))}
    </span>
  </th>
);

// ---------------------------------------------------------------------------------------------
// Filters

export function usePersistentAgentFilters(storageKey: string | null): [AgentFilters, (f: AgentFilters) => void] {
  const [filters, setFilters] = useState<AgentFilters>(() => {
    if (!storageKey) return EMPTY_AGENT_FILTERS;
    try {
      const raw = localStorage.getItem(storageKey);
      return raw ? parseAgentFilters(JSON.parse(raw)?.filters ?? JSON.parse(raw)) : EMPTY_AGENT_FILTERS;
    } catch {
      return EMPTY_AGENT_FILTERS;
    }
  });
  const update = (f: AgentFilters) => {
    setFilters(f);
    if (!storageKey) return;
    try {
      const prev = JSON.parse(localStorage.getItem(storageKey) || "{}");
      localStorage.setItem(storageKey, JSON.stringify({ ...prev, filters: f }));
    } catch {
      /* private mode */
    }
  };
  return [filters, update];
}

/** An 11 bar proximity histogram (a read out, not a control). Bars under `cut` are pale. */
export const ProximityHistogram: React.FC<{ bins: number[]; cut?: number; width?: number; height?: number; title?: string }> = ({
  bins,
  cut = 0,
  width = 100,
  height = 22,
  title = "Works by proximity, 0 to 10",
}) => {
  const max = Math.max(1, ...bins);
  const bw = Math.max(2, Math.floor((width - 10) / 11));
  return (
    <span className="as-hist" style={{ height }} title={`${title}: ${bins.join(", ")}`}>
      {bins.map((v, i) => (
        <i
          key={i}
          style={{
            width: bw,
            height: v ? Math.max(1, Math.round((v / max) * (height - 1))) : 0,
            background: i < cut ? "#e0deda" : PROXIMITY_RAMP[Math.max(i, 4)],
          }}
        />
      ))}
    </span>
  );
};

// ---------------------------------------------------------------------------------------------
// Lazy screening_scores.json


/** Loads screening_scores.json once `enabled` turns true (never on page load). */
export function useScreeningScores(enabled: boolean): { rows: Map<string, ScreeningScoreRow> | null; loading: boolean; error: string | null } {
  const [rows, setRows] = useState<Map<string, ScreeningScoreRow> | null>(() => screeningScoresIfLoaded());
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled || rows) return;
    let live = true;
    ensureScreeningScores()
      .then((m) => live && setRows(m))
      .catch((e) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
  }, [enabled, rows]);
  return { rows, loading: enabled && !rows && !error, error };
}
