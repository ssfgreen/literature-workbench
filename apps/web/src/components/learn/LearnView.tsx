import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PALETTE, ZOTERO_HEX } from "@lit-workbench/core/highlights";
import {
  MAX_LEARN_NOTE,
  findLessonPdf,
  forgetLessonPdf,
  loadCourse,
  loadLessonProgress,
  localWrittenCount,
  requestReview,
  reviewConfigured,
  useLessonNotes,
  type Course,
  type Lesson,
  type LessonStep,
  type Move,
  type PdfSource,
  type ReviewStepInput,
  type StepFeedback,
  type Verdict,
} from "../../utils/learnStore";
import { RichNotes } from "../projects/RichNotes";
import PaperReader, { type ReaderPaper } from "./PaperReader";
import { PdfPane, type PdfHighlight, type PdfMarking, type PdfPaneHandle } from "./PdfPane";
import "../projects/projects.css";
import "./learn.css";

interface Props {
  /** The open lesson (from the URL), or null for the course page. */
  lessonId: string | null;
  onOpenLesson: (id: string | null) => void;
  /** A catalogue or screening work by id, for reading a paper that is not one of the lessons. */
  findPaper?: (id: string) => (ReaderPaper & { authors?: string[]; year?: number | null }) | undefined;
}

/**
 * Learn: practise reading a paper critically. A course page lists the lessons; a lesson shows the
 * paper's own PDF beside one reading step at a time, with the passages to read marked, a note to
 * write, and a model's review of that note.
 */
const LearnView: React.FC<Props> = ({ lessonId, onOpenLesson, findPaper }) => {
  const [course, setCourse] = useState<Course | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    loadCourse().then(
      (c) => live && setCourse(c),
      (e) => live && setError(e instanceof Error ? e.message : String(e))
    );
    return () => {
      live = false;
    };
  }, []);

  // "paper:<id>" in place of a lesson: that paper on its own, opened from the Reading list's focus mode.
  if (lessonId?.startsWith(READER_PREFIX)) {
    const paper = findPaper?.(lessonId.slice(READER_PREFIX.length));
    return (
      <div className="learn-lesson learn-reader">
        <header className="learn-bar">
          <button type="button" className="learn-back" onClick={() => (window.history.length > 1 ? window.history.back() : onOpenLesson(null))} title="Back to where you were">
            ← Back
          </button>
          <span className="learn-bar-paper">
            <span className="learn-bar-title">{paper ? `${paper.authors?.[0] ? `${paper.authors[0].split(",")[0]}${paper.authors.length > 1 ? " et al." : ""}${paper.year ? `, ${paper.year}` : ""}: ` : ""}${paper.title}` : "Paper"}</span>
          </span>
        </header>
        <div className="learn-reader-body">{paper ? <PaperReader paper={paper} workId={lessonId.slice(READER_PREFIX.length)} /> : <div className="learn-pdf-missing">This work is not in the catalogue (or it is still loading).</div>}</div>
      </div>
    );
  }

  if (error) return <div className="learn-loading">{error}</div>;
  if (!course) return <div className="learn-loading">Loading the lessons...</div>;
  const lesson = lessonId ? course.lessons.find((l) => l.id === lessonId) : undefined;
  if (lesson) {
    const next = course.lessons[course.lessons.indexOf(lesson) + 1];
    return <LessonPlayer key={lesson.id} course={course} lesson={lesson} next={next} onOpenLesson={onOpenLesson} />;
  }
  return <CourseHome course={course} onOpenLesson={onOpenLesson} unknown={lessonId} />;
};
export default LearnView;

/** A lesson id of this form opens a paper on its own (see readerLessonId in learnStore.ts). */
const READER_PREFIX = "paper:";
const MARKING_KEY = "lit_learn_marking_v1";
const ALL_MOVES_KEY = "lit_learn_all_moves_v1";
function readPref(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writePref(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Private browsing: the choice lasts for this visit only.
  }
}

