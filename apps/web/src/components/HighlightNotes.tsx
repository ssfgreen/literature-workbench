// The Highlights section at the end of a paper's note: the owner's highlights that carry a comment,
// grouped by type, each a link back to its passage. Read only here: a comment is changed where the
// highlight is, and this follows. Nothing is shown while there are none (utils/highlightNotes.ts).
import React, { useMemo, useRef, useState } from "react";
import { useAbstractHighlights } from "../utils/abstractHighlightStore";
import { highlightUrl, notedGroups, notedMarkdown, placeOf, type NotedHighlight } from "../utils/highlightNotes";
import { usePaperMarks } from "../utils/paperMarks";
import "./highlightNotes.css";

interface Props {
  /** The id the full text's highlights are kept under: the paper's, or a project's entry. */
  work: string;
  /** The catalogue's id of the paper, for its abstract's highlights and for links; none when it is not in the catalogue. */
  paperId?: string | null;
  /** Show the passage. */
  onOpen: (h: NotedHighlight) => void;
  /** Start as one line to open (focus mode on a phone), and close again on going to a passage. */
  folded?: boolean;
  /** On a page by itself, without a note around it: in a box of its own. */
  alone?: boolean;
}

const NONE: never[] = [];

export const HighlightNotes: React.FC<Props> = ({ work, paperId, onOpen, folded, alone }) => {
  const abstract = useAbstractHighlights();
  const own = paperId ? abstract?.forPaper(paperId) : undefined;
  const text = usePaperMarks(work).marks;
  const groups = useMemo(() => notedGroups(own ?? NONE, text), [own, text]);
  const box = useRef<HTMLDetailsElement>(null);
  const [copied, setCopied] = useState<"yes" | "no" | null>(null);
  if (!groups.length) return null;

  const urlOf = (h: NotedHighlight) => (paperId ? highlightUrl(`${window.location.origin}${window.location.pathname}`, paperId, h) : null);
  const copy = () => {
    if (!navigator.clipboard) return setCopied("no");
    void navigator.clipboard.writeText(notedMarkdown(groups, urlOf)).then(
      () => setCopied("yes"),
      () => setCopied("no")
    );
  };
  const open = (e: React.MouseEvent, h: NotedHighlight) => {
    // A new tab or window is the browser's to open.
    if (paperId && (e.metaKey || e.ctrlKey || e.shiftKey)) return;
    e.preventDefault();
    if (folded && box.current) box.current.open = false;
    onOpen(h);
  };

  return (
    <details className={`hn ${alone ? "hn-alone" : ""}`} ref={box} open={!folded}>
      <summary>
        <h3>Highlights</h3>
        <span className="hn-count">{groups.reduce((n, g) => n + g.items.length, 0)}</span>
      </summary>
      {groups.map((g) => (
        <section key={g.cls} className={`hn-group ah-${g.cls}`} aria-label={g.label}>
          <h4>{g.label}</h4>
          {g.items.map((h) => (
            <div key={h.id} className="hn-item">
              <blockquote>
                <a href={urlOf(h) ?? "#"} onClick={(e) => open(e, h)} title="Go to this passage">
                  {h.quote} <span className="hn-place">{placeOf(h)}</span>
                </a>
              </blockquote>
              <ul>
                <li>{h.comment}</li>
              </ul>
            </div>
          ))}
        </section>
      ))}
      <button type="button" className="proj-linkbtn" onClick={copy}>
        Copy as Markdown
      </button>
      {copied && (
        <span className="hn-count" role="status">
          {copied === "yes" ? " Copied." : " Could not copy."}
        </span>
      )}
    </details>
  );
};
