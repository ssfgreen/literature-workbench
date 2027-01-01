// The composer: a question and an answer in the owner's own words, with the passage they come from in
// view. Both fields open empty and only the owner (or a starter they tap) puts words in them.
import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MEMORY_LIMITS } from "@lit-workbench/core/memory";
import { STARTERS, count, promptHints, statusLabel, type Starter } from "../../utils/memoryText";
import type { Memory, PromptSource } from "../../utils/memoryTypes";
import { PHONE_QUERY } from "../../utils/urlRouter";
import { Passage, SavedWhere } from "./parts";
import "./memory.css";

/** Returns false for a key it leaves to the other listeners. */
type KeyHandler = (e: KeyboardEvent) => void | false;
export type ComposerKeys = React.MutableRefObject<KeyHandler | null>;

/**
 * The keys of an open composer. The listener is put on when the host is mounted, before any view that
 * opens later, and lets nothing through: focus mode, the reader and a session all have keys of their own
 * on the window, and none of them may act on a letter typed here or leave on its Escape.
 */
export function useComposerKeys(): ComposerKeys {
  const handler = useRef<KeyHandler | null>(null);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!handler.current) return;
      if (handler.current(e) !== false) e.stopImmediatePropagation();
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, []);
  return handler;
}

/** A field that grows with its words up to the most lines its CSS allows. */
const Field: React.FC<{
  label: string;
  value: string;
  onChange: (v: string) => void;
  max: number;
  lines: number;
  placeholder: string;
  area: React.RefObject<HTMLTextAreaElement>;
  children?: React.ReactNode;
}> = ({ label, value, onChange, max, lines, placeholder, area, children }) => {
  const id = useId();
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + 2}px`;
  }, [value, area]);
  return (
    <div className="mm-field">
      <label htmlFor={id}>{label}</label>
      <textarea id={id} ref={area} rows={2} maxLength={max} value={value} placeholder={placeholder} style={{ "--mm-lines": lines } as React.CSSProperties} onChange={(e) => onChange(e.target.value)} />
      {children}
    </div>
  );
};

/** On a phone: how far the keyboard covers the page, and how much of the page is left to see. */
export function useKeyboardRoom(): { bottom: number; maxHeight: number } | undefined {
  const [room, setRoom] = useState<{ bottom: number; maxHeight: number }>();
  useLayoutEffect(() => {
    const vv = window.visualViewport;
    const phone = window.matchMedia(PHONE_QUERY);
    if (!vv) return;
    const fit = () => {
      const covered = Math.max(0, Math.round(window.innerHeight - vv.offsetTop - vv.height));
      setRoom(phone.matches && covered > 0 ? { bottom: covered, maxHeight: Math.round(vv.height - 8) } : undefined);
    };
    fit();
    vv.addEventListener("resize", fit);
    vv.addEventListener("scroll", fit);
    return () => {
      vv.removeEventListener("resize", fit);
      vv.removeEventListener("scroll", fit);
    };
  }, []);
  return room;
}

const FOCUSABLE = "button:not(:disabled), textarea, input, a[href]";

export const PromptComposer: React.FC<{ source: PromptSource; editId: string | null; memory: Memory; keys: ComposerKeys }> = ({ source, editId, memory, keys }) => {
  // What an edit starts from: later changes from another device do not overwrite what is being typed.
  const [start] = useState(() => {
    const p = editId ? memory.prompts.find((x) => x.id === editId) : undefined;
    return { question: p?.question ?? "", answer: p?.answer ?? "" };
  });
  const [question, setQuestion] = useState(start.question);
  const [answer, setAnswer] = useState(start.answer);
  const [discarding, setDiscarding] = useState(false);
  const editing = editId ? memory.prompts.find((p) => p.id === editId) : undefined;
  const gone = Boolean(editId) && !editing;
  const uid = useId();
  const panel = useRef<HTMLDivElement>(null);
  const questionBox = useRef<HTMLTextAreaElement>(null);
  const answerBox = useRef<HTMLTextAreaElement>(null);
  const keepBtn = useRef<HTMLButtonElement>(null);
  const caret = useRef<number | null>(null);
  const room = useKeyboardRoom();

  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  useEffect(() => {
    const box = questionBox.current;
    box?.focus({ preventScroll: true });
    box?.setSelectionRange(box.value.length, box.value.length);
    return () => {
      if (opener && opener !== document.body && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, [opener]);

  // A starter's stem is in the field only after the render: the cursor goes to its place then.
  useLayoutEffect(() => {
    if (caret.current === null) return;
    questionBox.current?.focus();
    questionBox.current?.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  }, [question]);

  const label = source.paper_label || source.paper_title || source.paper_id;
  const quote = source.quote ?? "";
  const ready = question.trim() !== "" && answer.trim() !== "";
  const dirty = question.trim() !== start.question.trim() || answer.trim() !== start.answer.trim();

  const insertStarter = (s: Starter) => {
    const stem = s.stem(source.paper_label || "this paper");
    const box = questionBox.current;
    const from = box?.selectionStart ?? question.length;
    const to = box?.selectionEnd ?? from;
    const next = question.slice(0, from) + stem + question.slice(to);
    if (next.length > MEMORY_LIMITS.question) return box?.focus();
    caret.current = from + (s.caret ?? stem.length);
    setQuestion(next);
  };

  const store = () => {
    const [q, a] = [question.trim(), answer.trim()];
    if (editId && !gone) {
      if (dirty) memory.update(editId, { question: q, answer: a });
    } else memory.add(source, q, a);
  };
  const save = () => {
    if (!ready) return;
    store();
    memory.closeComposer();
  };
  const saveAndNext = () => {
    if (!ready) return;
    store();
    setQuestion("");
    setAnswer("");
    setDiscarding(false);
    questionBox.current?.focus();
  };
  const cancel = () => {
    if (dirty) setDiscarding(true);
    else memory.closeComposer();
  };
  const keepWriting = useCallback(() => {
    setDiscarding(false);
    questionBox.current?.focus();
  }, []);
  useEffect(() => {
    if (discarding) keepBtn.current?.focus();
  }, [discarding]);

  const onKey: KeyHandler = (e) => {
    // Escape and Enter that belong to an input method are not for the dialog.
    if (e.isComposing) return;
    if (e.key === "Escape") {
      e.preventDefault();
      if (discarding) keepWriting();
      else cancel();
    } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      if (!e.repeat && !discarding) save();
    } else if (e.key === "Tab") {
      const all = [...(panel.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
      if (all.length === 0) return;
      const at = all.indexOf(document.activeElement as HTMLElement);
      const edge = e.shiftKey ? 0 : all.length - 1;
      if (at === -1 || at === edge) {
        e.preventDefault();
        all[e.shiftKey ? all.length - 1 : 0].focus();
      }
    }
  };
  useLayoutEffect(() => {
    keys.current = onKey;
  });
  useLayoutEffect(
    () => () => {
      keys.current = null;
    },
    [keys]
  );

  const n = memory.byPaper(source.paper_id).length;
  return createPortal(
    <div
      className="mm-back"
      onPointerDown={(e) => {
        if (e.target !== e.currentTarget) return;
        e.preventDefault();
        cancel();
      }}
    >
      <div ref={panel} className="mm-composer" role="dialog" aria-modal="true" aria-labelledby={`${uid}-h`} style={room}>
        <div className="mm-composer-body">
          <header className="mm-composer-head">
            <h2 id={`${uid}-h`}>{editId ? "Edit prompt" : "New prompt"}</h2>
            <span className="mm-short">{label}</span>
          </header>
          {quote ? (
            <div className="mm-source">
              <Passage quote={quote} lines={4} card={source.kind === "idea_card"} />
              {source.kind === "idea_card" && <p className="mm-faint">From an idea card, an agent's pick of the authors' words</p>}
              {source.page ? <p className="mm-faint">p. {source.page}</p> : null}
              {source.note && <p className="mm-comment">Your comment: {source.note}</p>}
            </div>
          ) : (
            source.paper_title && source.paper_title !== label && <p className="mm-title">{source.paper_title}</p>
          )}
          <Field label="Question" value={question} onChange={setQuestion} max={MEMORY_LIMITS.question} lines={6} placeholder="Ask what you want to be able to say from memory" area={questionBox}>
            <div className="mm-starters" role="group" aria-labelledby={`${uid}-s`}>
              <span id={`${uid}-s`}>Start with:</span>
              {STARTERS.map((s) => (
                // The press must not take the cursor out of the question: the stem goes in where it stands.
                <button key={s.id} type="button" className="mm-starter" onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} onClick={() => insertStarter(s)}>
                  {s.label}
                </button>
              ))}
            </div>
          </Field>
          <Field label="Answer" value={answer} onChange={setAnswer} max={MEMORY_LIMITS.answer} lines={8} placeholder="In your own words, as short as it can be" area={answerBox} />
          <p className="mm-hint" role="status">
            {promptHints(question, answer, quote)}
          </p>
          {!editId && n >= 1 && n <= 4 && <p className="mm-faint">{count(n, "prompt")} from this paper. A paper worth remembering usually gives five or more.</p>}
        </div>
        <footer className="mm-composer-foot">
          {discarding ? (
            <div className="mm-composer-acts" role="group" aria-label="Discard this prompt?">
              <span className="mm-grow">{editId ? "Discard your changes?" : "Discard this prompt?"}</span>
              <button type="button" className="tab-btn mm-danger" onClick={memory.closeComposer}>
                Discard
              </button>
              <button ref={keepBtn} type="button" className="tab-btn" onClick={keepWriting}>
                Keep writing
              </button>
            </div>
          ) : (
            <div className="mm-composer-acts">
              <button type="button" className="tab-btn" onClick={cancel}>
                Cancel
              </button>
              <span className="mm-grow" />
              {!editId && (
                <button type="button" className="tab-btn" disabled={!ready} onClick={saveAndNext}>
                  Save and write another
                </button>
              )}
              <button type="button" className="tab-btn active" disabled={!ready} title="Save (Ctrl or Cmd with Enter)" onClick={save}>
                Save
              </button>
            </div>
          )}
          <p className="mm-faint">
            {gone ? "This prompt was deleted elsewhere. Save keeps it as a new one." : !editing ? "First review tomorrow." : editing.state === "paused" ? "Paused." : `Next review ${statusLabel(editing, memory.today).replace(/^due /, "")}.`}
          </p>
          <SavedWhere memory={memory} />
        </footer>
      </div>
    </div>,
    document.body
  );
};
