// What a tap on a citation in the full text opens: the cited paper's title, authors, venue, date and
// abstract, in a sheet at the foot of a phone's screen or a dialog in the middle of a wider one. It closes
// by its button, a tap beside it or Escape, and the text is where it was left.
//
// Used by the full text read from the PDF (learn/PdfPane.tsx) and by the stored Markdown text
// (FocusReading.tsx). The entry as the paper prints it shows at once; the details come from
// /api/cited-paper, and where nothing is found the printed entry is what there is.
import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Citation, Reference } from "../utils/citations";
import { citedDate, lookUpReference, type CitedPaperDetails, type Lookup } from "../utils/citedPaper";
import { useComposerKeys, type ComposerKeys } from "./memory/PromptComposer";
import "./citedPaper.css";

const SOURCES: Record<CitedPaperDetails["source"], string> = {
  library: "your library",
  screening: "your screening records",
  crossref: "Crossref",
  openalex: "OpenAlex",
  arxiv: "arXiv",
};
const MAX_AUTHORS = 8;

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
export function useCitedPaper(refs: readonly Reference[], cites: ReadonlyArray<readonly Citation[]>): { openFrom: (target: EventTarget | null) => boolean; panel: React.ReactNode } {
  const [opened, setOpened] = useState<Opened | null>(null);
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
  const close = useCallback(() => {
    setOpened((was) => {
      was?.opener?.focus?.({ preventScroll: true });
      return null;
    });
  }, []);
  const entries = opened?.refs.map((i) => refs[i]).filter(Boolean) ?? [];
  return {
    openFrom,
    panel: opened && entries.length ? <CitedPaper entries={entries} at={opened.at} onPick={(at) => setOpened((was) => was && { ...was, at })} onClose={close} keys={keys} /> : null,
  };
}

const nameOf = (r: Reference, i: number): string => (r.n !== undefined ? String(r.n) : String(i + 1));

const CitedPaper: React.FC<{ entries: Reference[]; at: number; onPick: (at: number) => void; onClose: () => void; keys: ComposerKeys }> = ({ entries, at, onPick, onClose, keys }) => {
  const uid = useId();
  const panel = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const ref = entries[Math.min(at, entries.length - 1)];
  const [look, setLook] = useState<Lookup>({ state: "loading" });
  const [tries, setTries] = useState(0);
  const [allAuthors, setAllAuthors] = useState(false);

  useEffect(() => {
    let live = true;
    setLook({ state: "loading" });
    setAllAuthors(false);
    body.current?.scrollTo?.(0, 0);
    void lookUpReference(ref.text).then((l) => live && setLook(l));
    return () => {
      live = false;
    };
  }, [ref.text, tries]);

  useEffect(() => panel.current?.focus({ preventScroll: true }), []);

  // The reader and focus mode have keys of their own (Escape leaves, j and k move on): none act while this is open.
  useLayoutEffect(() => {
    keys.current = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "Tab") {
        const stops = [...(panel.current?.querySelectorAll<HTMLElement>("button, a[href]") ?? [])];
        const on = stops.indexOf(document.activeElement as HTMLElement);
        e.preventDefault();
        stops[(on + (e.shiftKey ? (on < 0 ? 0 : -1) : 1) + stops.length) % stops.length]?.focus();
      }
    };
    return () => {
      keys.current = null;
    };
  }, [keys, onClose]);

  const p = look.state === "found" ? look.paper : null;
  const authors = p?.authors ?? [];
  const shown = allAuthors ? authors : authors.slice(0, MAX_AUTHORS);
  const where = p ? [p.venue, citedDate(p)].filter(Boolean).join(", ") : "";
  // React sends the clicks in here to the text it was opened from: they stop at the overlay.
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();

  return createPortal(
    <div
      className="cite-back"
      onClick={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) onClose();
      }}
      onPointerDown={stop}
      onMouseUp={stop}
      onMouseOver={stop}
      onFocus={stop}
      onBlur={stop}
      onKeyDown={stop}
    >
      <div ref={panel} className="cite-panel" role="dialog" aria-modal="true" aria-labelledby={`${uid}-h`} tabIndex={-1}>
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
              {p.abstract ? (
                <section aria-label="Abstract">
                  <h3>Abstract</h3>
                  <p className="cite-abstract">{p.abstract}</p>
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
            </>
          )}
          {look.state !== "loading" && (
            <p className="cite-links">
              {p?.library_id && (
                <a href={`/?tab=paper&paper=${encodeURIComponent(p.library_id)}`} target="_blank" rel="noreferrer">
                  Open in your library
                </a>
              )}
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