const lensColour = (move: Move | undefined): string => (move ? ZOTERO_HEX[move.lens] : "#aaaaaa");
const TAG_NAME = new Map(PALETTE.map((p) => [p.cls as string, p.label]));
/** The tags a move reads, by name: the same names as on an abstract and in a full text. */
const tagNames = (move: Move): string => [move.lens, ...(move.also ?? [])].map((c) => TAG_NAME.get(c)).join(" and ");

// ---------------------------------------------------------------------------------------------
// The course page
// ---------------------------------------------------------------------------------------------

const CourseHome: React.FC<{ course: Course; onOpenLesson: (id: string) => void; unknown: string | null }> = ({ course, onOpenLesson, unknown }) => {
  const [written, setWritten] = useState<Map<string, number>>(() => new Map(course.lessons.map((l) => [l.id, localWrittenCount(l.id)])));
  useEffect(() => {
    let live = true;
    loadLessonProgress().then((remote) => {
      if (!live || !remote) return;
      setWritten((cur) => new Map(course.lessons.map((l) => [l.id, Math.max(cur.get(l.id) ?? 0, remote.get(l.id) ?? 0)])));
    });
    return () => {
      live = false;
    };
  }, [course]);

  return (
    <div className="learn-home">
      <header className="learn-home-head">
        <h1>{course.title}</h1>
        <p>{course.summary}</p>
        {unknown && <p className="learn-warn">There is no lesson called “{unknown}”.</p>}
      </header>

      <section aria-labelledby="learn-moves">
        <h2 id="learn-moves">The seven moves</h2>
        <ol className="learn-moves">
          {course.method.map((m, i) => (
            <li key={m.id}>
              <span className="learn-dot" style={{ background: lensColour(m) }} aria-hidden="true" />
              <div>
                <strong>
                  {i + 1}. {m.title}
                </strong>
                <span className="learn-move-q">{m.question}</span>
                <span className="learn-move-tag">Tag: {tagNames(m)}</span>
              </div>
            </li>
          ))}
        </ol>
      </section>

      <section aria-labelledby="learn-lessons">
        <h2 id="learn-lessons">Three papers</h2>
        <div className="learn-cards">
          {course.lessons.map((l) => {
            const done = written.get(l.id) ?? 0;
            return (
              <article key={l.id} className="learn-card">
                <div className="learn-card-top">
                  <span className={`learn-badge ${l.mode}`}>{l.label}</span>
                  <span className="learn-card-kind">{l.kind}</span>
                </div>
                <h3>{l.title}</h3>
                <p className="learn-card-meta">
                  {l.authors} · {l.venue} · {l.year}
                </p>
                <p className="learn-card-intro">{l.intro}</p>
                <div className="learn-card-foot">
                  <span className="learn-progress" title={`${done} of ${l.steps.length} notes written`}>
                    {l.steps.map((s, i) => (
                      <i key={s.id} className={i < done ? "on" : ""} />
                    ))}
                    <em>
                      {done} of {l.steps.length} notes
                    </em>
                  </span>
                  <button type="button" className="learn-primary" onClick={() => onOpenLesson(l.id)}>
                    {done === 0 ? "Start" : done >= l.steps.length ? "Review" : "Continue"}
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      </section>

      <section aria-labelledby="learn-notes-guide" className="learn-guide">
        <h2 id="learn-notes-guide">Notes you can write from</h2>
        <ul>
          {course.note_guide.map((g) => (
            <li key={g}>{g}</li>
          ))}
        </ul>
      </section>
    </div>
  );
};

// ---------------------------------------------------------------------------------------------
// A lesson
// ---------------------------------------------------------------------------------------------

const POSITION_KEY = "lit_learn_position_v1";
function readPosition(lessonId: string, max: number): number {
  try {
    const v = JSON.parse(localStorage.getItem(POSITION_KEY) || "{}")?.[lessonId];
    return Number.isInteger(v) ? Math.min(max, Math.max(0, v)) : 0;
  } catch {
    return 0;
  }
}
function writePosition(lessonId: string, index: number): void {
  try {
    const all = JSON.parse(localStorage.getItem(POSITION_KEY) || "{}") ?? {};
    localStorage.setItem(POSITION_KEY, JSON.stringify({ ...all, [lessonId]: index }));
  } catch {
    // Not remembered, that is all.
  }
}

type ReviewState = { busy: boolean; error?: string; unconfigured?: boolean; needPasscode?: boolean };

const LessonPlayer: React.FC<{ course: Course; lesson: Lesson; next?: Lesson; onOpenLesson: (id: string | null) => void }> = ({ course, lesson, next, onOpenLesson }) => {
  const moves = useMemo(() => new Map(course.method.map((m) => [m.id, m])), [course]);
  const headings = useMemo(() => Object.fromEntries(lesson.steps.map((s) => [s.id, moves.get(s.id)?.title ?? s.id])), [lesson, moves]);
  const solo = lesson.mode === "solo";
  // One past the last step is the summary page.
  const last = lesson.steps.length;
  const [index, setIndexRaw] = useState(() => readPosition(lesson.id, last));
  const [pane, setPane] = useState<"paper" | "notes">("notes");
  const [pdf, setPdf] = useState<PdfSource>({ state: "loading" });
  const [hints, setHints] = useState<Set<string>>(new Set());
  const [review, setReview] = useState<ReviewState>({ busy: false });
  const [hasReviewer, setHasReviewer] = useState<boolean | null>(null);
  const pdfRef = useRef<PdfPaneHandle>(null);
  const relooked = useRef(false);

  useEffect(() => {
    let live = true;
    findLessonPdf(lesson).then((p) => live && setPdf(p));
    reviewConfigured().then((c) => live && setHasReviewer(c));
    return () => {
      live = false;
    };
  }, [lesson]);

  const zoteroItemKey = pdf.state === "loading" ? null : pdf.zoteroItemKey;
  const notes = useLessonNotes(lesson, headings, zoteroItemKey);
  const flushRef = useRef(notes.flush);
  flushRef.current = notes.flush;
  useEffect(() => () => flushRef.current(), []);

  const setIndex = (i: number) => {
    notes.flush();
    const clamped = Math.min(last, Math.max(0, i));
    setIndexRaw(clamped);
    writePosition(lesson.id, clamped);
    setReview({ busy: false });
  };

  const step: LessonStep | undefined = lesson.steps[index];
  const move = step ? moves.get(step.id) : undefined;
  const showPassages = !!step && (!solo || hints.has(step.id));
  const [marking, setMarkingRaw] = useState<PdfMarking>(() => (readPref(MARKING_KEY) === "highlight" ? "highlight" : "focus"));
  const [allMoves, setAllMovesRaw] = useState(() => readPref(ALL_MOVES_KEY) === "1");
  const setMarking = (m: PdfMarking) => (setMarkingRaw(m), writePref(MARKING_KEY, m));
  const setAllMoves = (on: boolean) => (setAllMovesRaw(on), writePref(ALL_MOVES_KEY, on ? "1" : "0"));
  // Solo practice shows a move's passages only once they were asked for, all at once included.
  const revealed = useMemo(() => lesson.steps.filter((s) => !solo || hints.has(s.id)), [lesson, solo, hints]);
  const highlights: PdfHighlight[] = useMemo(() => {
    const of = (s: LessonStep): PdfHighlight[] => s.passages.map((p, i) => ({ ...p, id: `${s.id}-${i}`, colour: lensColour(moves.get(s.id)) }));
    if (allMoves) {
      // The current step's passages first, so that the view opens on them.
      const rest = revealed.filter((s) => s.id !== step?.id);
      return [...(step && showPassages ? of(step) : []), ...rest.flatMap(of)];
    }
    return step && showPassages ? of(step) : [];
  }, [step, showPassages, allMoves, revealed, moves]);

  const reviewInput = useCallback(
    async (s: LessonStep): Promise<ReviewStepInput> => {
      const m = moves.get(s.id);
      return {
        id: s.id,
        title: m?.title ?? s.id,
        question: m?.question ?? "",
        prompt: s.write,
        note: notes.steps[s.id]?.note ?? "",
        key_points: s.key_points,
        passages: (await pdfRef.current?.passageTexts(s.passages)) ?? [],
      };
    },
    [moves, notes.steps]
  );

  const runReview = async (which: "step" | "lesson", passcode?: string) => {
    if (review.busy) return;
    notes.flush();
    setReview({ busy: true });
    const targets = which === "step" && step ? [step] : lesson.steps;
    const inputs = await Promise.all(targets.map(reviewInput));
    const result = await requestReview(which, lesson, inputs, passcode);
    if (result.kind === "ok") {
      const noteOf = new Map(inputs.map((i) => [i.id, i.note]));
      notes.setFeedback(result.steps.map((f) => ({ ...f, overall: result.overall, on_note: noteOf.get(f.step_id) ?? "" })));
      setReview({ busy: false });
    } else if (result.kind === "passcode") setReview({ busy: false, needPasscode: true });
    else if (result.kind === "unconfigured") setReview({ busy: false, unconfigured: true });
    else setReview({ busy: false, error: result.error });
  };

  const written = lesson.steps.filter((s) => notes.steps[s.id]?.note.trim()).length;
  const saveLine =
    notes.mode === "loading"
      ? "Loading your notes..."
      : notes.mode === "browser"
        ? "Kept in this browser only"
        : notes.error || notes.needPasscode
          ? "Not saved"
          : notes.saving || notes.unsaved
            ? "Saving..."
            : "Saved";

  return (
    <div className={`learn-lesson show-${pane}`}>
      <header className="learn-bar">
        <button type="button" className="learn-back" onClick={() => onOpenLesson(null)} title="Back to the three papers">
          ← Lessons
        </button>
        <div className="learn-bar-title">
          <span className={`learn-badge ${lesson.mode}`}>{lesson.label}</span>
          <span className="learn-bar-paper" title={lesson.title}>
            {lesson.citation}: {lesson.title}
          </span>
        </div>
        <nav className="learn-steps" aria-label="Steps">
          {lesson.steps.map((s, i) => {
            const m = moves.get(s.id);
            const has = !!notes.steps[s.id]?.note.trim();
            return (
              <button
                key={s.id}
                type="button"
                className={`learn-step-dot ${i === index ? "current" : ""} ${has ? "written" : ""}`}
                style={{ ["--dot" as string]: lensColour(m) }}
                onClick={() => setIndex(i)}
                aria-current={i === index ? "step" : undefined}
                title={`${i + 1}. ${m?.title ?? s.id}${has ? " (note written)" : ""}`}
              >
                <span>{i + 1}</span>
                <em>{m?.title ?? s.id}</em>
              </button>
            );
          })}
          <button type="button" className={`learn-step-dot summary ${index === last ? "current" : ""}`} onClick={() => setIndex(last)} title="Your notes and feedback, together">
            <span>✓</span>
            <em>Summary</em>
          </button>
        </nav>
        <div className="learn-pane-switch view-toggle" role="group" aria-label="Show">
          <button type="button" className={pane === "notes" ? "active" : ""} aria-pressed={pane === "notes"} onClick={() => setPane("notes")}>
            Step
          </button>
          <button type="button" className={pane === "paper" ? "active" : ""} aria-pressed={pane === "paper"} onClick={() => setPane("paper")}>
            Paper
          </button>
        </div>
      </header>

      <div className="learn-split">
        <div className="learn-paper">
          {pdf.state === "ready" ? (
            <PdfPane
              ref={pdfRef}
              url={pdf.url}
              highlights={highlights}
              marking={marking}
              focusKey={`${step?.id ?? "summary"}:${showPassages}`}
              title={lesson.title}
              onError={() => {
                // The remembered attachment may have been replaced in Zotero: look it up afresh, once.
                if (relooked.current) return;
                relooked.current = true;
                forgetLessonPdf(lesson.doi);
                void findLessonPdf(lesson).then(setPdf);
              }}
              controls={
                <>
                  <span className="view-toggle" role="group" aria-label="How passages are marked">
                    <button type="button" className={marking === "focus" ? "active" : ""} aria-pressed={marking === "focus"} title="Key passages as plain text with a dot in the margin, the rest faded" onClick={() => setMarking("focus")}>
                      Focus
                    </button>
                    <button type="button" className={marking === "highlight" ? "active" : ""} aria-pressed={marking === "highlight"} title="Key passages highlighted in their move's colour" onClick={() => setMarking("highlight")}>
                      Highlight
                    </button>
                  </span>
                  <label className="learn-pdf-all" title={solo ? "Every move whose passages you have asked to see" : "The passages of all seven moves at once"}>
                    <input type="checkbox" checked={allMoves} disabled={solo && revealed.length === 0} onChange={(e) => setAllMoves(e.target.checked)} />
                    All moves
                  </label>
                </>
              }
            />
          ) : (
            <div className="learn-pdf-missing">
              {pdf.state === "loading" ? (
                <p>Looking for the PDF in your Zotero library...</p>
              ) : (
                <>
                  <p role="alert">{pdf.reason}</p>
                  <p>
                    You can still read it elsewhere and take notes here:{" "}
                    <a href={`https://doi.org/${lesson.doi}`} target="_blank" rel="noreferrer">
                      doi.org/{lesson.doi}
                    </a>
                  </p>
                </>
              )}
            </div>
          )}
        </div>

        <div className="learn-side">
          {(notes.needPasscode || notes.error) && (
            <PasscodeOrError
              needPasscode={notes.needPasscode}
              error={notes.error}
              what="save your notes"
              onSubmit={notes.submitPasscode}
            />
          )}
          {step ? (
            <StepPanel
              key={step.id}
              lesson={lesson}
              step={step}
              move={move}
              number={index + 1}
              total={lesson.steps.length}
              note={notes.steps[step.id]?.note ?? ""}
              feedback={notes.steps[step.id]?.feedback ?? null}
              locked={notes.mode === "loading"}
              saveLine={saveLine}
              saveBad={saveLine === "Not saved"}
              showPassages={showPassages}
              onShowHints={() => setHints((h) => new Set(h).add(step.id))}
              onPassage={(id) => {
                setPane("paper");
                pdfRef.current?.scrollToHighlight(id);
              }}
              onNote={(md) => notes.setNote(step.id, md)}
              onBlur={notes.flush}
              review={review}
              hasReviewer={hasReviewer}
              canReview={pdf.state !== "loading"}
              onReview={(passcode) => runReview("step", passcode)}
              onPrev={index > 0 ? () => setIndex(index - 1) : undefined}
              onNext={() => setIndex(index + 1)}
              nextLabel={index + 1 < last ? `Next: ${moves.get(lesson.steps[index + 1].id)?.title ?? "next step"}` : solo ? "Finish and get feedback" : "Finish"}
            />
          ) : (
            <Summary
              lesson={lesson}
              moves={moves}
              notes={notes.steps}
              written={written}
              storedIn={notes.mode}
              hasZoteroItem={!!zoteroItemKey}
              review={review}
              hasReviewer={hasReviewer}
              onReview={(passcode) => runReview("lesson", passcode)}
              onStep={setIndex}
              next={next}
              onOpenLesson={onOpenLesson}
            />
          )}
        </div>
      </div>
    </div>
  );
};

// ---------------------------------------------------------------------------------------------
// One step
// ---------------------------------------------------------------------------------------------

interface StepPanelProps {
  lesson: Lesson;
  step: LessonStep;
  move: Move | undefined;
  number: number;
  total: number;
  note: string;
  feedback: StepFeedback | null;
  locked: boolean;
  saveLine: string;
  saveBad: boolean;
  showPassages: boolean;
  onShowHints: () => void;
  onPassage: (id: string) => void;
  onNote: (markdown: string) => void;
  onBlur: () => void;
  review: ReviewState;
  hasReviewer: boolean | null;
  canReview: boolean;
  onReview: (passcode?: string) => void;
  onPrev?: () => void;
  onNext: () => void;
  nextLabel: string;
}

/** Enough words that comparing with a worked example is a comparison and not a shortcut. */
const EXAMPLE_AFTER_CHARS = 80;

const StepPanel: React.FC<StepPanelProps> = (p) => {
  const { lesson, step, move } = p;
  const solo = lesson.mode === "solo";
  const [showExample, setShowExample] = useState(false);
  const [showHow, setShowHow] = useState(!solo && p.number === 1);
  const colour = lensColour(move);
  const hasNote = p.note.trim().length > 0;
  const canSeeExample = p.note.trim().length >= EXAMPLE_AFTER_CHARS;

  return (
    <div className="learn-step" style={{ ["--lens" as string]: colour }}>
      <div className="learn-step-scroll">
        <p className="learn-step-count">
          Step {p.number} of {p.total}
          {move ? ` · about ${move.minutes} min` : ""}
        </p>
        <h2>
          <span className="learn-dot" style={{ background: colour }} aria-hidden="true" />
          {move?.title ?? step.id}
        </h2>
        <p className="learn-question">{move?.question}</p>

        {move && (
          <div className="learn-how">
            <button type="button" className="learn-link" aria-expanded={showHow} onClick={() => setShowHow((v) => !v)}>
              {showHow ? "Hide how to do this move" : "How to do this move"}
            </button>
            {showHow && <p>{move.how}</p>}
          </div>
        )}

        {!solo && step.read && (
          <section>
            <h3>Read</h3>
            <p>{step.read}</p>
          </section>
        )}

        {p.showPassages && step.passages.length > 0 && (
          <div className="learn-passages" aria-label="Passages marked in the paper">
            {step.passages.map((a, i) => (
              <button key={i} type="button" className="learn-chip" onClick={() => p.onPassage(`${step.id}-${i}`)} title="Show this passage in the paper">
                <i aria-hidden="true" />
                {a.label ?? a.from.slice(0, 30)} <span>p. {a.page}</span>
              </button>
            ))}
          </div>
        )}
        {solo && !p.showPassages && step.passages.length > 0 && (
          <p className="learn-hint">
            Nothing is marked in the paper for this step. Find the passages yourself first.{" "}
            <button type="button" className="learn-link" onClick={p.onShowHints}>
              Stuck? Show me where to look
            </button>
          </p>
        )}

        {!solo && step.look_for && step.look_for.length > 0 && (
          <section>
            <h3>Look for</h3>
            <ul className="learn-look">
              {step.look_for.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          </section>
        )}

        <section className="learn-write">
          <h3>Write</h3>
          <p>{step.write}</p>
          <div className="proj-notes is-bare">
            <RichNotes
              value={p.note}
              ariaLabel={`Your note for ${move?.title ?? step.id}`}
              placeholder="Your note, in your own words. Saved as you type."
              maxLength={MAX_LEARN_NOTE}
              disabled={p.locked}
              onChange={p.onNote}
              onFocus={() => {}}
              onBlur={p.onBlur}
              onEscape={() => (document.activeElement as HTMLElement | null)?.blur()}
              onFinish={p.onBlur}
            />
            <div className="learn-note-foot">
              <span className={`proj-saveline ${p.saveBad ? "bad" : ""}`} role="status" aria-live="polite">
                {p.saveLine}
              </span>
            </div>
          </div>
        </section>

        {!solo && (
          <section className="learn-check">
            <div className="learn-check-row">
              <button type="button" className="learn-primary" disabled={!hasNote || p.review.busy || !p.canReview || p.hasReviewer === false} onClick={() => p.onReview()}>
                {p.review.busy ? "Reading your note..." : p.feedback ? "Check my note again" : "Check my note"}
              </button>
              {step.example && (
                <button
                  type="button"
                  className="learn-secondary"
                  disabled={!canSeeExample}
                  aria-expanded={showExample}
                  onClick={() => setShowExample((v) => !v)}
                  title={canSeeExample ? "" : "Write your own note first, then compare"}
                >
                  {showExample ? "Hide the worked example" : "Compare with a worked example"}
                </button>
              )}
            </div>
            <ReviewNotice review={p.review} hasReviewer={p.hasReviewer} onPasscode={p.onReview} />
            {p.feedback && <FeedbackCard feedback={p.feedback} stale={p.feedback.on_note !== undefined && p.feedback.on_note.trim() !== p.note.trim()} showOverall />}
            {showExample && step.example && (
              <div className="learn-example">
                <h4>A worked example</h4>
                {step.example.split("\n\n").map((para, i) => (
                  <p key={i}>{para}</p>
                ))}
                <p className="learn-example-note">One reader's note, not the answer. Yours can be right and look different.</p>
              </div>
            )}
          </section>
        )}
        {solo && <p className="learn-hint">In solo practice the feedback comes at the end, on all seven notes together.</p>}
      </div>

      <footer className="learn-nav">
        <button type="button" className="learn-secondary" onClick={p.onPrev} disabled={!p.onPrev}>
          Back
        </button>
        <button type="button" className="learn-primary" onClick={p.onNext}>
          {p.nextLabel}
        </button>
      </footer>
    </div>
  );
};

// ---------------------------------------------------------------------------------------------
// The end of a lesson
// ---------------------------------------------------------------------------------------------

interface SummaryProps {
  lesson: Lesson;
  moves: Map<string, Move>;
  notes: Record<string, { note: string; feedback: StepFeedback | null }>;
  written: number;
  storedIn: "loading" | "database" | "browser";
  hasZoteroItem: boolean;
  review: ReviewState;
  hasReviewer: boolean | null;
  onReview: (passcode?: string) => void;
  onStep: (index: number) => void;
  next?: Lesson;
  onOpenLesson: (id: string | null) => void;
}

const Summary: React.FC<SummaryProps> = ({ lesson, moves, notes, written, storedIn, hasZoteroItem, review, hasReviewer, onReview, onStep, next, onOpenLesson }) => {
  const solo = lesson.mode === "solo";
  const reviewed = lesson.steps.map((s) => notes[s.id]?.feedback).filter((f): f is StepFeedback => !!f);
  // The closing view of the latest whole-paper review (every step of it carries the same text).
  const overall = solo ? reviewed.find((f) => f.overall)?.overall : undefined;
  return (
    <div className="learn-step learn-summary">
      <div className="learn-step-scroll">
        <p className="learn-step-count">{lesson.label}</p>
        <h2>Your notes on {lesson.citation}</h2>
        <p className="learn-question">
          {written} of {lesson.steps.length} notes written.{" "}
          {storedIn === "browser"
            ? "They are kept in this browser only, so they are not copied to Zotero."
            : hasZoteroItem
              ? "They are copied to Zotero as one note on this paper (“Critical reading notes”) at the next Zotero sync."
              : "They go to Zotero once this paper is in your Zotero library."}
        </p>

        {solo && (
          <section className="learn-check">
            <div className="learn-check-row">
              <button type="button" className="learn-primary" disabled={written === 0 || review.busy || hasReviewer === false} onClick={() => onReview()}>
                {review.busy ? "Reading your notes..." : reviewed.length ? "Get feedback again" : "Get feedback on all my notes"}
              </button>
            </div>
            <ReviewNotice review={review} hasReviewer={hasReviewer} onPasscode={onReview} />
            {overall && (
              <div className="learn-overall">
                <h4>Overall</h4>
                <p>{overall}</p>
              </div>
            )}
          </section>
        )}

        {lesson.steps.map((s, i) => {
          const m = moves.get(s.id);
          const st = notes[s.id];
          return (
            <section key={s.id} className="learn-summary-step">
              <h3>
                <span className="learn-dot" style={{ background: lensColour(m) }} aria-hidden="true" />
                {i + 1}. {m?.title ?? s.id}
                <button type="button" className="learn-link" onClick={() => onStep(i)}>
                  {st?.note.trim() ? "Edit" : "Write"}
                </button>
              </h3>
              {st?.note.trim() ? <pre className="learn-note-text">{st.note.trim()}</pre> : <p className="learn-hint">No note yet.</p>}
              {st?.feedback && <FeedbackCard feedback={st.feedback} stale={st.feedback.on_note !== undefined && st.feedback.on_note.trim() !== st.note.trim()} />}
            </section>
          );
        })}
      </div>
      <footer className="learn-nav">
        <button type="button" className="learn-secondary" onClick={() => onStep(lesson.steps.length - 1)}>
          Back
        </button>
        {next ? (
          <button type="button" className="learn-primary" onClick={() => onOpenLesson(next.id)}>
            Next paper: {next.label}
          </button>
        ) : (
          <button type="button" className="learn-primary" onClick={() => onOpenLesson(null)}>
            Back to the lessons
          </button>
        )}
      </footer>
    </div>
  );
};

// ---------------------------------------------------------------------------------------------
// Feedback
// ---------------------------------------------------------------------------------------------

const VERDICTS: Record<Verdict, string> = {
  on_track: "On track",
  partly: "Nearly there",
  needs_work: "Needs another look",
  empty: "Nothing to review yet",
};

const FeedbackList: React.FC<{ title: string; items: string[] }> = ({ title, items }) =>
  items.length ? (
    <div>
      <h5>{title}</h5>
      <ul>
        {items.map((t, i) => (
          <li key={i}>{t}</li>
        ))}
      </ul>
    </div>
  ) : null;

export const FeedbackCard: React.FC<{ feedback: StepFeedback; stale?: boolean; showOverall?: boolean }> = ({ feedback: f, stale, showOverall }) => (
  <div className={`learn-feedback v-${f.verdict}`} aria-label="Feedback on your note">
    <div className="learn-feedback-head">
      <span className="learn-verdict">{VERDICTS[f.verdict] ?? "Feedback"}</span>
      {stale && <span className="learn-stale">You have changed the note since this feedback.</span>}
    </div>
    <FeedbackList title="What you have right" items={f.got_right ?? []} />
    {f.misreadings?.length > 0 && (
      <div>
        <h5>Check your reading</h5>
        <ul className="learn-misreadings">
          {f.misreadings.map((m, i) => (
            <li key={i}>
              <span>
                <b>Your note:</b> {m.in_your_note}
              </span>
              <span>
                <b>The paper{m.page ? ` (${/^p/i.test(m.page) ? m.page : `p. ${m.page}`})` : ""}:</b> {m.paper_says}
              </span>
            </li>
          ))}
        </ul>
      </div>
    )}
    <FeedbackList title="Worth adding" items={f.missed ?? []} />
    <FeedbackList title="Clearer for later writing" items={f.clarity ?? []} />
    {f.question && (
      <div>
        <h5>A question to take further</h5>
        <p>{f.question}</p>
      </div>
    )}
    {showOverall && f.overall && <p className="learn-feedback-overall">{f.overall}</p>}
  </div>
);

const ReviewNotice: React.FC<{ review: ReviewState; hasReviewer: boolean | null; onPasscode: (passcode: string) => void }> = ({ review, hasReviewer, onPasscode }) => {
  if (review.needPasscode) return <PasscodeOrError needPasscode what="have your notes reviewed" onSubmit={onPasscode} />;
  if (review.error) return <p className="learn-warn" role="alert">{review.error}</p>;
  if (review.unconfigured || hasReviewer === false)
    return (
      <p className="learn-hint">
        Feedback needs an Anthropic API key on this deployment: add <code>ANTHROPIC_API_KEY</code> to the site's environment variables and redeploy. Your notes are saved either way.
      </p>
    );
  return null;
};

const PasscodeOrError: React.FC<{ needPasscode: boolean; error?: string; what: string; onSubmit: (passcode: string) => void }> = ({ needPasscode, error, what, onSubmit }) => {
  const [passcode, setPasscode] = useState("");
  if (!needPasscode) return error ? <p className="learn-warn" role="alert">{error}</p> : null;
  return (
    <form
      className="learn-passcode"
      onSubmit={(e) => {
        e.preventDefault();
        if (passcode.trim()) onSubmit(passcode.trim());
      }}
    >
      <label>
        Enter the sync passcode to {what}:
        <input className="search-input" type="password" value={passcode} onChange={(e) => setPasscode(e.target.value)} placeholder="Passcode" />
      </label>
      <button className="tab-btn" type="submit">
        Continue
      </button>
    </form>
  );
};
