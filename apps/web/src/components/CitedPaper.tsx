// What a tap on a citation in the full text opens: the cited paper's title, authors, venue, date and
// abstract, in a sheet at the foot of a phone's screen or a dialog in the middle of a wider one. It closes
// by its button, a tap beside it or Escape, and the text is where it was left.
//
// Used by the full text read from the PDF (learn/PdfPane.tsx) and by the stored Markdown text
// (FocusReading.tsx). The entry as the paper prints it shows at once; the details come from
// /api/cited-paper, and where nothing is found the printed entry is what there is. The abstract takes
// highlights as it does everywhere else, whether or not the paper is in the library, and a paper that is
// not can be added to it from here. A note can be written on any of them (PaperNote.tsx). Open paper shows it in full over the text (CitedPaperReader.tsx).
import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Citation, Reference } from "../utils/citations";
import { addToLibrary, checkAdded, citedDate, lookUpReference, type CitedPaperDetails, type Lookup } from "../utils/citedPaper";
import { useAbstractHighlights } from "../utils/abstractHighlightStore";
import { moveLocalMarks } from "../utils/paperMarks";
import { useZoteroLink, zoteroHint, zoteroLabel } from "../utils/zoteroLink";
import CitedPaperReader from "./CitedPaperReader";
import { FindItButtons, OpenInZoteroLink } from "./FindItLinks";
import { HighlightableAbstract } from "./HighlightableAbstract";
import { ZoteroIcon } from "./ActionIcons";
import { CardNote } from "./PaperNote";
import { useComposerKeys, useKeyboardRoom, type ComposerKeys } from "./memory/PromptComposer";
import "./citedPaper.css";

const SOURCES: Record<CitedPaperDetails["source"], string> = {
  library: "your library",
  screening: "your screening records",
  crossref: "Crossref",
  openalex: "OpenAlex",
  arxiv: "arXiv",
};
const MAX_AUTHORS = 8;
/** How often a paper being added is looked at again. */
const CHECK_MS = 10_000;

/** Attributes that make a stretch of text a citation: the host opens it from its own click handler. */
export function citeProps(block: number, cite: number, first: boolean) {
  return {
    className: "cite-ref",
    "data-cite": `${block}:${cite}`,
    role: "button",
    "aria-haspopup": "dialog" as const,
    // One stop for the keyboard, however many pieces the citation is in.
    tabIndex: first ? 0 : undefined,
    onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      e.stopPropagation();
      e.currentTarget.click();
    },
  };
}

/** The element is in one of the owner's highlights that covers nothing but this citation: a tap has to open
 * that, or it could not be changed or removed. */
function onlyMark(target: HTMLElement, cite: string): boolean {
  const id = target.closest<HTMLElement>("[data-mark]")?.dataset.mark;
  if (!id) return false;
  return [...document.querySelectorAll<HTMLElement>(`[data-mark="${CSS.escape(id)}"]`)].every(
    (m) => m.closest<HTMLElement>("[data-cite]")?.dataset.cite === cite || [...m.querySelectorAll<HTMLElement>("[data-cite]")].some((c) => c.dataset.cite === cite && c.textContent === m.textContent),
  );
}

interface Opened {
  refs: number[];
  at: number;
  opener: HTMLElement | null;
}

