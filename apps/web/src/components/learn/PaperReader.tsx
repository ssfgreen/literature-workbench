import React, { useEffect, useRef, useState } from "react";
import { PdfPane } from "./PdfPane";
import { findLessonPdf, forgetLessonPdf, type PdfSource } from "../../utils/learnStore";
import { usePaperMarks } from "../../utils/paperMarks";
import "./learn.css";

/** What is needed to find a paper's PDF in Zotero: the attachment's key when known, else its DOI or title. */
export interface ReaderPaper {
  title: string;
  doi?: string | null;
  zoteroPdfKey?: string | null;
  /** false while the PDF is attached in Zotero but has not reached Zotero's storage. */
  zoteroPdfSynced?: boolean | null;
}

interface Props {
  paper: ReaderPaper;
  /** Show the paper as text only, without the switch to the PDF (focus mode). */
  textOnly?: boolean;
  /** The work's id: the reader's own highlights and comments on the text are kept under it. */
  workId?: string;
}

const NONE: never[] = [];

/**
 * Any paper read from its PDF in Zotero, as the PDF's pages or as text with its figures and tables: the
 * Learn view's paper pane on its own, without a lesson's passages.
 */
const PaperReader: React.FC<Props> = ({ paper, textOnly, workId }) => {
  const marks = usePaperMarks(workId ?? null);
  const [passcode, setPasscode] = useState("");
  const [pdf, setPdf] = useState<PdfSource>({ state: "loading" });
  const relooked = useRef(false);
  const { title, doi, zoteroPdfKey, zoteroPdfSynced } = paper;

  useEffect(() => {
    let live = true;
    relooked.current = false;
    if (zoteroPdfKey && /^[A-Z0-9]{8}$/.test(zoteroPdfKey)) {
      setPdf(
        zoteroPdfSynced === false
          ? { state: "missing", reason: "The PDF is attached in Zotero but its file has not synced to Zotero's storage yet. Sync Zotero on your computer and reload.", zoteroItemKey: null }
          : { state: "ready", url: `/api/zotero-pdf?key=${zoteroPdfKey}`, zoteroItemKey: null }
      );
    } else if (doi || title) {
      setPdf({ state: "loading" });
      void findLessonPdf({ doi: doi ?? "", title }).then((p) => live && setPdf(p));
    } else {
      setPdf({ state: "missing", reason: "This work has no PDF in Zotero.", zoteroItemKey: null });
    }
    return () => {
      live = false;
    };
  }, [title, doi, zoteroPdfKey, zoteroPdfSynced]);

  if (pdf.state !== "ready")
    return (
      <div className="learn-pdf-missing">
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
      embedded={textOnly}
      url={pdf.url}
      highlights={NONE}
      marking="focus"
      plain
      fixedView={textOnly ? "text" : undefined}
      focusKey="reader"
      title={title}
      onError={() => {
        // A remembered attachment may have been replaced in Zotero: look it up afresh, once.
        if (relooked.current || zoteroPdfKey || !doi) return;
        relooked.current = true;
        forgetLessonPdf(doi);
        void findLessonPdf({ doi, title }).then(setPdf);
      }}
    />
    </>
  );
};

export default PaperReader;
