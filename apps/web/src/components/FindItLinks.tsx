import React from "react";
import { googleSearchUrl, formatSearchableRef, type PaperNode } from "../types";
import { buildLibraryDiscoveryUrl } from "../utils/viewerConfig";
import { useViewerConfig } from "../utils/useViewerConfig";
import { DiscoverEdIcon, DoiIcon, GoogleIcon } from "./ActionIcons";

export { sourceRank } from "../utils/sourceRank";

type Work = Pick<PaperNode, "title" | "authors" | "year" | "doi" | "zotero_item_key" | "zotero_status">;

/** "Open in Zotero" when the work is linked to a Zotero item. */
export const OpenInZoteroLink: React.FC<{ work: Work; label?: string }> = ({ work, label = "Open in Zotero" }) =>
  work.zotero_item_key ? (
    <a
      className="ext-link"
      href={`zotero://select/library/items/${work.zotero_item_key}`}
      title={work.zotero_status === "in_zotero_no_pdf" ? "Open in Zotero (no PDF attached)" : "Open in Zotero"}
      onClick={(e) => e.stopPropagation()}
      style={{ whiteSpace: "nowrap" }}
    >
      {label}
    </a>
  ) : null;

/**
 * Buttons for finding a work that is not in Zotero yet: library discovery (when configured), the DOI when
 * there is one, and a Google search only when the DOI is missing.
 */
export const FindItButtons: React.FC<{ work: Work }> = ({ work }) => {
  const viewerConfig = useViewerConfig();
  const discoveryUrl = buildLibraryDiscoveryUrl(work, viewerConfig);
  return (
    <div className="link-row" style={{ flexWrap: "nowrap" }} onClick={(e) => e.stopPropagation()}>
      {discoveryUrl && (
        <a
          className="ext-link icon-only"
          href={discoveryUrl}
          target="_blank"
          rel="noreferrer"
          style={{ color: "#041e42" }}
          title={`Search Library Discovery: ${work.title}`}
          aria-label="Search institutional library discovery"
        >
          <DiscoverEdIcon />
        </a>
      )}
    {work.doi ? (
      <a className="ext-link" href={`https://doi.org/${work.doi}`} target="_blank" rel="noreferrer" title={`https://doi.org/${work.doi}`}>
        <DoiIcon />
        DOI
      </a>
    ) : (
      <a
        className="ext-link icon-only"
        href={googleSearchUrl(work)}
        target="_blank"
        rel="noreferrer"
        title={`Google Search: ${formatSearchableRef(work)}`}
        aria-label="Search on Google"
      >
        <GoogleIcon />
      </a>
    )}
  </div>
  );
};

/** One cell: "Open in Zotero" when linked, otherwise the find-it buttons. */
export const ZoteroOrFindIt: React.FC<{ work: Work }> = ({ work }) =>
  work.zotero_item_key ? <OpenInZoteroLink work={work} /> : <FindItButtons work={work} />;
