// An opened marker: what was there, what is there now, who did it, and whether it was asked for. The
// writer puts it back, or lets it stand.
import React from "react";
import type { ChangedMark, ChangeRef, RemovedMark } from "@lit-workbench/core/write";
import { DiffSide } from "./parts";

interface Acts {
  onUndo: () => void;
  onKeep: () => void;
  onClose: () => void;
}

const asked = (refs: readonly ChangeRef[]): string => {
  const known = refs.map((r) => r.change.asked).filter((a) => a !== undefined);
  return !known.length ? "" : known.every(Boolean) ? "asked for" : "not asked for";
};

const Reasons: React.FC<{ refs: readonly ChangeRef[] }> = ({ refs }) => {
  const steps = [...new Map(refs.map((r) => [r.step.id, r.step])).values()];
  const notes = [...new Set(refs.map((r) => r.change.note).filter(Boolean))];
  const why = [...new Set(refs.map((r) => r.change.why).filter(Boolean))];
  return (
    <dl className="w-why">
      {steps.map((s) => s.request && (
        <div key={s.id}>
          <dt>You asked</dt>
          <dd>“{s.request}”</dd>
        </div>
      ))}
      {why.length > 0 && (
        <div>
          <dt>Its reason</dt>
          <dd>{why.join(" ")}</dd>
        </div>
      )}
      {notes.length > 0 && (
        <div>
          <dt>Second reader</dt>
          <dd>{notes.join(" ")}</dd>
        </div>
      )}
    </dl>
  );
};

const Head: React.FC<Acts & { kind: string; label: string; undo: string; keep: string; kept?: boolean }> = ({ kind, label, undo, keep, kept, onUndo, onKeep, onClose }) => (
  <div className="w-panel-head">
    <span className={`w-sign is-${kind}`} aria-hidden="true" />
    <span className="w-panel-label">{label}</span>
    <button type="button" onClick={onUndo}>{undo}</button>
    {!kept && <button type="button" onClick={onKeep}>{keep}</button>}
    <button type="button" className="w-x" aria-label="Close" onClick={onClose}>×</button>
  </div>
);

export const ChangedPanel: React.FC<Acts & { mark: ChangedMark; now: ChangedMark["before"] }> = ({ mark, now, ...acts }) => {
  const label = [`${mark.before ? "Changed" : "Added"} by AI`, asked(mark.refs)].filter(Boolean).join(", ") + (mark.thenYou ? ", then changed by you" : "");
  return (
    <section className="w-panel" aria-label={label}>
      <Head kind={mark.who} label={label} undo={mark.before ? "Put the old text back" : "Take it out"} keep="Keep" kept={mark.kept} {...acts} />
      {mark.before && (
        <p className="w-before">
          <DiffSide before={mark.before} after={now} side="before" />
        </p>
      )}
      {mark.before && (
        <p className="w-after">
          <DiffSide before={mark.before} after={now} side="after" />
        </p>
      )}
      <Reasons refs={mark.refs} />
      {mark.thenYou && mark.before && <p className="w-small">Putting the old text back also takes out your later edits to this passage. Ctrl+Z brings them back.</p>}
    </section>
  );
};

export const RemovedPanel: React.FC<Acts & { mark: RemovedMark }> = ({ mark, ...acts }) => {
  const refs = mark.step.changes.filter((c) => mark.blocks.some((b) => b.id === c.id)).map((change) => ({ step: mark.step, change }));
  const label = ["Removed by AI", asked(refs)].filter(Boolean).join(", ");
  return (
    <section className="w-panel" aria-label={label}>
      <Head kind="removed" label={label} undo="Put it back" keep="Leave it out" {...acts} />
      {mark.blocks.map((b) => (
        <p key={b.id} className={`w-before ${b.k[0] === "h" ? "is-heading" : ""}`}>
          {b.runs.map((r) => r.t).join("")}
        </p>
      ))}
      <Reasons refs={refs} />
    </section>
  );
};
