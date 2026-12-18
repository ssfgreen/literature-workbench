import React, { useState } from "react";
import type { PaperNode } from "../types";
import { buildLibraryDiscoveryUrl } from "../utils/viewerConfig";
import { useViewerConfig } from "../utils/useViewerConfig";
import { chapterSearchWork, coreChapters, hasGuide, shortCite } from "../utils/workGuide";
import { DiscoverEdIcon } from "./ActionIcons";

type Book = Pick<PaperNode, "id" | "title" | "authors" | "reading_guide">;

interface Props {
  work: Book;
  /** Opens a library work (a proxy that is already in the catalogue). */
  onOpenWork?: (id: string) => void;
  /** Whether a proxy id is in the catalogue: only those get an Open button. */
  inLibrary?: (id: string) => boolean;
  /** One line and a toggle, for table rows. */
  compact?: boolean;
  /** Under a heading of its own: leave out the "Reading guide" label. */
  titled?: boolean;
}

const DiscoverLink: React.FC<{ work: { title: string; authors: string[] }; label: string }> = ({ work, label }) => {
  const cfg = useViewerConfig();
  const url = buildLibraryDiscoveryUrl(work, cfg);
  if (!url) return null;
  return (
    <a className="ext-link" href={url} target="_blank" rel="noreferrer" title={`Search Library Discovery: ${work.title}`} onClick={(e) => e.stopPropagation()} style={{ color: "#041e42" }}>
      <DiscoverEdIcon size={12} /> {label}
    </a>
  );
};

const DoiLink: React.FC<{ doi: string; label?: string }> = ({ doi, label = "DOI" }) => (
  <a className="ext-link" href={`https://doi.org/${doi}`} target="_blank" rel="noreferrer" title={`https://doi.org/${doi}`} onClick={(e) => e.stopPropagation()}>
    {label}
  </a>
);

/**
 * How to read a book without reading all of it: the chapters to get (each with its own DOI where the
 * publisher has one, and a library search) and papers that can stand in for the book.
 */
export const ReadingGuide: React.FC<Props> = ({ work, onOpenWork, inLibrary, compact = false, titled = false }) => {
  const guide = work.reading_guide;
  const [open, setOpen] = useState(!compact);
  if (!hasGuide(guide)) return null;
  const chapters = guide.chapters ?? [];
  const proxies = guide.proxies ?? [];
  const core = coreChapters(guide);

  if (compact && !open) {
    return (
      <div className="reading-guide is-compact" onClick={(e) => e.stopPropagation()}>
        <button type="button" className="reading-guide-toggle" onClick={() => setOpen(true)} title="Show the chapters to get and the papers that can stand in for this book">
          <span className="reading-guide-kicker">Read</span> {guide.summary || core.map((c) => c.label).join(", ")}
          <span className="reading-guide-more"> ▸</span>
        </button>
      </div>
    );
  }

  return (
    <div className={`reading-guide ${compact ? "is-compact" : ""}`} onClick={(e) => e.stopPropagation()}>
      <div className="reading-guide-head">
        {!titled && <span className="reading-guide-kicker">Reading guide</span>}
        {guide.provenance === "agent_draft" && (
          <span className="badge reading-guide-draft" title="Drafted by an agent from the table of contents. Check before relying on it.">
            draft
          </span>
        )}
        {compact && (
          <button type="button" className="reading-guide-toggle" onClick={() => setOpen(false)} aria-label="Hide the reading guide">
            ▾
          </button>
        )}
      </div>
      {guide.summary && <p className="reading-guide-summary">{guide.summary}</p>}
      {chapters.length > 0 && (
        <>
          <div className="reading-guide-sub">Chapters to get</div>
          <ol className="reading-guide-list">
            {chapters.map((c) => (
              <li key={`${c.label}-${c.title}`} className={c.priority === "optional" ? "is-optional" : undefined}>
                <div>
                  <strong>{c.label}</strong> {c.title}
                  {c.pages && <span className="reading-guide-faint"> · pp. {c.pages}</span>}
                  {c.priority === "optional" && <span className="reading-guide-faint"> · optional</span>}
                </div>
                <div className="reading-guide-why">{c.why}</div>
                <div className="link-row">
                  {c.doi && <DoiLink doi={c.doi} label="Chapter DOI" />}
                  <DiscoverLink work={chapterSearchWork(c, work)} label="DiscoverEd" />
                </div>
              </li>
            ))}
          </ol>
        </>
      )}
      {proxies.length > 0 && (
        <>
          <div className="reading-guide-sub">{chapters.length > 0 ? "Or read instead" : "Papers to read instead"}</div>
          <ul className="reading-guide-list">
            {proxies.map((p) => (
              <li key={p.doi ?? p.title}>
                <div>
                  <strong>{shortCite(p)}</strong> {p.title}
                  {p.venue && <span className="reading-guide-faint"> · {p.venue}</span>}
                </div>
                <div className="reading-guide-why">{p.why}</div>
                <div className="link-row">
                  {p.item_id && onOpenWork && (!inLibrary || inLibrary(p.item_id)) && (
                    <button type="button" className="ext-link" onClick={() => onOpenWork(p.item_id!)} title="Open it in the library">
                      In library
                    </button>
                  )}
                  {p.doi && <DoiLink doi={p.doi} />}
                  {!p.doi && p.url && (
                    <a className="ext-link" href={p.url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
                      Link
                    </a>
                  )}
                  <DiscoverLink work={{ title: p.title, authors: p.authors }} label="DiscoverEd" />
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
};
