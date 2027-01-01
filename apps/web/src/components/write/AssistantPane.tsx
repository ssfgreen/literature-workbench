// The conversation beside the draft. Each answer shows what the assistant did, and below it what the
// second reader thinks is worth a look. The cards say what happened, never that it was wrong.
import React, { useEffect, useRef, useState } from "react";
import { stepSize, type WriteFlag, type WriteStep } from "@lit-workbench/core/write";
import { plural, when } from "./parts";
import type { Picked } from "./WriteEditor";

export interface Running {
  request: string;
  log: string[];
}
interface Props {
  steps: WriteStep[];
  running: Running | null;
  checking: string | null;
  error: string;
  configured: boolean | null;
  picked: Picked | null;
  empty: boolean;
  draftId: string;
  canDelete: boolean;
  onCanDelete: (v: boolean) => void;
  onAsk: (request: string, about: Picked | null) => void;
  onStop: () => void;
  onUnpick: () => void;
  onCheck: (step: WriteStep) => void;
  onView: (step: WriteStep, flag: WriteFlag) => void;
  onRestore: (step: WriteStep, flag: WriteFlag) => void;
  onResolve: (step: WriteStep, flag: WriteFlag) => void;
}

const QUICK: [string, string][] = [
  ["Fix spelling", "Fix spelling, grammar and punctuation. Change nothing else."],
  ["Tighten", "Make this tighter without losing any claim, example or citation."],
  ["What is unclear?", "Do not edit. Which passages would a careful reader find unclear or unsupported, and why?"],
  ["Find sources", "Do not edit. Which claims here need a source, and which works in my library could support or challenge them?"],
];

export const AssistantPane: React.FC<Props> = (p) => {
  const [text, setText] = useState("");
  const end = useRef<HTMLDivElement>(null);
  const turns = p.steps.filter((s) => s.by === "ai");
  // Braces: scrollIntoView answers with a promise in newer browsers, which React would take for a clean-up.
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [turns.length, p.running, p.checking, p.error]);
  const send = (request: string) => {
    if (!request.trim() || p.running) return;
    p.onAsk(request.trim(), p.picked);
    setText("");
  };
  return (
    <aside className="w-chat" aria-label="Assistant">
      <div className="w-turns">
        {!turns.length && !p.running && (
          <div className="w-hello">
            <p>Write on your own for as long as you like. When you want help, say what you want changed, or ask a question.</p>
            <p>Everything the assistant adds or removes is marked beside the text, and you can put any of it back.</p>
          </div>
        )}
        {turns.map((s) => (
          <Turn key={s.id} {...p} step={s} beingChecked={p.checking === s.id} canCheck={p.configured === true && !p.running} />
        ))}
        {p.running && (
          <article className="w-turn">
            <p className="w-ask">{p.running.request}</p>
            <p className="w-busy" role="status">
              <span className="topbar-status-spinner" aria-hidden="true" /> {p.running.log.at(-1) ?? "Reading"}…
            </p>
          </article>
        )}
        {p.error && <p className="w-error" role="alert">{p.error}</p>}
        <div ref={end} />
      </div>
      {p.configured === false ? (
        <div className="w-nokey">
          <p>The assistant on this page needs an Anthropic API key: add <code>ANTHROPIC_API_KEY</code> to the site's environment variables and redeploy.</p>
          <p>Until then, ask Claude in your project to work on draft <code>{p.draftId}</code>. Its changes show here in the same way.</p>
        </div>
      ) : (
        <form
          className="w-composer"
          onSubmit={(e) => {
            e.preventDefault();
            send(text);
          }}
        >
          {p.picked && (
            <p className="w-picked">
              <span>About “{p.picked.text.length > 70 ? `${p.picked.text.slice(0, 70)}…` : p.picked.text}”</span>
              <button type="button" aria-label="Ask about the whole draft instead" onClick={p.onUnpick}>×</button>
            </p>
          )}
          {!p.empty && (
            <div className="w-quick">
              {QUICK.map(([label, request]) => (
                <button key={label} type="button" title={request} disabled={!!p.running || !p.configured} onClick={() => send(request)}>{label}</button>
              ))}
            </div>
          )}
          <textarea
            value={text}
            rows={3}
            maxLength={8000}
            aria-label="Ask the assistant"
            placeholder="Ask for a change, or a question"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                send(text);
              }
            }}
          />
          <div className="w-send">
            <label title="Off: the assistant can change and add text, but not remove a whole paragraph, heading or list item">
              <input type="checkbox" checked={p.canDelete} onChange={(e) => p.onCanDelete(e.target.checked)} /> May remove passages
            </label>
            {p.running ? (
              <button type="button" className="tab-btn" onClick={p.onStop}>Stop</button>
            ) : (
              <button type="submit" className="tab-btn active" disabled={!text.trim() || !p.configured}>Ask</button>
            )}
          </div>
        </form>
      )}
    </aside>
  );
};

