import React from "react";
import type { PipelineStage } from "../../types";
import { requestQueueView } from "../../utils/queueView";
import { boxStyle } from "./styles";

interface Props {
  pipeline: PipelineStage[];
  onOpenStage?: (stage: number) => void;
  onOpenScreening?: () => void;
  onOpenQueue: () => void;
}

/** One linear path: every work sits at exactly one stage. */
export const PipelinePath: React.FC<Props> = ({ pipeline, onOpenStage, onOpenScreening, onOpenQueue }) => (
  <div style={{ marginBottom: 24 }}>
    <h3 style={{ margin: "0 0 2px", fontFamily: "var(--font-serif)", fontSize: 16 }}>Pipeline: One Path From Identified to Synthesised</h3>
    <div style={{ fontSize: 11.5, color: "var(--ink-faint)", marginBottom: 10 }}>
      Each stage is a subset of the one above it. The counts on the right of each row are what stops at that stage. Relevance
      is only judged with an abstract in hand: a record with no abstract is neither excluded nor offered for screening, it
      goes on the fetch list. The graph draws stage 2 onwards, and only works that have an abstract.
    </div>
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      {pipeline.map((p) => {
        const top = pipeline[0].count || 1;
        const width = Math.max(3, Math.sqrt(p.count / top) * 100);
        return (
          <div key={p.stage} className="stack-on-mobile" style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.5fr) minmax(0, 1fr)", gap: 14, alignItems: "center" }}>
            <div style={{ ...boxStyle, position: "relative", overflow: "hidden", padding: "8px 12px" }}>
              <div style={{ position: "absolute", inset: 0, width: `${width}%`, background: "#eff6ff" }} />
              <div style={{ position: "relative", display: "flex", alignItems: "baseline", gap: 10, flexWrap: "wrap" }}>
                <span className="mono" style={{ color: "var(--ink-faint)" }}>
                  {p.stage}
                </span>
                <strong style={{ fontSize: 13.5 }}>{p.label}</strong>
                <strong className="mono" style={{ fontSize: 14 }}>
                  {p.count.toLocaleString()}
                </strong>
                <span style={{ color: "var(--ink-faint)", fontSize: 11.5 }}>{p.description}</span>
                <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
                  {p.stage === 2 && onOpenScreening && (
                    <button className="pill" onClick={onOpenScreening}>
                      Screen →
                    </button>
                  )}
                  {p.stage >= 2 && onOpenStage && (
                    <button
                      className="pill"
                      onClick={() => onOpenStage(p.stage)}
                      title={`${p.in_graph.toLocaleString()} of these have an abstract and are drawn in the graph`}
                    >
                      Graph ({p.in_graph.toLocaleString()}) →
                    </button>
                  )}
                </span>
              </div>
            </div>
            <div style={{ fontSize: 12, color: "var(--ink-muted)" }}>
              {p.dropped > 0 && (
                <>
                  ↳ <strong>{p.dropped.toLocaleString()}</strong> {p.dropped_label}
                </>
              )}
              {(p.also_dropped ?? [])
                .filter((d) => d.count > 0)
                .map((d) => (
                  <div key={d.key} style={{ marginTop: 3 }} data-pipeline-drop={d.key}>
                    ↳ <strong>{d.count.toLocaleString()}</strong> {d.label}{" "}
                    {d.key === "missing_abstract" && (
                      <button
                        className="pill"
                        style={{ padding: "1px 8px", fontSize: 11 }}
                        onClick={() => {
                          requestQueueView("missing_abstract");
                          onOpenQueue();
                        }}
                      >
                        Fetch list →
                      </button>
                    )}
                  </div>
                ))}
            </div>
          </div>
        );
      })}
    </div>
  </div>
);
