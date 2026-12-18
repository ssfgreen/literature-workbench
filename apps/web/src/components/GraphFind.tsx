import React, { useEffect, useId, useRef, useState } from "react";
import type { FindSuggestion } from "../utils/graphFind";

interface Props {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  suggestions: FindSuggestion[];
  /** how many works or authors the search lights up on the graph; null for no search */
  matchCount: number | null;
  matchNoun: string;
  onPick: (s: FindSuggestion) => void;
  className?: string;
}

const clip = (t: string, n = 80) => (t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t);
const authorLine = (authors: string[]) => (authors.length > 2 ? `${authors[0]} et al.` : authors.join(", "));

/**
 * The graph's search box. Typing lights up the matching works or authors on the graph; the list under it
 * names the best matching authors and works, and picking one selects it and brings it into view.
 */
export const GraphFind: React.FC<Props> = ({ value, onChange, placeholder, suggestions, matchCount, matchNoun, onPick, className = "" }) => {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const listId = useId();

  useEffect(() => setActive(-1), [value]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);

  const show = open && value.trim().length >= 2;
  const pick = (s: FindSuggestion) => {
    onPick(s);
    setOpen(false);
  };
  const firstPaper = suggestions.findIndex((s) => s.kind === "paper");

  return (
    <span ref={wrapRef} className={`fs-searchbox gf ${className}`}>
      <input
        className="search-input"
        placeholder={placeholder}
        aria-label="Find on the graph"
        role="combobox"
        aria-expanded={show && suggestions.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={show && active >= 0 ? `${listId}-${active}` : undefined}
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            if (show) {
              e.stopPropagation();
              setOpen(false);
            } else if (value) {
              e.stopPropagation();
              onChange("");
            }
          } else if (e.key === "ArrowDown" && suggestions.length) {
            e.preventDefault();
            setOpen(true);
            setActive((i) => (i + 1) % suggestions.length);
          } else if (e.key === "ArrowUp" && suggestions.length) {
            e.preventDefault();
            setActive((i) => (i <= 0 ? suggestions.length - 1 : i - 1));
          } else if (e.key === "Enter" && show && suggestions.length) {
            e.preventDefault();
            pick(suggestions[Math.max(0, active)]);
          }
        }}
      />
      {matchCount !== null && (
        <span className={`gf-count ${matchCount === 0 ? "none" : ""}`} aria-live="polite">
          {matchCount === 0 ? "No matches" : `${matchCount.toLocaleString("en-GB")} ${matchNoun}${matchCount === 1 ? "" : "s"}`}
        </span>
      )}
      {value && (
        <button type="button" className="fs-searchbox-clear" onClick={() => onChange("")} aria-label="Clear the search" title="Clear the search">
          ×
        </button>
      )}
      {show && suggestions.length > 0 && (
        <ul className="gf-list" id={listId} role="listbox" aria-label="Matching authors and works">
          {suggestions.map((s, i) => (
            <React.Fragment key={s.kind + s.id}>
              {i === 0 && s.kind === "author" && <li className="gf-head" role="presentation">Authors</li>}
              {i === firstPaper && <li className="gf-head" role="presentation">Works</li>}
              <li
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === active}
                className={`gf-item ${i === active ? "active" : ""}`}
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => pick(s)}
                onPointerEnter={() => setActive(i)}
              >
                {s.kind === "author" ? (
                  <>
                    <span className="gf-title">{s.name}</span>
                    <span className="gf-meta">
                      {s.works.toLocaleString("en-GB")} {s.works === 1 ? "work" : "works"}
                    </span>
                  </>
                ) : (
                  <>
                    <span className="gf-title">{clip(s.title)}</span>
                    <span className="gf-meta">
                      {authorLine(s.authors)} ({s.year ?? "n.d."})
                    </span>
                  </>
                )}
              </li>
            </React.Fragment>
          ))}
        </ul>
      )}
    </span>
  );
};
