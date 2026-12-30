// The Memory page: what there is to review today, the owner's highlights to write prompts from, and
// every prompt, by paper. A session (MemoryReview) is drawn in place of the page.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MEMORY_SESSION_SIZE } from "@lit-workbench/core/memory";
import type { PaperNode } from "../../types";
import { labelOf, paletteOf } from "../../utils/abstractHighlights";
import { aboutMinutes, count, dayLabel, nextDue, paperLabel, statusLabel, writtenToday } from "../../utils/memoryText";
import { useMemory } from "../../utils/memoryStore";
import type { Memory, MemoryHighlight, MemoryPrompt } from "../../utils/memoryTypes";
import { MemoryReview, ZoteroLink, forgetKeptSession } from "./MemoryReview";
import { useEntryPapers, type EntryPaper } from "./entryPapers";
import { DeleteAsk, Passage, QuestionToggle, SavedWhere, labelOfPrompt, openLabel, openPassage, type Nodes, type OpenPaper } from "./parts";
import "./memory.css";

export interface MemoryViewProps {
  nodes: ReadonlyMap<string, PaperNode>;
  review: boolean;
  onReview: (on: boolean) => void;
  onOpenPage: (paperId: string) => void;
  onOpenReader: (paperId: string, at?: number | null) => void;
}

const MemoryView: React.FC<MemoryViewProps> = ({ nodes, review, onReview, onOpenPage, onOpenReader }) => {
  const page = useRef<HTMLDivElement>(null);
  const highlights = useHighlights(!review);
  useEffect(() => {
    if (!review) forgetKeptSession();
    if (page.current) page.current.scrollTop = 0;
  }, [review]);
  const open = { onOpenPage, onOpenReader };
  return (
    <div className="mm-page" ref={page}>
      {review ? <MemoryReview nodes={nodes} onLeave={() => onReview(false)} {...open} /> : <Overview nodes={nodes} onReview={() => onReview(true)} highlights={highlights} {...open} />}
    </div>
  );
};
export default MemoryView;

// ---- The owner's highlights ----------------------------------------------------------------------

interface Highlights {
  state: "loading" | "failed" | "ok";
  list: readonly MemoryHighlight[];
  retry: () => void;
}

