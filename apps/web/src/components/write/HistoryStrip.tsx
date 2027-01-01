// How the draft came to be: one column for each step, words added above the line and words removed below
// it, in the colour of whoever did it. Choosing one shows the draft as it was after that step.
import React, { useMemo } from "react";
import { stepSize, type WriteStep } from "@lit-workbench/core/write";
import { plural, when } from "./parts";

const WHO = { you: "You", ai: "AI", src: "Brought in" } as const;

export const HistoryStrip: React.FC<{ steps: WriteStep[]; at: number | null; onPick: (index: number | null) => void; onBack: () => void }> = ({ steps, at, onPick, onBack }) => {
  const rows = useMemo(() => steps.map((step, index) => ({ step, index, ...stepSize(step) })).filter((r) => r.step.changes.length), [steps]);
  const most = Math.max(20, ...rows.map((r) => Math.max(r.added, r.removed)));
  const tall = (n: number) => (n ? 3 + Math.sqrt(n / most) * 25 : 0);
  const picked = at === null ? null : rows.find((r) => r.index === at);
  return (
    <section className="w-history" aria-label="History of this draft">
      <div className="w-strip">
        {rows.map((r) => {
          const label = `${WHO[r.step.by]}, ${when(r.step.until ?? r.step.at)}: ${plural(r.added, "word")} added, ${r.removed} removed${r.step.request ? `. “${r.step.request.slice(0, 120)}”` : ""}`;
          return (
            <button key={r.step.id} type="button" className={`w-col is-${r.step.by} ${at === r.index ? "active" : ""}`} aria-label={label} title={label} aria-pressed={at === r.index} onClick={() => onPick(at === r.index ? null : r.index)}>
              <span className="w-up"><i style={{ height: tall(r.added) }} /></span>
              <span className="w-down"><i style={{ height: tall(r.removed) }} /></span>
            </button>
          );
        })}
        {!rows.length && <p className="w-small">Nothing written yet.</p>}
      </div>
      <div className="w-history-foot">
        {picked ? (
          <>
            <p>
              As it was after {WHO[picked.step.by] === "You" ? "your writing" : picked.step.by === "ai" ? "the assistant's changes" : "text was brought in"}, {when(picked.step.until ?? picked.step.at)}: {plural(picked.added, "word")} added, {picked.removed} removed.
              {picked.step.request && <> You asked: “{picked.step.request}”</>}
            </p>
            <button type="button" className="tab-btn active" onClick={() => onPick(null)}>Back to now</button>
            <button type="button" className="tab-btn" onClick={onBack}>Go on from this version</button>
          </>
        ) : (
          <p>Above the line: words added. Below: words removed. Choose a column to see the draft as it was then.</p>
        )}
      </div>
    </section>
  );
};
