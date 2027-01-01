// Focus reading on the paper's PDF: focus mode's "Full text" when the PDF is in Zotero. The paper is
// read as text from the PDF (PaperReader, with its figures, tables and the owner's own marks), and the
// agent's passages from /api/focus-reading are placed on it by their words (utils/agentPassages.ts):
// unfaded, the rest faded, a coloured dot in the margin, and a pop-up naming the colour, its meaning,
// the agent's reason and that it is an agent draft.
//
// Agent passages are read only here: they go to PdfPane as highlights, never into paper_marks,
// abstract_highlights or Zotero. Without a readable PDF the Markdown reader (`fallback`) is shown.
import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { FOCUS_COLOURS, type FocusColour } from "@lit-workbench/core/focusReading";
import PaperReader, { type ReaderPaper } from "./learn/PaperReader";
import { HighlightHead } from "./HighlightableAbstract";
import { FOCUS_LABELS, FourDots, isTyping } from "./FocusReading";
import { paletteOf } from "../utils/abstractHighlights";
import { placePassages, seqOfAgentId } from "../utils/agentPassages";
import { onReveal, revealState } from "../utils/revealMark";
import type { PdfTextItem } from "../utils/learnAnchors";
import { loadFocusPrefs, saveFocusPrefs, useFocusPaper, type FocusPrefs } from "../utils/focusReadingStore";
import "./focusReading.css";

interface Props {
  /** The work: the owner's marks on the text are kept under it. */
  workId: string;
  paper: ReaderPaper;
  /** The catalogue paper whose agent passages to show; none when it has no reader text. */
  paperId?: string | null;
  /** The catalogue's id of the paper, for memory prompts, where it differs from `workId` (a reading list's entry). */
  promptPaper?: string | null;
  /** The owner's highlighted abstract, shown first and flowing into the text, and its plain text. */
  abstract?: React.ReactNode;
  abstractText?: string | null;
  keysPaused?: boolean;
  /** False while the text is kept behind the abstract. */
  shown?: boolean;
  /** False where d already means something else (the Read view, where it marks the work done). */
  dimKey?: boolean;
  /** Show the paper's figures and tables in place of its text. */
  figures?: boolean;
  /** Ways to the work's other views, for the row that stays at the top while reading. */
  hops?: React.ReactNode;
  /** Shown instead when no PDF can be read, or it has no text (a scan). */
  fallback?: React.ReactNode;
}

const colourVar = (c: FocusColour) => ({ ["--fr" as string]: paletteOf(c).hex }) as React.CSSProperties;

interface PageTexts {
  list: Array<PdfTextItem[] | undefined>;
  done: boolean;
}

