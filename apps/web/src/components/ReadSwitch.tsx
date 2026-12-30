import React from "react";
import { useMemoryDueCount } from "../utils/memoryStore";
import type { TabKey } from "../utils/urlRouter";

/**
 * The Read section's four places: the reading lists (List), the Zotero highlights, the critical
 * reading lessons, and the owner's own prompts (Memory) with how many are due. At the top of the sidebar
 * beside the reading list, and above the page elsewhere.
 */
export const ReadSwitch: React.FC<{ tab: TabKey; onTab: (t: TabKey) => void }> = ({ tab, onTab }) => {
  const due = useMemoryDueCount();
  return (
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
      <button
        type="button"
        className={tab === "memory" ? "active" : ""}
        aria-pressed={tab === "memory"}
        aria-label={due > 0 ? `Memory, ${due} to review` : undefined}
        onClick={() => onTab("memory")}
        title="Prompts from your reading, and today's review"
      >
        Memory
        {due > 0 && <span className="mm-count">{due}</span>}
      </button>
    </div>
  );
};
