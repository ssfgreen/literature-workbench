// A review session: the due prompts one at a time, answered from memory and graded Remembered or
// Forgotten. It works by keyboard alone and by touch alone, and says each result in a status line.
import React, { useEffect, useId, useRef, useState } from "react";
import { MEMORY_SESSION_SIZE, daysBetween, type MemoryGrade } from "@lit-workbench/core/memory";
import { count, dayLabel, nextDue, passageTarget, waitLabel } from "../../utils/memoryText";
import { MEMORY_HOLD_MS, useMemory } from "../../utils/memoryStore";
import type { MemoryPrompt } from "../../utils/memoryTypes";
import { DeleteAsk, Passage, labelOfPrompt, openLabel, openPassage, type Nodes, type OpenPaper } from "./parts";
import { cardKey, gradeCard, standing, startSession, type Session } from "./session";
import "./memory.css";

/** The session left to read a passage again: Back from the paper takes it up where it was. */
let kept: Session | null = null;
export const forgetKeptSession = (): void => {
  kept = null;
};

const isTyping = (t: EventTarget | null): boolean => {
  const el = t as HTMLElement | null;
  return Boolean(el && (["TEXTAREA", "INPUT", "SELECT"].includes(el.tagName) || el.isContentEditable));
};

export const MemoryReview: React.FC<OpenPaper & { nodes: Nodes; onLeave: () => void }> = ({ nodes, onLeave, ...open }) => {
  const memory = useMemory();
  const { prompts, today } = memory;
  const [stored, setSession] = useState<Session | null>(() => (kept?.day === today ? kept : null));
  useEffect(forgetKeptSession, []);
  // The queue is taken once, when the prompts are known.
  const session = stored ?? (memory.ready ? startSession(prompts, today) : null);
  if (!stored && session) setSession(session);

  const [menu, setMenu] = useState(false);
  const [asking, setAsking] = useState(false);
  const uid = useId();
  const showBtn = useRef<HTMLButtonElement>(null);
  const answerBox = useRef<HTMLDivElement>(null);
  const endHead = useRef<HTMLHeadingElement>(null);
  const menuBox = useRef<HTMLDivElement>(null);
  const moreBtn = useRef<HTMLButtonElement>(null);

  const now = session ? standing(session, prompts, today) : null;
  const card = now?.left[0] ?? null;
  const key = session && card ? cardKey(session, card.id) : null;
  const shown = key !== null && session?.shown === key;
  const composing = memory.composer !== null;

  /** The focus goes with the card: to Show answer, then to the answer itself, where Space does nothing. */
  const focusCard = () => (shown ? answerBox.current : (showBtn.current ?? endHead.current))?.focus({ preventScroll: true });
  const wasKey = useRef<string | null>(null);
  useEffect(() => {
    if (!session) return;
    if (wasKey.current !== key) {
      setMenu(false);
      setAsking(false);
    }
    wasKey.current = key;
    focusCard();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, shown, session === null]);
  // Back from the composer: its opener (an item of the closed menu) may be gone.
  useEffect(() => {
    if (!composing && (!document.activeElement || document.activeElement === document.body)) focusCard();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [composing]);

  useEffect(() => {
    if (!menu) return;
    const down = (e: PointerEvent) => {
      if (!menuBox.current?.contains(e.target as Node)) setMenu(false);
    };
    document.addEventListener("pointerdown", down, true);
    return () => document.removeEventListener("pointerdown", down, true);
  }, [menu]);

  // A grade can be taken back for as long as the store holds it.
  const last = session?.last ?? null;
  const [stale, setStale] = useState<typeof last>(null);
  useEffect(() => {
    if (last?.kind !== "grade") return;
    const t = setTimeout(() => setStale(last), MEMORY_HOLD_MS);
    return () => clearTimeout(t);
  }, [last]);
  const canUndo = last !== null && last.kind !== "note" && stale !== last;

  const reveal = () => session && key && setSession({ ...session, shown: key });
  const grade = (given: MemoryGrade) => {
    if (!session || !now || !card || !shown || asking) return;
    const repeat = card.id in session.first;
    const { next, counted } = memory.grade(card.id, given);
    const wait = waitLabel(daysBetween(today, next.due_on));
    const text = !counted && !repeat ? `Too soon to count. Still due ${wait}.` : given === "remembered" ? `Remembered. Next ${wait}.` : `Forgotten. It comes round again in a moment, then ${wait}.`;
    setSession(gradeCard(session, now.left, given, text));
  };
  const undo = () => {
    if (!session || !last || last.kind === "note") return;
    if (last.kind === "pause") {
      memory.update(last.id, { state: "active" });
      setSession({ ...session, last: null });
    } else if (memory.undoGrade()) setSession(last.before);
    else setSession({ ...session, last: { kind: "note", text: "That answer is already saved, so it cannot be undone." } });
  };
  const pause = () => {
    if (!session || !card) return;
    setMenu(false);
    // It stays in the queue and is passed over while paused, so Undo brings it back to its place.
    memory.update(card.id, { state: "paused" });
    setSession({ ...session, last: { kind: "pause", id: card.id, text: "Paused. Resume it from the Memory page." } });
  };
  const edit = () => {
    if (!card) return;
    setMenu(false);
    memory.edit(card.id);
  };
  const remove = () => {
    if (!session || !card) return;
    memory.remove(card.id);
    setAsking(false);
    setSession({ ...session, last: null });
  };
  const goTo = (p: MemoryPrompt) => {
    kept = session;
    openPassage(p, open);
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || composing || isTyping(e.target)) return;
    if (e.key === "Escape") {
      e.preventDefault();
      if (asking) {
        setAsking(false);
        moreBtn.current?.focus();
      } else if (menu) {
        setMenu(false);
        moreBtn.current?.focus();
      } else onLeave();
      return;
    }
    if (e.repeat || asking || menu) return;
    const k = e.key.toLowerCase();
    if (k === "z") return undo();
    if (!card) return;
    if (k === " " || k === "enter") {
      // A focused button or link keeps its own key.
      if ((e.target as Element | null)?.closest?.("button, a, summary")) return;
      e.preventDefault();
      if (!shown) reveal();
    } else if (k === "e") {
      e.preventDefault();
      edit();
    } else if (shown && (k === "1" || k === "f")) grade("forgotten");
    else if (shown && (k === "2" || k === "r")) grade("remembered");
    else if (shown && k === "o") goTo(card);
  };
  const latestKey = useRef(onKey);
  latestKey.current = onKey;
  useEffect(() => {
    const listen = (e: KeyboardEvent) => latestKey.current(e);
    window.addEventListener("keydown", listen);
    return () => window.removeEventListener("keydown", listen);
  }, []);

  if (!session || !now)
    return (
      <p className="mm-line" role="status">
        Loading your prompts...
      </p>
    );

  return (
    <div className={`mm-session ${shown ? "mm-grading" : ""}`}>
      <div className="mm-top">
        <button type="button" className="tab-btn" onClick={onLeave}>
          ← Memory
        </button>
        {card && (
          <>
            <span className="mm-place">
              {now.place} of {now.total}
            </span>
            <div className="mm-bar" role="progressbar" aria-label="Prompts done" aria-valuemin={0} aria-valuemax={now.total} aria-valuenow={now.done}>
              <span style={{ width: `${(100 * now.done) / now.total}%` }} />
            </div>
            <div className="mm-more" ref={menuBox}>
              <button ref={moreBtn} type="button" className="tab-btn" aria-expanded={menu} aria-controls={`${uid}-menu`} onClick={() => setMenu(!menu)}>
                More
              </button>
              {menu && (
                <div className="mm-menu" id={`${uid}-menu`} role="group" aria-label="This prompt">
                  <button type="button" onClick={edit}>
                    Edit
                  </button>
                  <button type="button" onClick={pause}>
                    Pause
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMenu(false);
                      setAsking(true);
                    }}
                  >
                    Delete
                  </button>
                </div>
              )}
            </div>
          </>
        )}
      </div>
      {session.ahead && card && <p className="mm-faint">Reviewing ahead. An answer given much too early is not counted.</p>}
      <div className="mm-last">
        <span role="status">{last?.text}</span>
        {canUndo && (
          <button type="button" className="mm-link" onClick={undo}>
            Undo
          </button>
        )}
      </div>

      {card ? (
        <React.Fragment key={key}>
          <article className="mm-card" aria-label="Prompt">
            <p className="mm-short">{labelOfPrompt(card, nodes)}</p>
            <p className="mm-question" id={`${uid}-q`}>
              {card.question}
            </p>
            {!shown ? (
              <button ref={showBtn} type="button" className="tab-btn active mm-show" aria-describedby={`${uid}-q`} onClick={reveal}>
                Show answer
              </button>
            ) : (
              <div className="mm-answer" ref={answerBox} tabIndex={-1} role="group" aria-label="Answer">
                <p className="mm-answer-text">{card.answer}</p>
                {card.quote && <Passage quote={card.quote} lines={6} card={card.source_kind === "idea_card"} />}
                <div className="mm-acts">
                  {card.page ? <span className="mm-faint">p. {card.page}</span> : null}
                  <button type="button" className="mm-link" onClick={() => goTo(card)}>
                    {openLabel(card)}
                  </button>
                  <ZoteroLink prompt={card} />
                </div>
              </div>
            )}
            {asking && (
              <DeleteAsk
                onDelete={remove}
                onKeep={() => {
                  setAsking(false);
                  moreBtn.current?.focus();
                }}
              />
            )}
          </article>
          {shown && (
            <div className="mm-grades" role="group" aria-label="Did you remember it?">
              <button type="button" className="tab-btn" disabled={asking} onClick={() => grade("forgotten")}>
                Forgotten
              </button>
              <button type="button" className="tab-btn active" disabled={asking} onClick={() => grade("remembered")}>
                Remembered
              </button>
            </div>
          )}
          <p className="mm-keys">
            <kbd>Space</kbd> show answer <kbd>1</kbd> forgotten <kbd>2</kbd> remembered <kbd>Z</kbd> undo <kbd>E</kbd> edit <kbd>O</kbd> open the passage <kbd>Esc</kbd> leave
          </p>
        </React.Fragment>
      ) : (
        <SessionEnd session={session} nodes={nodes} headRef={endHead} onRead={goTo} onLeave={onLeave} onMore={() => setSession(startSession(prompts, today))} />
      )}
    </div>
  );
};

