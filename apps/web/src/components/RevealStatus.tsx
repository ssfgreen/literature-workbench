import React, { useEffect, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { onReveal, revealState } from "../utils/revealMark";
import "./highlightNotes.css";

/** Says that the passage a note's highlight leads to is still being looked for, or is not there. Mounted once, in App. */
export const RevealStatus: React.FC = () => {
  const at = useSyncExternalStore(onReveal, revealState);
  const looking = at?.state === "looking";
  // Most are found at once: nothing is said about those.
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (!looking) return;
    const t = window.setTimeout(() => setSlow(true), 700);
    return () => window.clearTimeout(t);
  }, [looking, at?.id]);
  return createPortal(
    <div className="reveal-status" role="status">
      {at?.state === "missing" ? "This passage was not found in the text shown here." : looking && slow ? "Finding the passage..." : null}
    </div>,
    document.body
  );
};
