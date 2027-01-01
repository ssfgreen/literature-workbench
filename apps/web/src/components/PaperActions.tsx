// What you can do with a work from its paper page: screen it (for a work not in the library yet) and put
// it on the reading list with project tags. Both use the same write paths as the Screening tab
// (decideCandidate in App.tsx, saved to /api/screening) and the inspector (readingListStore, saved to
// /api/reading-list), so a decision made here shows in Screening and a list row shows on the Reading List.
//
// A candidate that goes on the reading list is also marked Include: the list is for works you mean to
// read, and an included candidate joins the library at the next Apply. Excluding it, or undoing the
// Include, takes it off the list again. Its row is saved against the
// candidate's id; `lit db mark-applied` (literature-search) moves it to the catalogue id once it is applied.
import React from "react";
import type { PaperNode, ScreeningChoice } from "../types";
import type { ReadingList } from "../utils/readingListStore";
import type { ScreeningSync } from "../App";
import { FocusRequestRow } from "./FocusRequest";
import { ProjectTagsEditor, ReadingListButton } from "./ReadingListTable";

interface Props {
  paper: PaperNode;
  /** Present for a candidate (stage 2): records a screening decision, or clears it with null. */
  onDecide?: (choice: ScreeningChoice | null) => void;
  screeningChoice?: ScreeningChoice;
  screeningSync?: ScreeningSync;
  readingList?: ReadingList;
  onOpenScreening?: () => void;
  /** Opens the paper's full text, where the AI highlights show. */
  onOpenReader?: () => void;
}

/** One line on where the decision stands, worded for the paper page. */
export function decisionStatus(choice: ScreeningChoice | undefined, sync: ScreeningSync | undefined): string {
  if (!choice) return "Not in your library yet: include it to add it at the next Apply in Screening.";
  const what = choice.decision === "include" ? "Included" : "Excluded";
  const next = choice.decision === "include" ? "It joins your library at the next Apply in Screening." : "It leaves the candidates at the next Apply in Screening.";
  if (!sync || sync.mode === "loading") return `${what}. ${next}`;
  // The sync state covers every decision in this browser, so these lines speak of decisions, not this one alone.
  if (sync.mode === "browser") return `${what} (kept in this browser only: no database connection here).`;
  if (sync.status === "passcode") return `${what}. Decisions are waiting for the sync passcode in Screening.`;
  if (sync.status === "error" || sync.mode === "error")
    return `${what}, not saved yet: ${(sync.message ?? "the database could not be reached").replace(/\.+$/, "")}.`;
  if (sync.status === "unsaved" || sync.status === "saving") return `${what}. Saving…`;
  return `${what} and saved. ${next}`;
}

export const PaperActions: React.FC<Props> = ({ paper, onDecide, screeningChoice, screeningSync, readingList, onOpenScreening, onOpenReader }) => {
  const candidate = Boolean(paper.candidate && onDecide);
  const decision = screeningChoice?.decision;
  const onList = readingList?.ids.has(paper.id) ?? false;
  const listBusy = !readingList || readingList.mode === "loading" || readingList.mode === "error";

  // Anything that puts a candidate on the list also includes it (keeping a note already written). Not
  // while the list cannot take the change, so an Include is never recorded for a row that is not made.
  const ensureIncluded = (): boolean => {
    if (listBusy) return false;
    if (candidate && decision !== "include") onDecide!({ decision: "include", ...(screeningChoice?.note ? { note: screeningChoice.note } : {}) });
    return true;
  };
  // The list holds works you mean to read, so for a candidate "on the list" goes with Include:
  // excluding it, or undoing its Include, takes it off the list too (when the list can take the change).
  const decide = (d: "include" | "exclude") => {
    if (!onDecide) return;
    const offList = onList && !listBusy && (d === "exclude" || decision === "include");
    if (decision === d) onDecide(null);
    else onDecide({ decision: d, ...(screeningChoice?.note ? { note: screeningChoice.note } : {}) });
    if (offList) readingList?.remove(paper.id);
  };

  return (
    <div className="pp-actions" data-paper-actions>
      {candidate && (
        <div className="pp-actions-row" role="group" aria-labelledby={`pp-act-screen-${paper.id}`}>
          <span className="pp-actions-label" id={`pp-act-screen-${paper.id}`}>
            Screening
          </span>
          <button
            type="button"
            className="pill"
            data-decide="include"
            aria-pressed={decision === "include"}
            style={decision === "include" ? { background: "#047857", borderColor: "#047857", color: "#fff" } : { fontWeight: 600, color: "var(--ink)" }}
            onClick={() => decide("include")}
            title={decision === "include" ? (onList ? "Included: click to undo (also takes it off your reading list)" : "Included: click to undo") : "Include in your library (the same decision as in Screening)"}
          >
            {decision === "include" ? "Included" : "Include"}
            {decision === "include" && <span aria-hidden="true"> ✓</span>}
          </button>
          <button
            type="button"
            className="pill"
            data-decide="exclude"
            aria-pressed={decision === "exclude"}
            style={decision === "exclude" ? { background: "#b91c1c", borderColor: "#b91c1c", color: "#fff" } : undefined}
            onClick={() => decide("exclude")}
            title={decision === "exclude" ? "Excluded: click to undo" : onList ? "Exclude (also takes it off your reading list)" : "Exclude from the review"}
          >
            {decision === "exclude" ? "Excluded" : "Exclude"}
            {decision === "exclude" && <span aria-hidden="true"> ✓</span>}
          </button>
          <span className="pp-actions-hint" data-decision-status aria-live="polite">
            {decisionStatus(screeningChoice, screeningSync)}
            {onOpenScreening && (
              <>
                {" "}
                <button type="button" className="pp-linkish" onClick={onOpenScreening}>
                  Open Screening
                </button>
              </>
            )}
          </span>
        </div>
      )}
      {readingList && (
        <div className="pp-actions-row" role="group" aria-labelledby={`pp-act-read-${paper.id}`}>
          <span className="pp-actions-label" id={`pp-act-read-${paper.id}`}>
            Reading
          </span>
          <ReadingListButton
            mode={readingList.mode}
            onList={onList}
            onToggle={() => {
              if (!onList && !ensureIncluded()) return;
              readingList.toggle(paper.id);
            }}
          />
          <span className="pp-actions-hint">{onList ? "Projects:" : "Add with project:"}</span>
          <ProjectTagsEditor
            projects={readingList.byId.get(paper.id)?.projects ?? []}
            allProjects={readingList.allProjects}
            disabled={listBusy}
            showQuickAdd
            onAddTag={(tag) => {
              if (!ensureIncluded()) return;
              readingList.addProject(paper.id, tag);
            }}
            onRemoveTag={(tag) => readingList.removeProject(paper.id, tag)}
            addLabel="+ new"
          />
          {candidate && !onList && decision !== "include" && (
            <span className="pp-actions-hint">Adding it also includes it.</span>
          )}
        </div>
      )}
      {!paper.candidate && <FocusRequestRow key={paper.id} paper={paper} onOpenReader={onOpenReader} />}
    </div>
  );
};