export const ZoteroLink: React.FC<{ prompt: MemoryPrompt }> = ({ prompt }) => {
  const { zotero } = passageTarget(prompt);
  return zotero ? (
    <a className="mm-link" href={zotero}>
      Open in Zotero
    </a>
  ) : null;
};

const SessionEnd: React.FC<{
  session: Session;
  nodes: Nodes;
  headRef: React.RefObject<HTMLHeadingElement>;
  onRead: (p: MemoryPrompt) => void;
  onLeave: () => void;
  onMore: () => void;
}> = ({ session, nodes, headRef, onRead, onLeave, onMore }) => {
  const { prompts, due, today } = useMemory();
  const grades = Object.values(session.first);
  const forgotten = grades.filter((g) => g === "forgotten").length;
  const again = prompts.filter((p) => session.first[p.id] === "forgotten");
  const next = nextDue(prompts, today);
  return (
    <section className="mm-end">
      <h2 ref={headRef} tabIndex={-1}>
        {session.ahead ? "Done." : "Done for today."}
      </h2>
      {grades.length > 0 && (
        <p>
          {grades.length} reviewed: {grades.length - forgotten} remembered, {forgotten} forgotten.
        </p>
      )}
      {again.length > 0 && (
        <>
          <h3>Worth another look:</h3>
          <ul className="mm-list">
            {again.map((p) => (
              <li key={p.id} className="mm-item">
                <p className="mm-short">{labelOfPrompt(p, nodes)}</p>
                <p className="mm-again">{p.question}</p>
                <button type="button" className="mm-link" onClick={() => onRead(p)}>
                  {p.source_kind === "paper" ? "Open the paper" : "Read the passage again"}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {due.length === 0 && next && (
        <p className="mm-muted">
          Next: {next.count} {dayLabel(next.day, today)}.
        </p>
      )}
      <div className="mm-row">
        {due.length > 0 && (
          <button type="button" className="tab-btn active" title={due.length > MEMORY_SESSION_SIZE ? `The next ${count(MEMORY_SESSION_SIZE, "prompt")}` : undefined} onClick={onMore}>
            Go on: {due.length} more due
          </button>
        )}
        <button type="button" className={`tab-btn ${due.length > 0 ? "" : "active"}`} onClick={onLeave}>
          Back to Memory
        </button>
      </div>
    </section>
  );
};
