import React, { useEffect, useRef, useState } from "react";
import { PdfPane, type PdfHighlight } from "./PdfPane";
import type { PdfTextItem } from "../../utils/learnAnchors";
import { findLessonPdf, forgetLessonPdf, type PdfSource } from "../../utils/learnStore";
import { usePaperMarks } from "../../utils/paperMarks";
import "./learn.css";

/** What is needed to find a paper's PDF in Zotero: the attachment's key when known, else its DOI or title. */
export interface ReaderPaper {
  title: string;
  doi?: string | null;
  /** Its first author and year: with them, another paper of the same title is not taken for it. */
  author?: string | null;
  year?: number | null;
  zoteroPdfKey?: string | null;
  /** The Zotero item it is linked to, for a paper whose PDF is not found by its DOI or title. */
  zoteroItemKey?: string | null;
  /** false while the PDF is attached in Zotero but has not reached Zotero's storage. */
  zoteroPdfSynced?: boolean | null;
}

interface Props {
  paper: ReaderPaper;
  /** Show the paper as text only, without the switch to the PDF (focus mode). */
  textOnly?: boolean;
  /** With `textOnly`: only the paper's figures and tables. */
  figuresOnly?: boolean;
  /** Shown with the page number, which stays at the top while reading. */
  hops?: React.ReactNode;
  /** Leave the text around `highlights` at full strength. */
  undimmed?: boolean;
  /** The work's id: the reader's own highlights and comments on the text are kept under it. */
  workId?: string;
  /** The catalogue's id of the paper, for memory prompts, where it differs from `workId`. */
  promptPaper?: string | null;
  /** Passages to show at full strength, the rest faded (focus reading's agent passages). Read only. */
  highlights?: PdfHighlight[];
  /** What a click on one of `highlights` shows. */
  describePassage?: (id: string) => React.ReactNode;
  /** Shown before the text, in the same scroll (the owner's abstract), and its text to leave out below. */
  lead?: React.ReactNode;
  abstractText?: string;
  /** Each page's text as it is read: for placing passages by their words. */
  onPageTexts?: (pages: Array<PdfTextItem[] | undefined>, done: boolean) => void;
  /** No PDF can be read here (none in Zotero, or it would not open): the host may show something else. */
  onUnavailable?: () => void;
  /** Text only: condense the text to the passages (true) or show all of it (false). */
  condense?: boolean;
}

const NONE: never[] = [];

/**
 * Any paper read from its PDF in Zotero, as the PDF's pages or as text with its figures and tables: the
 * Learn view's paper pane on its own, without a lesson's passages.
 */
const PaperReader: React.FC<Props> = ({ paper, textOnly, figuresOnly, hops, undimmed, workId, promptPaper, highlights, describePassage, lead, abstractText, onPageTexts, onUnavailable, condense }) => {
  const marks = usePaperMarks(workId ?? null);
  const [passcode, setPasscode] = useState("");
  const [pdf, setPdf] = useState<PdfSource>({ state: "loading" });
  const relooked = useRef(false);
  const [failed, setFailed] = useState(false);
  const { title, doi, author, year, zoteroPdfKey, zoteroItemKey, zoteroPdfSynced } = paper;

  useEffect(() => {
    let live = true;
    relooked.current = false;
    setFailed(false);
    if (zoteroPdfKey && /^[A-Z0-9]{8}$/.test(zoteroPdfKey)) {
      setPdf(
        zoteroPdfSynced === false
          ? { state: "missing", reason: "The PDF is attached in Zotero but its file has not synced to Zotero's storage yet. Sync Zotero on your computer and reload.", zoteroItemKey: null }
          : { state: "ready", url: `/api/zotero-pdf?key=${zoteroPdfKey}`, zoteroItemKey: null }
      );
    } else if (doi || title) {
      setPdf({ state: "loading" });
      void findLessonPdf({ doi: doi ?? "", title, author, year, zoteroItemKey }).then((p) => live && setPdf(p));
    } else {
      setPdf({ state: "missing", reason: "This work has no PDF in Zotero.", zoteroItemKey: null });
    }
    return () => {
      live = false;
    };
  }, [title, doi, author, year, zoteroPdfKey, zoteroItemKey, zoteroPdfSynced]);

  const unavailable = failed || pdf.state === "missing";
  const tellHost = useRef(onUnavailable);
  tellHost.current = onUnavailable;
  useEffect(() => {
    if (unavailable) tellHost.current?.();
  }, [unavailable]);

  if (pdf.state !== "ready")
    return (
      <div className="learn-pdf-missing">
        {lead}
        {pdf.state === "loading" ? (
          <p>Looking for the PDF in your Zotero library...</p>
        ) : (
          <>
            <p role="alert">{pdf.reason}</p>
            {doi && (
              <p>
                <a href={`https://doi.org/${doi}`} target="_blank" rel="noreferrer">
                  doi.org/{doi}
                </a>
              </p>
            )}
          </>
        )}
      </div>
    );
  return (
    <>
      {workId && marks.saved === "passcode" && (
        <form
          className="learn-marks-passcode"
          onSubmit={(e) => {
            e.preventDefault();
            if (passcode) marks.submitPasscode(passcode);
            setPasscode("");
          }}
        >
          <label>
            Your highlights are kept in this browser. Enter the sync passcode to save them to the database:{" "}
            <input type="password" value={passcode} onChange={(e) => setPasscode(e.target.value)} autoComplete="current-password" />
          </label>
          <button type="submit">Save</button>
        </form>
      )}
      {workId && marks.saved === "error" && <p className="learn-marks-passcode">Your highlights are kept in this browser: the database could not be reached.</p>}
    <PdfPane
      marks={workId ? marks : undefined}
      promptPaper={promptPaper}
      embedded={textOnly}
      hops={hops}
      undimmed={undimmed}
      url={pdf.url}
      highlights={highlights ?? NONE}
      marking="focus"
      plain={!highlights?.length}
      autoScroll={false}
      lead={lead}
      abstractText={abstractText}
      onPageTexts={onPageTexts}
      describePassage={describePassage}
      condense={condense}
      fixedView={textOnly ? (figuresOnly ? "figures" : "text") : undefined}
      focusKey="reader"
      title={title}
      onError={() => {
        // A remembered attachment may have been replaced in Zotero: look it up afresh, once.
        if (relooked.current || zoteroPdfKey || !doi) return setFailed(true);
        relooked.current = true;
        forgetLessonPdf(doi);
        void findLessonPdf({ doi, title, author, year, zoteroItemKey }).then(setPdf);
      }}
    />
    </>
  );
};

export default PaperReader;
