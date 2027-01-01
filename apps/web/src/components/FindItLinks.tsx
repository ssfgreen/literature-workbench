import React from "react";
import { googleSearchUrl, formatSearchableRef, type PaperNode } from "../types";
import { buildLibraryDiscoveryUrl } from "../utils/viewerConfig";
import { useViewerConfig } from "../utils/useViewerConfig";
import { zoteroSelectUrl } from "../utils/zoteroLink";
import { DiscoverEdIcon, DoiIcon, GoogleIcon, ZoteroIcon } from "./ActionIcons";

export { sourceRank } from "../utils/sourceRank";

type Work = Pick<PaperNode, "title" | "authors" | "year" | "doi" | "zotero_item_key" | "zotero_status">;

/** "Open in Zotero" when the work is linked to a Zotero item. compact shows only an icon, named on hover. */
export const OpenInZoteroLink: React.FC<{ work: Work; label?: string; compact?: boolean }> = ({
  work,
  label = "Open in Zotero",
  compact = false,
}) => {
  const href = zoteroSelectUrl(work.zotero_item_key);
  if (!href) return null;
  const title = work.zotero_status === "in_zotero_no_pdf" ? "Open in Zotero (no PDF attached)" : "Open in Zotero";
  return (
    <a
      className={`ext-link${compact ? " icon-only" : ""}`}
      href={href}
      title={title}
      aria-label={compact ? title : undefined}
      onClick={(e) => e.stopPropagation()}
      style={{ whiteSpace: "nowrap" }}
    >
      {compact ? <ZoteroIcon /> : label}
    </a>
  );
};

/**
 * Buttons for finding a work that is not in Zotero yet: library discovery (when configured), the DOI when
 * there is one, and a Google search only when the DOI is missing. all: each of them, named, Google too.
 */
export const FindItButtons: React.FC<{ work: Work; compact?: boolean; all?: boolean }> = ({ work, compact = false, all = false }) => {
  const viewerConfig = useViewerConfig();
  const discoveryUrl = buildLibraryDiscoveryUrl(work, viewerConfig);
  return (
    <div className="link-row" style={{ flexWrap: "nowrap" }} onClick={(e) => e.stopPropagation()}>
      {discoveryUrl && (
        <a
          className={`ext-link${all ? "" : " icon-only"}`}
          href={discoveryUrl}
          target="_blank"
          rel="noreferrer"
          style={{ color: "#041e42" }}
          title={`Search Library Discovery: ${work.title}`}
          aria-label="Search institutional library discovery"
        >
          <DiscoverEdIcon />
          {all && "DiscoverEd"}
        </a>
      )}
    {work.doi ? (
      <a
        className={`ext-link${compact ? " icon-only" : ""}`}
        href={`https://doi.org/${work.doi}`}
        target="_blank"
        rel="noreferrer"
        title={`Open the DOI: https://doi.org/${work.doi}`}
        aria-label={compact ? "Open the DOI" : undefined}
      >
        <DoiIcon />
        {!compact && "DOI"}
      </a>
    ) : null}
    {(all || !work.doi) && (
      <a
        className={`ext-link${all ? "" : " icon-only"}`}
        href={googleSearchUrl(work)}
        target="_blank"
        rel="noreferrer"
        title={`Google Search: ${formatSearchableRef(work)}`}
        aria-label="Search on Google"
      >
        <GoogleIcon />
        {all && "Google"}
      </a>
    )}
  </div>
  );
};

/** One cell: "Open in Zotero" when linked, otherwise the find-it buttons. compact: the Zotero link as an icon. */
export const ZoteroOrFindIt: React.FC<{ work: Work; compact?: boolean }> = ({ work, compact }) =>
  work.zotero_item_key ? <OpenInZoteroLink work={work} compact={compact} /> : <FindItButtons work={work} compact={compact} />;