const FocusPdfReader: React.FC<Props> = ({ workId, paper, paperId, promptPaper, abstract, abstractText, keysPaused, shown: inView = true, dimKey = true, figures, hops, fallback }) => {
  const data = useFocusPaper(paperId ?? null);
  const set = data.state === "ok" ? data.highlights : null;
  const body = data.state === "ok" ? data.text.body : undefined;
  const items = useMemo(() => (set && !set.stale ? set.items : []), [set]);
  const has = items.length > 0;
  const bySeq = useMemo(() => new Map(items.map((h) => [h.seq, h])), [items]);
  const model = set?.model ?? null;

  const [prefs, setPrefsState] = useState<FocusPrefs>(loadFocusPrefs);
  const setPrefs = useCallback((f: (p: FocusPrefs) => FocusPrefs) => {
    setPrefsState((p) => {
      const next = f(p);
      saveFocusPrefs(next);
      return next;
    });
  }, []);
  const hidden = useMemo(() => new Set<FocusColour>(prefs.hidden), [prefs.hidden]);

  const [pages, setPages] = useState<PageTexts>({ list: [], done: false });
  const onPageTexts = useCallback((list: PageTexts["list"], done: boolean) => setPages({ list, done }), []);
  const [unavailable, setUnavailable] = useState(false);
  const onUnavailable = useCallback(() => setUnavailable(true), []);

  const placement = useMemo(
    () =>
      placePassages(items, pages.list, {
        body,
        colourOf: (h) => paletteOf(h.colour).hex,
        labelOf: (h) => FOCUS_LABELS[h.colour].label,
      }),
    [items, pages.list, body],
  );
  const shown = useMemo(
    () =>
      placement.highlights.filter((p) => {
        const h = bySeq.get(seqOfAgentId(p.id) ?? -1);
        return !!h && !hidden.has(h.colour);
      }),
    [placement, bySeq, hidden],
  );
  const byColour = useMemo(() => {
    const m = new Map<FocusColour, number>(FOCUS_COLOURS.map((c) => [c, 0]));
    for (const h of items) m.set(h.colour, (m.get(h.colour) ?? 0) + 1);
    return m;
  }, [items]);

  const describePassage = useCallback(
    (id: string) => {
      const h = bySeq.get(seqOfAgentId(id) ?? -1);
      if (!h) return null;
      const page = placement.highlights.find((p) => p.id === id)?.page;
      return (
        <>
          <HighlightHead p={paletteOf(h.colour)}>{page ? <span className="fr-pop-page">p. {page}</span> : null}</HighlightHead>
          {h.why && <p className="fr-pop-why">{h.why}</p>}
          <p className="fr-pop-prov">Agent draft, {model ?? "an AI model"}. Not your highlight, and never sent to Zotero.</p>
        </>
      );
    },
    [bySeq, placement, model],
  );

  // Only the passages: while they are still being placed, and then only when some are placed and shown.
  const canCondense = shown.length > 0 || (has && !pages.done);
  // A passage looked for from a note that is not among those: the whole text, until the reader turns it off.
  const sought = useSyncExternalStore(onReveal, revealState)?.state === "looking";
  const [widened, setWidened] = useState(false);
  useEffect(() => {
    if (sought && inView) setWidened(true);
  }, [sought, inView]);
  const condense = !prefs.whole && !widened && canCondense;

  // A PDF without a text layer (a scan) has nothing to read here.
  const noText = pages.done && pages.list.length > 0 && pages.list.every((p) => !p || p.every((it) => !it.str.trim()));
  const showFallback = (unavailable || noText) && !!fallback;

  // d turns the dimming on and off, as in the Markdown reader (which has its own d when it is shown).
  useEffect(() => {
    if (!has || showFallback || !dimKey) return;
    const onKey = (e: KeyboardEvent) => {
      if (keysPaused || e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target) || e.key !== "d") return;
      e.preventDefault();
      setPrefs((p) => ({ ...p, dim: !p.dim }));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [has, showFallback, keysPaused, dimKey, setPrefs]);

  if (showFallback)
    return (
      <>
        {figures && <p className="fr-none fpr-note">The figures and tables are shown from the PDF, and it could not be read here. This is the stored text.</p>}
        {fallback}
      </>
    );

  const status = !pages.done
    ? `${items.length} passages, placing them on the PDF...`
    : placement.placed === placement.total
      ? `${placement.total} passages`
      : `${placement.placed} of ${placement.total} passages placed`;

  return (
    <div className="proj-focus-fulltext fpr">
      {has && !figures && (
        <div className="fr-toolbar fpr-toolbar" role="toolbar" aria-label="Focus reading">
          <span className="fr-prov" title={`Picked by ${model ?? "an AI model"}. An agent draft: these are not your highlights and are never sent to Zotero.`}>
            <FourDots />
            <span className="fr-prov-long">AI focus · agent draft</span>
            <span className="fr-prov-short">AI draft</span>
          </span>
          <button type="button" className="fr-switch" aria-pressed={prefs.dim} onClick={() => setPrefs((p) => ({ ...p, dim: !p.dim }))} title={dimKey ? "Fade the text outside the passages (d)" : "Fade the text outside the passages"}>
            <span className="fr-switch-track" aria-hidden="true" />
            Dim the rest
          </button>
          <button
            type="button"
            className="fr-switch"
            aria-pressed={!condense}
            aria-disabled={!canCondense}
            onClick={() => {
              if (!canCondense) return;
              setWidened(false);
              setPrefs((p) => ({ ...p, whole: condense }));
            }}
            title={
              !canCondense
                ? "No passages are placed or shown, so the whole text is shown"
                : condense
                  ? "Showing only the passages. Turn on to show the whole text"
                  : "Showing the whole text. Turn off to show only the passages"
            }
          >
            <span className="fr-switch-track" aria-hidden="true" />
            Whole text
          </button>
          <div className="fr-legend" role="group" aria-label="Colours shown">
            {FOCUS_COLOURS.map((c) => {
              const on = !hidden.has(c);
              const { label, meaning } = FOCUS_LABELS[c];
              return (
                <button
                  key={c}
                  type="button"
                  className="fr-chip"
                  aria-pressed={on}
                  style={colourVar(c)}
                  title={`${meaning}. ${on ? "Click to hide these" : "Click to show these"}.`}
                  onClick={() => setPrefs((p) => ({ ...p, hidden: on ? [...p.hidden, c] : p.hidden.filter((x) => x !== c) }))}
                >
                  <span className="fr-chip-dot" aria-hidden="true" />
                  <span className="fr-chip-label">{label}</span>
                  <span className="fr-chip-n">{byColour.get(c) ?? 0}</span>
                </button>
              );
            })}
          </div>
          <span
            className="fr-stats"
            title={
              pages.done && placement.placed < placement.total
                ? "Some quotes were not found in this PDF, which may be another version of the paper than the one the passages were picked from."
                : undefined
            }
          >
            {status}
          </span>
        </div>
      )}
      {noText && <p className="fr-none fpr-note">This PDF has no text to read (it may be a scan).</p>}
      <PaperReader
        key={workId}
        textOnly
        figuresOnly={figures}
        hops={hops}
        undimmed={!prefs.dim}
        workId={workId}
        promptPaper={promptPaper ?? paperId}
        paper={paper}
        highlights={shown}
        condense={condense}
        describePassage={has ? describePassage : undefined}
        lead={
          abstract ? (
            <section className="fr-abstract" aria-label="Abstract">
              <h3 className="fr-abstract-head">Abstract</h3>
              {abstract}
            </section>
          ) : undefined
        }
        abstractText={abstract ? (abstractText ?? undefined) : undefined}
        onPageTexts={onPageTexts}
        onUnavailable={onUnavailable}
      />
    </div>
  );
};

export default FocusPdfReader;