/** The overlay and how to open it. `cites` are the citations of each block drawn, by the block's place. */
export function useCitedPaper(refs: readonly Reference[], cites: ReadonlyArray<readonly Citation[]>): { openFrom: (target: EventTarget | null) => boolean; /** Opens one of `refs` by its place, from a button. */ openAt: (ref: number, opener: HTMLElement) => void; panel: React.ReactNode } {
  const [opened, setOpened] = useState<Opened | null>(null);
  const [reading, setReading] = useState<{ paper: CitedPaperDetails; text: string; opener: HTMLElement | null } | null>(null);
  const keys = useComposerKeys();
  const latest = useRef(cites);
  latest.current = cites;
  /** Opens the citation an element is part of; false when it is part of none. */
  const openFrom = useCallback((target: EventTarget | null): boolean => {
    const el = (target as HTMLElement | null)?.closest?.<HTMLElement>("[data-cite]");
    if (!el) return false;
    const [block, cite] = el.dataset.cite!.split(":").map(Number);
    const c = latest.current[block]?.[cite];
    if (!c || onlyMark(target as HTMLElement, el.dataset.cite!)) return false;
    setOpened({ refs: c.group, at: Math.max(0, c.group.indexOf(c.refs[0])), opener: el });
    return true;
  }, []);
  const openAt = useCallback((ref: number, opener: HTMLElement) => setOpened({ refs: [ref], at: 0, opener }), []);
  const close = useCallback(() => {
    setOpened((was) => {
      was?.opener?.focus?.({ preventScroll: true });
      return null;
    });
  }, []);
  // A history entry of its own, so that the phone's back swipe closes the paper and not the one behind it.
  const read = (paper: CitedPaperDetails, text: string) => {
    window.history.pushState(window.history.state, "", window.location.href);
    setReading({ paper, text, opener: opened?.opener ?? null });
    setOpened(null);
  };
  const leave = useCallback(() => {
    setReading((was) => {
      was?.opener?.focus?.({ preventScroll: true });
      return null;
    });
  }, []);
  const entries = opened?.refs.map((i) => refs[i]).filter(Boolean) ?? [];
  return {
    openFrom,
    openAt,
    panel: reading ? (
      <CitedPaperReader paper={reading.paper} text={reading.text} onClose={leave} keys={keys} />
    ) : opened && entries.length ? (
      <CitedPaper entries={entries} at={opened.at} onPick={(at) => setOpened((was) => was && { ...was, at })} onClose={close} onRead={read} keys={keys} />
    ) : null,
  };
}

/** Tab goes round what can be pressed inside an overlay, not to the page behind it. */
export function tabWithin(root: HTMLElement | null, e: KeyboardEvent): void {
  const stops = [...(root?.querySelectorAll<HTMLElement>("button:not(:disabled), a[href], input, textarea, [contenteditable='true'], [tabindex='0']") ?? [])];
  const on = stops.indexOf(document.activeElement as HTMLElement);
  e.preventDefault();
  stops[(on + (e.shiftKey ? (on < 0 ? 0 : -1) : 1) + stops.length) % stops.length]?.focus();
}

/** Keys pressed while writing in an overlay are the field's own, but for Escape, which leaves the field and not
 * the overlay. False when the key is for the field, undefined when it was dealt with here, null when nothing is being written. */
export function whileWriting(root: HTMLElement | null, e: KeyboardEvent): false | undefined | null {
  const field = e.target as HTMLElement | null;
  if (!root?.contains(field) || !field?.closest(".proj-rich-wrap") || e.key === "Tab") return null;
  // Its formatting menu and its maths field close by themselves.
  if (e.key !== "Escape" || root.querySelector(".proj-fmt-menu, .proj-math-input")) return false;
  e.preventDefault();
  field.blur();
  root.focus({ preventScroll: true });
  return undefined;
}

const nameOf = (r: Reference, i: number): string => (r.n !== undefined ? String(r.n) : String(i + 1));

