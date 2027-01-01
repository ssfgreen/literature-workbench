// The pieces the Memory page, the session, the composer and the per-paper list share.
import { doiOfCitedWork, isCitedWorkId } from "@lit-workbench/core/citedWork";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PaperNode } from "../../types";
import { readableQuote } from "../../utils/deskLayout";
import type { Memory, MemoryPrompt } from "../../utils/memoryTypes";
import { paperLabel, passageTarget } from "../../utils/memoryText";
import "./memory.css";

export type Nodes = ReadonlyMap<string, PaperNode>;
export interface OpenPaper {
  onOpenPage: (paperId: string) => void;
  onOpenReader: (paperId: string, at?: number | null) => void;
}

/** A paper's short name: the copy kept with the prompt, else the graph's, else its id. */
export const labelOfPrompt = (p: MemoryPrompt, nodes?: Nodes): string => {
  const node = nodes?.get(p.paper_id);
  return p.paper_label || (node ? paperLabel(node) : "") || p.paper_title || p.paper_id;
};

/** The mark of the authors' own words, as in the Feed. */
export const VoiceIcon: React.FC = () => (
  <span className="mm-voice" role="img" aria-label="The authors' words" title="The authors' words">
    <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M10 8H7a1.5 1.5 0 0 0-1.5 1.5V12H9v1.5A2.5 2.5 0 0 1 6.5 16" />
      <path d="M18.5 8h-3A1.5 1.5 0 0 0 14 9.5V12h3.5v1.5A2.5 2.5 0 0 1 15 16" />
    </svg>
  </span>
);

/** A quotation in the authors' voice, clamped to a few lines with a way to the rest when it is longer. */
export const Passage: React.FC<{ quote: string; lines: number; card?: boolean }> = ({ quote, lines, card = false }) => {
  const [whole, setWhole] = useState(false);
  const [clipped, setClipped] = useState(false);
  const ref = useRef<HTMLQuoteElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || whole) return;
    const measure = () => setClipped(el.scrollHeight > el.clientHeight + 2);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [quote, lines, whole]);
  return (
    <div className="mm-passage">
      <blockquote ref={ref} className={`mm-quote ${whole ? "" : "mm-clamp"}`} style={{ "--mm-lines": lines } as React.CSSProperties}>
        <VoiceIcon />
        {/* An idea card's quotation is kept as it stands in the paper's Markdown. */}
        {card ? readableQuote(quote) : quote}
      </blockquote>
      {(clipped || whole) && (
        <button type="button" className="mm-link" aria-expanded={whole} onClick={() => setWhole(!whole)}>
          {whole ? "Show less" : "Show all"}
        </button>
      )}
    </div>
  );
};

/** Goes to the best place the workbench has for a prompt's passage. */
export function openPassage(p: MemoryPrompt, { onOpenPage, onOpenReader }: OpenPaper): void {
  // A cited paper that is not in the library has no page here.
  if (isCitedWorkId(p.paper_id)) {
    const doi = doiOfCitedWork(p.paper_id);
    window.open(doi ? `https://doi.org/${doi}` : `https://scholar.google.com/scholar?q=${encodeURIComponent(p.paper_title || p.quote.slice(0, 200))}`, "_blank", "noopener");
    return;
  }
  const to = passageTarget(p);
  if (to.reader) onOpenReader(p.paper_id, to.at);
  else onOpenPage(p.paper_id);
}

/** The words of the way back: a prompt about the paper as a whole has no passage. */
export const openLabel = (p: MemoryPrompt): string => (p.source_kind === "paper" || isCitedWorkId(p.paper_id) ? "Open the paper" : "Open the passage");

/** Where the prompts are kept, when that is anywhere but the database, and the passcode when it is wanted. */
export const SavedWhere: React.FC<{ memory: Pick<Memory, "saved" | "problem" | "submitPasscode"> }> = ({ memory }) => {
  const [code, setCode] = useState("");
  if (memory.saved === "passcode")
    return (
      <form
        className="mm-passcode"
        onSubmit={(e) => {
          e.preventDefault();
          if (code.trim()) memory.submitPasscode(code.trim());
          setCode("");
        }}
      >
        <span>Kept in this browser until the sync passcode is entered.</span>
        <input type="password" aria-label="Sync passcode" value={code} onChange={(e) => setCode(e.target.value)} placeholder="Passcode" autoComplete="current-password" />
        <button type="submit" className="tab-btn">
          Save
        </button>
      </form>
    );
  if (memory.saved === "error") return <p className="mm-faint">Kept in this browser: {memory.problem ? `a change was not accepted. ${memory.problem}` : "the database could not be reached."}</p>;
  if (memory.saved === "browser") return <p className="mm-faint">Kept in this browser only.</p>;
  return null;
};

/** Asks in place before a prompt is deleted. Keep has the focus, so a stray Enter deletes nothing. */
export const DeleteAsk: React.FC<{ onDelete: () => void; onKeep: () => void }> = ({ onDelete, onKeep }) => {
  const keep = useRef<HTMLButtonElement>(null);
  useEffect(() => keep.current?.focus(), []);
  return (
    <div className="mm-ask" role="group" aria-label="Delete this prompt for good?">
      <span>Delete this prompt for good?</span>
      <button type="button" className="tab-btn mm-danger" onClick={onDelete}>
        Delete
      </button>
      <button ref={keep} type="button" className="tab-btn" onClick={onKeep}>
        Keep
      </button>
    </div>
  );
};

/** A question that shows or hides its answer. */
export const QuestionToggle: React.FC<{ prompt: MemoryPrompt }> = ({ prompt }) => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="mm-q" aria-expanded={open} onClick={() => setOpen(!open)}>
        {prompt.question}
      </button>
      {open && <p className="mm-a">{prompt.answer}</p>}
    </>
  );
};