/** The owner's recent highlights, read once per visit, the first time the page itself is shown. */
function useHighlights(wanted: boolean): Highlights {
  const [got, setGot] = useState<Pick<Highlights, "state" | "list">>({ state: "loading", list: [] });
  const [attempt, setAttempt] = useState(0);
  const [on, setOn] = useState(wanted);
  if (wanted && !on) setOn(true);
  useEffect(() => {
    if (!on) return;
    const stop = new AbortController();
    setGot({ state: "loading", list: [] });
    void (async () => {
      try {
        const res = await fetch("/api/memory?highlights=1", { signal: stop.signal });
        const json = (res.headers.get("content-type") ?? "").includes("json");
        // A static export has no API: its answer is a missing page, or the site's own.
        const none = res.status === 404 || (res.ok && !json);
        if (!none && !res.ok) throw new Error(`${res.status}`);
        const body = none ? null : await res.json();
        if (!stop.signal.aborted) setGot({ state: "ok", list: Array.isArray(body?.highlights) ? body.highlights : [] });
      } catch {
        if (!stop.signal.aborted) setGot({ state: "failed", list: [] });
      }
    })();
    return () => stop.abort();
  }, [on, attempt]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { ...got, retry };
}

// ---- The page ------------------------------------------------------------------------------------

type PageProps = OpenPaper & { nodes: Nodes; highlights: Highlights; onReview: () => void };

const Overview: React.FC<PageProps> = ({ nodes, highlights, onReview, ...open }) => {
  const memory = useMemory();
  const { ready, prompts, saved } = memory;
  if (!ready)
    return (
      <div className="mm-col">
        <p className="mm-line" role="status">
          Loading your prompts...
        </p>
      </div>
    );
  const none = prompts.length === 0;
  // Nothing here and no answer from the database: that is not the same as having written nothing.
  if (none && memory.unread)
    return (
      <div className="mm-col">
        <p className="mm-line" role="alert">
          Your prompts could not be loaded.{" "}
          <button type="button" className="tab-btn" onClick={memory.retry}>
            Try again
          </button>
        </p>
      </div>
    );
  return (
    <div className="mm-col">
      {none ? (
        <section className="mm-today mm-first">
          <h2>Remember what you read</h2>
          <p>
            Turn a passage that matters into a question, in your own words, with your own answer. It comes back tomorrow, then after 5 days, 2 weeks, a month and so on, each time a little before you would have forgotten it. A few minutes a day keeps a paper's claims to hand when you write.
          </p>
          <p>Select words in any abstract or paper and choose Prompt. Or start from something you have already marked:</p>
          {(saved === "passcode" || saved === "error") && <SavedWhere memory={memory} />}
        </section>
      ) : (
        <Today memory={memory} onReview={onReview} />
      )}
      <Inbox memory={memory} nodes={nodes} highlights={highlights} onOpenPage={open.onOpenPage} />
      {!none && <AllPrompts memory={memory} nodes={nodes} {...open} />}
    </div>
  );
};

const Today: React.FC<{ memory: Memory; onReview: () => void }> = ({ memory, onReview }) => {
  const { prompts, due, today, stats } = memory;
  const fresh = prompts.filter((p) => writtenToday(p, today)).length;
  const next = nextDue(prompts, today);
  const papers = new Set(prompts.map((p) => p.paper_id)).size;
  return (
    <section className="mm-today" aria-label="Today">
      {due.length > 0 ? (
        <>
          <div className="mm-now">
            <h2 className="mm-big">{due.length} to review</h2>
            <span className="mm-muted">{aboutMinutes(due.length)}</span>
            <button type="button" className="tab-btn active" onClick={onReview}>
              Review
            </button>
          </div>
          {due.length > MEMORY_SESSION_SIZE && <p className="mm-muted">The {MEMORY_SESSION_SIZE} that have waited longest come first.</p>}
        </>
      ) : fresh > 0 ? (
        <>
          <h2>
            {count(fresh, "prompt")} written today. {fresh === 1 ? "It comes" : "They come"} up for the first time tomorrow.
          </h2>
          <div className="mm-row">
            <button type="button" className="tab-btn active" onClick={onReview}>
              {fresh === 1 ? "Try it now" : "Try them now"}
            </button>
          </div>
        </>
      ) : (
        <>
          <h2>Nothing to review today.</h2>
          {next && (
            <>
              <p className="mm-muted">
                Next: {next.count} {dayLabel(next.day, today)}.
              </p>
              <div className="mm-row">
                <button type="button" className="tab-btn" onClick={onReview}>
                  Review ahead
                </button>
              </div>
            </>
          )}
        </>
      )}
      <p className="mm-faint">
        {count(prompts.length, "prompt")} from {count(papers, "paper")}.
        {stats && stats.counted_30 > 0 && ` ${stats.remembered_30} of ${stats.counted_30} remembered in the last 30 days.`}
      </p>
      <SavedWhere memory={memory} />
    </section>
  );
};

// ---- Write from your highlights ------------------------------------------------------------------

const PAPERS = 5;
const PER_PAPER = 4;

const Inbox: React.FC<{ memory: Memory; nodes: Nodes; highlights: Highlights; onOpenPage: (id: string) => void }> = ({ memory, nodes, highlights, onOpenPage }) => {
  const [shown, setShown] = useState(PAPERS);
  const { state, retry } = highlights;
  const entries = useEntryPapers(highlights.list.map((h) => h.paper_id), nodes);
  // A mark made on a full text in a reading list is kept under the list's own id of the work.
  const list = useMemo(() => highlights.list.map((h) => ({ ...h, paper_id: entries.get(h.paper_id)?.paper_id ?? h.paper_id })), [highlights.list, entries]);
  // The list comes newest first, so the papers fall in the order of their newest highlight.
  const papers = useMemo(() => {
    const m = new Map<string, MemoryHighlight[]>();
    for (const h of list) m.set(h.paper_id, [...(m.get(h.paper_id) ?? []), h]);
    // Those with a comment first; the sort is stable, so each part stays newest first.
    return [...m].map(([id, all]) => ({ id, all: all.sort((a, b) => Number(Boolean(b.comment)) - Number(Boolean(a.comment))) }));
  }, [list]);
  return (
    <section className="mm-inbox" aria-label="Write from your highlights">
      <h2>Write from your highlights</h2>
      {state === "loading" && (
        <p className="mm-line" role="status">
          Loading your highlights...
        </p>
      )}
      {state === "failed" && (
        <p className="mm-line" role="alert">
          Your highlights could not be loaded.{" "}
          <button type="button" className="tab-btn" onClick={retry}>
            Try again
          </button>
        </p>
      )}
      {state === "ok" && papers.length === 0 && <p className="mm-line">Nothing marked yet. Select words in any abstract or paper and choose Prompt.</p>}
      {papers.slice(0, shown).map(({ id, all }) => (
        <InboxPaper key={id} id={id} entry={entries.get(id)} all={all} node={nodes.get(id)} memory={memory} onOpenPage={onOpenPage} />
      ))}
      {papers.length > shown && (
        <button type="button" className="tab-btn" onClick={() => setShown(shown + PAPERS)}>
          More papers
        </button>
      )}
    </section>
  );
};

const whereFrom = (h: MemoryHighlight): string => `${h.kind === "abstract" ? "Abstract" : h.kind === "zotero" ? "Zotero" : "Full text"}${h.page ? `, p. ${h.page}` : ""}`;

const InboxPaper: React.FC<{ id: string; all: readonly MemoryHighlight[]; entry?: EntryPaper; node: PaperNode | undefined; memory: Memory; onOpenPage: (id: string) => void }> = ({ id, all, entry, node, memory, onOpenPage }) => {
  const [whole, setWhole] = useState(false);
  const title = node?.title ?? entry?.paper_title ?? all[0]?.title;
  const prompts = memory.byPaper(id);
  const name = node ? paperLabel(node) : entry?.paper_label || title || id;
  const made = (h: MemoryHighlight) => prompts.filter((p) => p.source_kind === h.kind && p.source_ref === h.ref).length;
  return (
    <article className="mm-paper-card" aria-label={name}>
      <header className="mm-paper-head">
        <div className="mm-grow">
          <h3>{name}</h3>
          {title && title !== name && <p className="mm-title">{title}</p>}
        </div>
        <div className="mm-acts">
          {prompts.length > 0 && <span className="mm-faint">{count(prompts.length, "prompt")}</span>}
          {node && (
            <button type="button" className="mm-link" onClick={() => onOpenPage(id)}>
              Open the paper
            </button>
          )}
        </div>
      </header>
      <ul className="mm-list">
        {(whole ? all : all.slice(0, PER_PAPER)).map((h) => {
          const p = paletteOf(h.colour);
          const n = made(h);
          return (
            <li key={`${h.kind}:${h.ref}`} className="mm-item mm-high">
              <span className={`ah-swatch ah-${p.cls}`} role="img" aria-label={`${labelOf({ colour: p.cls })} highlight`} title={p.label}>
                {p.chip}
              </span>
              <div className="mm-grow">
                <Passage quote={h.quote} lines={3} />
                {h.comment && <p className="mm-comment">{h.comment}</p>}
                <div className="mm-acts">
                  <span className="mm-faint">{whereFrom(h)}</span>
                  <button
                    type="button"
                    className="tab-btn"
                    onClick={() => memory.compose({ kind: h.kind, paper_id: h.paper_id, ref: h.ref, quote: h.quote, page: h.page, ...(node ? {} : { paper_title: title }), ...(h.comment ? { note: h.comment } : {}) })}
                  >
                    Write a prompt
                  </button>
                  {n > 0 && <span className="mm-faint">{count(n, "prompt")}</span>}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
      {!whole && all.length > PER_PAPER && (
        <button type="button" className="mm-link" onClick={() => setWhole(true)}>
          Show all {all.length}
        </button>
      )}
    </article>
  );
};

// ---- Your prompts --------------------------------------------------------------------------------

const AllPrompts: React.FC<OpenPaper & { memory: Memory; nodes: Nodes }> = ({ memory, nodes, ...open }) => {
  const { prompts } = memory;
  const groups = useMemo(() => {
    const m = new Map<string, MemoryPrompt[]>();
    // The most recently written first, so the papers come out in the order of their newest prompt.
    for (const p of [...prompts].sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0))) m.set(p.paper_id, [...(m.get(p.paper_id) ?? []), p]);
    return [...m];
  }, [prompts]);
  return (
    <section className="mm-all" aria-label="Your prompts">
      <h2>Your prompts</h2>
      {groups.map(([id, list]) => (
        <details key={id}>
          <summary>
            {labelOfPrompt(list[0], nodes)} <span className="mm-n">{list.length}</span>
          </summary>
          <ul className="mm-list">
            {list.map((p) => (
              <PromptRow key={p.id} prompt={p} memory={memory} {...open} />
            ))}
          </ul>
        </details>
      ))}
    </section>
  );
};

const PromptRow: React.FC<OpenPaper & { prompt: MemoryPrompt; memory: Memory }> = ({ prompt: p, memory, ...open }) => {
  const [asking, setAsking] = useState(false);
  const row = useRef<HTMLLIElement>(null);
  const deleteBtn = useRef<HTMLButtonElement>(null);
  const kept = useRef(false);
  useEffect(() => {
    if (!asking && kept.current) deleteBtn.current?.focus();
    kept.current = false;
  }, [asking]);
  const paused = p.state === "paused";
  return (
    <li className="mm-item" ref={row}>
      <QuestionToggle prompt={p} />
      {asking ? (
        <DeleteAsk
          onDelete={() => {
            // The row goes, and the focus with it: the paper's own line takes it.
            row.current?.closest("details")?.querySelector("summary")?.focus();
            memory.remove(p.id);
          }}
          onKeep={() => {
            kept.current = true;
            setAsking(false);
          }}
        />
      ) : (
        <div className="mm-acts">
          <span className="mm-faint">{statusLabel(p, memory.today)}</span>
          <button type="button" className="mm-link" onClick={() => memory.edit(p.id)}>
            Edit
          </button>
          {p.state !== "draft" && (
            <button type="button" className="mm-link" onClick={() => memory.update(p.id, { state: paused ? "active" : "paused" })}>
              {paused ? "Resume" : "Pause"}
            </button>
          )}
          <button ref={deleteBtn} type="button" className="mm-link" onClick={() => setAsking(true)}>
            Delete
          </button>
          <button type="button" className="mm-link" onClick={() => openPassage(p, open)}>
            {openLabel(p)}
          </button>
          <ZoteroLink prompt={p} />
        </div>
      )}
    </li>
  );
};