const CitedPaper: React.FC<{ entries: Reference[]; at: number; onPick: (at: number) => void; onClose: () => void; onRead: (paper: CitedPaperDetails, text: string) => void; keys: ComposerKeys }> = ({ entries, at, onPick, onClose, onRead, keys }) => {
  const uid = useId();
  const panel = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const ref = entries[Math.min(at, entries.length - 1)];
  const [got, setGot] = useState<{ text: string; look: Lookup } | null>(null);
  // What was found for another reference is not this one's, not even for the one drawing before its own comes.
  const look: Lookup = got?.text === ref.text ? got.look : { state: "loading" };
  const [tries, setTries] = useState(0);
  const [allAuthors, setAllAuthors] = useState(false);

  useEffect(() => {
    let live = true;
    setGot(null);
    setAllAuthors(false);
    body.current?.scrollTo?.(0, 0);
    void lookUpReference(ref.text).then((l) => live && setGot({ text: ref.text, look: l }));
    return () => {
      live = false;
    };
  }, [ref.text, tries]);

  useEffect(() => panel.current?.focus({ preventScroll: true }), []);

  // The reader and focus mode have keys of their own (Escape leaves, j and k move on): none act while this is open.
  useLayoutEffect(() => {
    keys.current = (e) => {
      // A highlight's colours or editor, or a memory prompt, is open over this: the keys are its own.
      if (document.querySelector(".ah-pop, .mm-back")) return false;
      const writing = whileWriting(panel.current, e);
      if (writing !== null) return writing;
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "Tab") {
        tabWithin(panel.current, e);
      }
    };
    return () => {
      keys.current = null;
    };
  }, [keys, onClose]);

  // A press that only puts away the colours, or ends a drag that began on the words, does not close this.
  const back = useRef<HTMLDivElement>(null);
  const beside = useRef(false);
  useEffect(() => {
    const down = (e: PointerEvent) => {
      beside.current = e.target === back.current && !document.querySelector(".ah-pop");
    };
    window.addEventListener("pointerdown", down, true);
    return () => window.removeEventListener("pointerdown", down, true);
  }, []);

  // The phone's keyboard covers the foot of the screen, where this is: it moves up, with the note in view.
  const room = useKeyboardRoom();
  const covered = !!room;
  useEffect(() => {
    const field = document.activeElement;
    if (covered && field?.closest(".cite-note") && panel.current?.contains(field)) field.scrollIntoView({ block: "nearest" });
    // Only as the keyboard comes up: not at every scroll with it open.
  }, [covered]);

  const p = look.state === "found" ? look.paper : null;
  // It has come into the library since it was marked: what was marked on it is shown under its new id at once.
  const moved = useAbstractHighlights()?.moved;
  const [was, now] = [p?.was_id, p?.highlight_id];
  useLayoutEffect(() => {
    if (!was || !now) return;
    moved?.(was, now);
    moveLocalMarks(was, now);
  }, [was, now, moved]);
  const authors = p?.authors ?? [];
  const shown = allAuthors ? authors : authors.slice(0, MAX_AUTHORS);
  const where = p ? [p.venue, citedDate(p)].filter(Boolean).join(", ") : "";
  // React sends the clicks in here to the text it was opened from: they stop at the overlay.
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();

  return createPortal(
    <div
      ref={back}
      className="cite-back"
      style={room && { paddingBottom: room.bottom }}
      onClick={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget && beside.current) onClose();
      }}
      onPointerDown={stop}
      onMouseUp={stop}
      onMouseOver={stop}
      onFocus={stop}
      onBlur={stop}
      onKeyDown={stop}
    >
      <div ref={panel} className="cite-panel ah-scope" style={room && { maxHeight: room.maxHeight }} role="dialog" aria-modal="true" aria-labelledby={`${uid}-h`} tabIndex={-1}>
        <header className="cite-head">
          <span className="cite-kind">{ref.n !== undefined ? `Reference ${ref.n}` : "Cited paper"}</span>
          {entries.length > 1 && (
            <span className="cite-others" role="group" aria-label="Papers cited here">
              {entries.map((r, i) => (
                <button key={i} type="button" aria-pressed={i === at} aria-label={r.n !== undefined ? `Reference ${r.n}` : `Paper ${i + 1} of ${entries.length}`} onClick={() => onPick(i)}>
                  {nameOf(r, i)}
                </button>
              ))}
            </span>
          )}
          <button type="button" className="cite-close" onClick={onClose}>
            Close
          </button>
        </header>
        <div ref={body} className="cite-body" aria-busy={look.state === "loading"}>
          {p ? (
            <>
              <h2 id={`${uid}-h`}>{p.title}</h2>
              {authors.length > 0 && (
                <p className="cite-authors">
                  {shown.join(", ")}
                  {authors.length > shown.length && (
                    <>
                      {" "}
                      <button type="button" className="cite-more" onClick={() => setAllAuthors(true)}>
                        and {authors.length - shown.length} more
                      </button>
                    </>
                  )}
                </p>
              )}
              {where && <p className="cite-where">{where}</p>}
              <PaperPlaces key={`places:${ref.text}`} text={ref.text} paper={p} onChange={(paper) => setGot({ text: ref.text, look: { state: "found", paper } })} onRead={() => onRead(p, ref.text)} />
              <CardNote key={`note:${ref.text}`} printed={ref.text} noteId={ref.noteId} paper={p} />
              {p.abstract ? (
                <section aria-label="Abstract">
                  <h3>Abstract</h3>
                  {p.highlight_id ? (
                    <HighlightableAbstract key={p.highlight_id} paperId={p.highlight_id} paperTitle={p.library_id ? undefined : p.title.slice(0, 500)} text={p.abstract} className="cite-abstract" />
                  ) : (
                    <p className="cite-abstract">{p.abstract}</p>
                  )}
                </section>
              ) : (
                <p className="cite-faint">No abstract was found for this work.</p>
              )}
            </>
          ) : (
            <>
              <h2 id={`${uid}-h`} className="cite-printed-only">
                {ref.text}
              </h2>
              <p className="cite-faint" role="status">
                {look.state === "loading"
                  ? "Looking up the details..."
                  : look.state === "none"
                    ? "No matching record was found, so this is the reference as the paper prints it."
                    : "The details could not be looked up just now."}{" "}
                {look.state === "error" && (
                  <button type="button" className="cite-more" onClick={() => setTries((n) => n + 1)}>
                    Try again
                  </button>
                )}
              </p>
              {look.state !== "loading" && <CardNote key={`printed:${ref.text}`} printed={ref.text} noteId={ref.noteId} paper={null} />}
            </>
          )}
          {look.state !== "loading" && (
            <p className="cite-links">
              {p?.doi || p?.url ? (
                <a href={p.doi ? `https://doi.org/${p.doi}` : p.url!} target="_blank" rel="noreferrer">
                  {p.doi ? "Open by DOI" : "Open the source"}
                </a>
              ) : (
                <a href={`https://scholar.google.com/scholar?q=${encodeURIComponent(ref.text.slice(0, 300))}`} target="_blank" rel="noreferrer">
                  Search Google Scholar
                </a>
              )}
            </p>
          )}
          {p && (
            <p className="cite-faint cite-printed">
              As printed in this paper: {ref.text} <span className="cite-source">Details from {SOURCES[p.source] ?? p.source}.</span>
            </p>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
};

/** Where the paper is, or how to get it: the library (or a button that adds it), and Zotero (or, behind a
 * greyed button, where to find it). */
export const PaperPlaces: React.FC<{ text: string; paper: CitedPaperDetails; onChange: (p: CitedPaperDetails) => void; onRead?: () => void }> = ({ text, paper, onChange, onRead }) => {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [asksPasscode, setAsksPasscode] = useState(false);
  const [code, setCode] = useState("");
  const [finding, setFinding] = useState(false);
  const findId = useId();
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  // Adding takes a minute or so: looked at again until it is there, so that this says so by itself.
  const changed = useRef(onChange);
  changed.current = onChange;
  const waiting = !!paper.adding && !paper.late && !paper.library_id;
  useEffect(() => {
    if (!waiting) return;
    let on = true;
    let timer: ReturnType<typeof setTimeout>;
    const look = async () => {
      const now = document.hidden ? null : await checkAdded(text);
      if (!on) return;
      if (now) changed.current(now);
      else timer = setTimeout(look, CHECK_MS);
    };
    void look();
    return () => {
      on = false;
      clearTimeout(timer);
    };
  }, [waiting, text]);

  const add = async (passcode?: string) => {
    setBusy(true);
    setProblem(null);
    const r = await addToLibrary(text, paper, passcode);
    if (!live.current) return;
    setBusy(false);
    setAsksPasscode(r.state === "passcode");
    if (r.state === "failed") setProblem(`Not added: ${r.why}`);
    if (r.state === "added") onChange(r.paper);
  };

  // Whether it is in Zotero: the record's own item, and where it has none (or there is no record, or the
  // records could not be read) Zotero itself is asked. "Not in Zotero" is only said once Zotero has said so.
  const { link, retry } = useZoteroLink({ title: paper.title, authors: paper.authors, year: paper.year, doi: paper.doi, zotero_item_key: paper.zotero_item_key, zotero_pdf_key: paper.zotero_pdf_key });
  const inZotero = link.state === "linked";
  // Asking again ends with another control where the button was: the focus goes to it, not to the page.
  const row = useRef<HTMLDivElement>(null);
  const askedAgain = useRef(false);
  useEffect(() => {
    if (link.state === "checking" || !askedAgain.current) return;
    askedAgain.current = false;
    if (document.activeElement === document.body) row.current?.querySelector<HTMLElement>('a[href^="zotero:"], .cite-no-zotero')?.focus();
  }, [link.state]);
  /** Zotero is being asked, or could not be: nothing is known yet. */
  const unchecked = link.state === "checking" || (link.state === "unknown" && link.connected);
  const work = { title: paper.title, authors: paper.authors, year: paper.year, doi: paper.doi ?? undefined, zotero_item_key: inZotero ? link.key : undefined };
  return (
    <div className="cite-places">
      <div className="cite-places-row" ref={row}>
        {onRead && (
          <button type="button" className="ext-link cite-open" disabled={busy} onClick={onRead}>
            Open paper
          </button>
        )}
        {paper.library_id ? (
          <a className="ext-link" href={`/?tab=paper&paper=${encodeURIComponent(paper.library_id)}`} target="_blank" rel="noreferrer">
            Open in your library
          </a>
        ) : paper.adding ? (
          <>
            <span className="cite-adding" role="status">
              {paper.late ? "Saved, but not in your library yet" : "Being added to your library"}
            </span>
            {paper.late && (
              <button type="button" className="ext-link" disabled={busy} onClick={() => void add()}>
                {busy ? "Trying..." : "Try again"}
              </button>
            )}
          </>
        ) : (
          <button type="button" className="ext-link" disabled={busy} onClick={() => void add()}>
            {busy ? "Adding..." : "Add to library"}
          </button>
        )}
        {inZotero ? (
          <OpenInZoteroLink work={work} />
        ) : unchecked ? (
          // One button while Zotero is asked and when it could not be: pressing it to ask again keeps the focus.
          <button type="button" className="ext-link cite-no-zotero" title={zoteroHint(link)} aria-disabled={link.state === "checking"} aria-live="polite" onClick={link.state === "checking" ? undefined : () => ((askedAgain.current = true), retry())}>
            <ZoteroIcon /> {zoteroLabel(link)}
          </button>
        ) : (
          <button type="button" className="ext-link cite-no-zotero" aria-expanded={finding} aria-controls={finding ? findId : undefined} title={zoteroHint(link)} onClick={() => setFinding(!finding)}>
            <ZoteroIcon /> {zoteroLabel(link)}
          </button>
        )}
      </div>
      {/* Where to find it: behind the button once Zotero has said it is not there, and in reach at once when
          Zotero could not be asked. */}
      {!inZotero && (link.state === "unknown" && link.connected ? true : finding && !unchecked) && (
        <div id={findId} role="group" aria-label="Find this paper">
          <FindItButtons work={work} all />
        </div>
      )}
      {asksPasscode && (
        <form
          className="ah-problem"
          onSubmit={(e) => {
            e.preventDefault();
            if (code) void add(code);
          }}
        >
          <span>Passcode needed to add it.</span>
          <input type="password" aria-label="Sync passcode" value={code} onChange={(e) => setCode(e.target.value)} placeholder="Passcode" />
          <button type="submit" className="tab-btn">
            Add
          </button>
        </form>
      )}
      {paper.late && paper.lateWhy && !busy && <p className="ah-problem">{paper.lateWhy}</p>}
      {problem && (
        <p className="ah-problem" role="status">
          {problem}
        </p>
      )}
    </div>
  );
};
