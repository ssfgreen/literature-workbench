// A cited paper opened from its card (CitedPaper.tsx), over the text that cites it: its details, its
// abstract and, where there is one, its full text, in the library or not. The text comes from its PDF in
// Zotero, else from the stored text of a library paper. Nothing is added to the library by opening it.
//
// The text it was opened from stays as it is underneath, so Back, Escape or the phone's back swipe returns to
// the same place. A citation in here opens a card of its own, and from it another paper over this one.
import React, { Suspense, lazy, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { citedDate, type CitedPaperDetails } from "../utils/citedPaper";
import { useFocusIndex } from "../utils/focusReadingStore";
import { PaperPlaces, tabWithin, whileWriting } from "./CitedPaper";
import { FocusReadingText } from "./FocusReading";
import { HighlightableAbstract } from "./HighlightableAbstract";
import { CardNote } from "./PaperNote";
import type { ComposerKeys } from "./memory/PromptComposer";
import "./citedPaper.css";

// The text, with pdf.js: loaded only when a paper is opened.
const FocusPdfReader = lazy(() => import("./FocusPdfReader"));

/** The papers open over one another: only the last answers to Back and to the keys. */
const open: object[] = [];

interface Props {
  paper: CitedPaperDetails;
  /** The reference it was opened from, as printed. */
  text: string;
  onClose: () => void;
  keys: ComposerKeys;
}

const CitedPaperReader: React.FC<Props> = ({ paper: found, text, onClose, keys }) => {
  const [paper, setPaper] = useState(found);
  const shell = useRef<HTMLDivElement>(null);
  const me = useRef({});
  const leaving = useRef(false);
  const index = useFocusIndex();

  useEffect(() => shell.current?.focus({ preventScroll: true }), []);

  useLayoutEffect(() => {
    const self = me.current;
    open.push(self);
    // Opening it made a history entry, and going back from that is what closes it. The page's own handler must
    // not see it: nothing behind this has changed.
    const back = (e: PopStateEvent) => {
      if (open[open.length - 1] !== self) return;
      e.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener("popstate", back, true);
    return () => {
      open.splice(open.indexOf(self), 1);
      window.removeEventListener("popstate", back, true);
    };
  }, [onClose]);

  const goBack = () => {
    if (leaving.current) return;
    leaving.current = true;
    window.history.back();
  };

  useLayoutEffect(() => {
    keys.current = (e) => {
      // Something is open over this, and the keys are its own.
      if (open[open.length - 1] !== me.current || document.querySelector(".cite-panel, .figv, .ah-pop, .mm-back")) return false;
      const writing = whileWriting(shell.current, e);
      if (writing !== null) return writing;
      if (e.key === "Escape") {
        if (document.querySelector(".fr-pop, .learn-passage-pop")) return false;
        e.preventDefault();
        goBack();
      } else if (e.key === "Tab") tabWithin(shell.current, e);
      // A key pressed in here is for what has the focus; any other would act on the page behind.
      else if (shell.current?.contains(e.target as Node)) return false;
    };
    return () => {
      keys.current = null;
    };
  }, [keys]);

  // The ids it was opened with: a paper that joins the library meanwhile is not drawn again from the top, and
  // what was marked on it moves to its new id in the database.
  const id = found.highlight_id ?? found.library_id ?? undefined;
  const stored = !!found.library_id && index.papers.has(found.library_id);
  const abstract = !paper.abstract ? undefined : id ? (
    <HighlightableAbstract key={id} paperId={id} paperTitle={found.library_id ? undefined : paper.title.slice(0, 500)} text={paper.abstract} className="fr-abstract-text" />
  ) : (
    <p className="fr-abstract-text">{paper.abstract}</p>
  );
  const where = [paper.venue, citedDate(paper)].filter(Boolean).join(", ");
  // React sends what happens in here to the text it was opened from: it stops here.
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();

  return createPortal(
    <div
      ref={shell}
      className="cite-read"
      role="dialog"
      aria-modal="true"
      aria-label={paper.title}
      tabIndex={-1}
      onClick={stop}
      onPointerDown={stop}
      onMouseUp={stop}
      onMouseOver={stop}
      onFocus={stop}
      onBlur={stop}
      // Escape goes on to the pop-up on a passage, which listens on the window.
      onKeyDown={(e) => e.key !== "Escape" && e.stopPropagation()}
    >
      <div className="cite-read-bar">
        <button type="button" className="cite-read-back" onClick={goBack}>
          ← Back
        </button>
        <span>Cited paper</span>
      </div>
      <div className="pp-shell fr-page-shell">
        <header className="pp-head fr-page-head">
          <h2 className="pp-title">{paper.title}</h2>
          <div className="pp-muted">{paper.authors.join(", ") || "Unknown authors"}</div>
          {where && <div className="pp-muted">{where}</div>}
          <PaperPlaces text={text} paper={paper} onChange={setPaper} />
          <CardNote printed={text} paper={paper} />
        </header>
        <main className="fr-page-main">
          {!abstract && <p className="fr-status">No abstract was found for this work.</p>}
          <Suspense fallback={<p className="fr-status">Loading the paper...</p>}>
          <FocusPdfReader
            workId={id ?? paper.title}
            paper={{ title: paper.title, doi: paper.doi, author: found.authors[0], year: found.year, zoteroPdfKey: found.zotero_pdf_key, zoteroItemKey: found.zotero_item_key }}
            paperId={stored ? found.library_id : null}
            promptPaper={found.library_id}
            abstract={abstract}
            abstractText={paper.abstract}
            dimKey={false}
            fallback={stored ? <FocusReadingText paperId={found.library_id!} workId={id} abstract={abstract} keysPaused /> : undefined}
          />
          </Suspense>
        </main>
      </div>
    </div>,
    document.body,
  );
};

export default CitedPaperReader;
