import React from "react";
import type { TabKey } from "../utils/urlRouter";

/**
 * The Read section's three places: the reading lists (List), the Zotero highlights, and the critical
 * reading lessons. At the top of the sidebar beside the reading list, and above the page elsewhere.
 */
export const ReadSwitch: React.FC<{ tab: TabKey; onTab: (t: TabKey) => void }> = ({ tab, onTab }) => (
  <div className="read-switch-pills" role="group" aria-label="Read">
    <button type="button" className={tab === "reading" ? "active" : ""} aria-pressed={tab === "reading"} onClick={() => onTab("reading")} title="The reading list and its projects">
      List
    </button>
    <button type="button" className={tab === "highlights" ? "active" : ""} aria-pressed={tab === "highlights"} onClick={() => onTab("highlights")} title="Your Zotero highlights and notes">
      Highlights
    </button>
    <button type="button" className={tab === "learn" ? "active" : ""} aria-pressed={tab === "learn"} onClick={() => onTab("learn")} title="Practise reading a paper critically, step by step">
      Learn
    </button>
  </div>
);