const Turn: React.FC<Props & { step: WriteStep; beingChecked: boolean; canCheck: boolean }> = ({ step, beingChecked, canCheck, onCheck, onView, onRestore, onResolve }) => {
  const size = stepSize(step);
  const not = step.changes.filter((c) => c.asked === false).length;
  return (
    <article className="w-turn">
      {step.request && <p className="w-ask">{step.request}</p>}
      {step.about && <p className="w-small">About “{step.about.length > 90 ? `${step.about.slice(0, 90)}…` : step.about}”</p>}
      {step.log && step.log.length > 0 && (
        <details className="w-log">
          <summary>{step.seconds ? `Worked for ${plural(Math.max(1, step.seconds), "second")}, ` : ""}{plural(step.log.length, "step")}</summary>
          <ol>{step.log.map((l, i) => <li key={i}>{l}</li>)}</ol>
        </details>
      )}
      {step.reply && <p className="w-reply">{step.reply}</p>}
      <p className="w-small">
        {step.changes.length
          ? `${plural(step.changes.length, "passage")} changed, ${plural(size.added, "word")} added, ${size.removed.toLocaleString("en-GB")} removed${step.checked ? (not ? `. ${not} of them not asked for` : ". All asked for") : ""}`
          : "Nothing changed"}
        {` · ${step.via === "cli" ? "Claude, from your project" : "Assistant"} · ${when(step.at)}`}
      </p>
      {beingChecked ? (
        <p className="w-busy" role="status"><span className="topbar-status-spinner" aria-hidden="true" /> A second reader is checking the changes against your request…</p>
      ) : (
        !step.checked && step.changes.length > 0 && step.request && canCheck && (
          <button type="button" className="w-link" onClick={() => onCheck(step)}>Check these changes against the request</button>
        )
      )}
      {step.flags && step.flags.length > 0 && (
        <div className="w-flags">
          {step.flags.some((f) => !f.done) && <p className="w-small">{step.flags.length === 1 ? "One thing" : `${step.flags.length} things`} worth checking before you use this:</p>}
          {step.flags.map((f, i) =>
            f.done ? (
              <p key={i} className="w-flag-done">✓ {f.title}: {f.done === "restored" ? "put back" : "you let it stand"}</p>
            ) : (
              <section key={i} className="w-flag" aria-label={f.title}>
                <h3>
                  <svg width="13" height="13" viewBox="0 0 14 14" aria-hidden="true"><path d="M7 1.5 13 12.5H1Z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" /><path d="M7 5.5v3.2M7 10.3v.6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
                  {f.title}
                </h3>
                <p>{f.detail} {f.why}</p>
                <div className="w-acts">
                  <button type="button" className="tab-btn active" onClick={() => onView(step, f)}>View</button>
                  <button type="button" className="tab-btn" onClick={() => onRestore(step, f)}>Put it back</button>
                  <button type="button" className="tab-btn" onClick={() => onResolve(step, f)}>Let it stand</button>
                </div>
              </section>
            )
          )}
        </div>
      )}
    </article>
  );
};
