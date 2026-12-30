// The call back on the Read home page: one line while prompts are due, until "Not today".
import React, { useState } from "react";
import { aboutMinutes, count } from "../../utils/memoryText";
import { useMemory } from "../../utils/memoryStore";
import "./memory.css";

/** Holds the study day the line was put away on. */
const QUIET_KEY = "lit_memory_quiet_v1";

const readQuiet = (): string | null => {
  try {
    return localStorage.getItem(QUIET_KEY);
  } catch {
    return null;
  }
};

export const MemoryDueBar: React.FC<{ onReview: () => void }> = ({ onReview }) => {
  const { due, today } = useMemory();
  const [quiet, setQuiet] = useState(readQuiet);
  if (due.length === 0 || quiet === today) return null;
  return (
    <div className="mm-due" role="region" aria-label="Memory">
      <span className="mm-due-text">
        {count(due.length, "prompt")} to review, {aboutMinutes(due.length)}.
      </span>
      <button type="button" className="tab-btn active" onClick={onReview}>
        Review
      </button>
      <button
        type="button"
        className="tab-btn"
        onClick={() => {
          try {
            localStorage.setItem(QUIET_KEY, today);
          } catch {
            // No storage: it stays away until the page is loaded again.
          }
          setQuiet(today);
        }}
      >
        Not today
      </button>
    </div>
  );
};
