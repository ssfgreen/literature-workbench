// The Feed view of a project, in two parts: the owner's own highlights and notes (OwnFeed.tsx), which it
// opens on, and the rest of this file: the project's idea cards as one column to scroll, each in a shape that suits
// its quotation, with some brought together as a pair or a thread on one keyword.
//
// Three voices are on a card and each is marked with its own small icon: the authors' words (the
// verbatim quotation, in the serif face), the agent's summary (the card's `idea` line, an
// agent_draft reading aid) and the owner's own comment. The owner's like, save and comment are the
// only things written, into the same state the Desk keeps (useDesk); the cards are never changed.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { buildDeskCards, readableQuote } from "../../utils/deskLayout";
import { MAX_COMMENT, loadCardDetail, useDesk, type Desk, type DeskStateMap, type IdeaCardDetail } from "../../utils/deskStore";
import {
  buildFeed, feedCards, feedCounts, filterFeed, foldAt, itemHas, memberIds, shortAuthors,
  type FeedCard, type FeedGroup, type FeedItem, type FeedSingle, type FeedTab,
} from "../../utils/feedModel";
import { composePrompt } from "../../utils/memoryStore";
import type { ProjectCtx } from "./ctx";
import type { HeaderSlotProps } from "./ProjectHeader";
import { OwnFeed } from "./OwnFeed";
import { Svg } from "./feedParts";
import "./feed.css";

/** The header row shows nothing of the feed's own: its tabs sit above the column. */
export const FeedHeaderSlot: React.FC<HeaderSlotProps> = () => null;

/** How many items are drawn at first, and how many more each time the end comes into view. */
const PAGE = 12;

type Voice = "author" | "agent" | "you";
const VOICE_LABEL: Record<Voice, string> = { author: "The authors' words", agent: "AI summary (agent draft)", you: "Your comment" };

/** The small mark at the start of a block of text that says whose words they are. */
const VoiceIcon: React.FC<{ voice: Voice }> = ({ voice }) => (
  <span className={`fd-voice fd-voice-${voice}`} role="img" aria-label={VOICE_LABEL[voice]} title={VOICE_LABEL[voice]}>
    <Svg size={15}>
      {voice === "author" && (
        <>
          <path d="M10 8H7a1.5 1.5 0 0 0-1.5 1.5V12H9v1.5A2.5 2.5 0 0 1 6.5 16" />
          <path d="M18.5 8h-3A1.5 1.5 0 0 0 14 9.5V12h3.5v1.5A2.5 2.5 0 0 1 15 16" />
        </>
      )}
      {voice === "agent" && (
        <>
          <path d="M12 4.5l1.7 5.3 5.3 1.7-5.3 1.7L12 18.5l-1.7-5.3L5 11.5l5.3-1.7z" />
          <path d="M18.5 4v3" />
          <path d="M17 5.5h3" />
        </>
      )}
      {voice === "you" && <path d="M5 19l1-4L16.5 4.5l3 3L9 18z" />}
    </Svg>
  </span>
);

const todayKey = (): string => {
  const d = new Date();
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
};

/** Which feed is open, kept while the page lives so that coming back from a paper finds it again. Mine to begin with. */
let openFeed: "mine" | "ideas" = "mine";

export const FeedView: React.FC<{ ctx: ProjectCtx }> = ({ ctx }) => {
  const [which, setWhich] = useState(openFeed);
  const choose = (to: typeof which) => {
    openFeed = to;
    setWhich(to);
  };
  return (
    <div className="fd-root">
      <div className="fd-col">
        <div className="fd-which" role="group" aria-label="Which feed">
          <button type="button" aria-pressed={which === "mine"} onClick={() => choose("mine")}>
            My highlights
          </button>
          <button type="button" aria-pressed={which === "ideas"} onClick={() => choose("ideas")}>
            Idea cards
          </button>
        </div>
        {which === "mine" ? <OwnFeed key={`${ctx.seed.id}|${ctx.section ?? ""}`} ctx={ctx} /> : <IdeasFeed ctx={ctx} />}
      </div>
    </div>
  );
};

/** The project's idea cards: an agent's pick of passages, with what the owner liked, saved and wrote on them. */
const IdeasFeed: React.FC<{ ctx: ProjectCtx }> = ({ ctx }) => {
  const { seed, links } = ctx;
  const project = seed.notes_from ?? seed.id;
  const desk = useDesk(project);
  const [tab, setTab] = useState<FeedTab>("all");
  const [keyword, setKeyword] = useState<string | null>(null);
  const [shown, setShown] = useState(PAGE);
  // The order leans on what the owner liked and saved. It is worked out from their state as it was
  // when the feed opened, so that a like does not shuffle the cards under the pointer.
  const [basis, setBasis] = useState<{ project: string; state: DeskStateMap } | null>(null);
  useEffect(() => {
    if (desk.status === "ready" && basis?.project !== project) setBasis({ project, state: desk.state });
  }, [desk.status, desk.state, project, basis]);

  const labels = useMemo(() => new Map((desk.set?.vocabulary ?? []).map((t) => [t.id, t.label])), [desk.set]);
  const cards = useMemo(() => {
    const all = buildDeskCards(seed, links, desk.cards);
    const scoped = ctx.section ? all.filter((c) => c.entry.theme === ctx.section) : all;
    return feedCards(scoped, basis?.project === project ? basis.state : {});
  }, [seed, links, desk.cards, ctx.section, basis, project]);
  const readDepth = useMemo(() => {
    const m = new Map<string, string>();
    for (const c of cards) {
      const depth = ctx.nodes.get(c.paperId)?.read_depth;
      if (depth) m.set(c.paperId, depth);
    }
    return m;
  }, [cards, ctx.nodes]);
  const feed = useMemo(
    () => buildFeed(cards, basis?.project === project ? basis.state : {}, { seed: `${project}:${todayKey()}`, readDepth, keyword }),
    [cards, basis, project, readDepth, keyword]
  );
  const items = useMemo(() => filterFeed(feed, desk.state, tab), [feed, desk.state, tab]);
  const counts = useMemo(() => feedCounts(cards, desk.state), [cards, desk.state]);

  useEffect(() => setShown(PAGE), [tab, keyword, project, ctx.section]);
  const ready = desk.status === "ready" && basis?.project === project;
  const more = useRef<HTMLDivElement>(null);
  const hasMore = ready && shown < items.length;
  useEffect(() => {
    const el = more.current;
    if (!el || !hasMore || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setShown((n) => n + PAGE), { rootMargin: "600px" });
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, shown]);

  return (
    <>
        <div className="fd-top">
          <div className="fd-tabs" role="group" aria-label="Which ideas">
            {(
              [
                ["all", "For you", null],
                ["saved", "Saved", counts.saved],
                ["liked", "Liked", counts.liked],
              ] as const
            ).map(([id, label, n]) => (
              <button key={id} type="button" className="fd-tab" aria-pressed={tab === id} onClick={() => setTab(id)}>
                {label}
                {n !== null && <span className="fd-tab-n">{n}</span>}
              </button>
            ))}
          </div>
          <div className="fd-legend" aria-label="Whose words">
            {(["author", "agent", "you"] as const).map((v) => (
              <span key={v}>
                <VoiceIcon voice={v} />
                {VOICE_LABEL[v]}
              </span>
            ))}
          </div>
        </div>
        {keyword && (
          <p className="fd-line">
            Only ideas on <strong>{labels.get(keyword) ?? keyword}</strong>.{" "}
            <button type="button" className="fd-link" onClick={() => setKeyword(null)}>
              Show every idea
            </button>
          </p>
        )}
        <FeedNotices desk={desk} ready={ready} cardCount={cards.length} />
        {ready && cards.length > 0 && items.length === 0 && (
          <p className="fd-empty">{tab === "all" ? "No ideas here." : `Nothing ${tab} yet. ${tab === "saved" ? "Save" : "Like"} an idea in For you and it shows up here.`}</p>
        )}
        {ready &&
          items.slice(0, shown).map((item) => <FeedCardView key={item.id} ctx={ctx} desk={desk} project={project} item={item} labels={labels} keyword={keyword} onKeyword={setKeyword} />)}
        {ready && hasMore && (
          <div ref={more} className="fd-more">
            <button type="button" className="tab-btn" onClick={() => setShown((n) => n + PAGE)}>
              Show more ideas
            </button>
          </div>
        )}
        {ready && !hasMore && items.length > 0 && tab === "all" && (
          <p className="fd-end">
            That is all {cards.length} {cards.length === 1 ? "idea" : "ideas"} for today. The order changes each day.
          </p>
        )}
    </>
  );
};

/** The quiet lines above the cards: loading, no cards, a failed load, where likes and comments are kept. */
const FeedNotices: React.FC<{ desk: Desk; ready: boolean; cardCount: number }> = ({ desk, ready, cardCount }) => {
  const [passcode, setPasscode] = useState("");
  return (
    <>
      {desk.status === "loading" && (
        <p className="fd-line" role="status">
          Loading the idea cards...
        </p>
      )}
      {desk.status === "error" && (
        <p className="fd-line fd-line-bad" role="alert">
          The idea cards could not be loaded.{" "}
          <button type="button" className="tab-btn" onClick={desk.retry}>
            Try again
          </button>
        </p>
      )}
      {ready && cardCount === 0 && (
        <p className="fd-line">
          No idea cards for this list yet. Cards are added with <code>lit cards put</code>.
        </p>
      )}
      {desk.saved === "passcode" && (
        <form
          className="fd-line fd-line-bad fd-passcode"
          role="alert"
          onSubmit={(e) => {
            e.preventDefault();
            if (passcode.trim()) {
              desk.submitPasscode(passcode.trim());
              setPasscode("");
            }
          }}
        >
          <span>Enter the sync passcode to save your likes, saves and comments. They are kept in this browser meanwhile.</span>
          <input className="search-input" type="password" aria-label="Sync passcode" placeholder="Passcode" value={passcode} onChange={(e) => setPasscode(e.target.value)} />
          <button className="tab-btn" type="submit">
            Save
          </button>
        </form>
      )}
      {desk.saved === "error" && (
        <p className="fd-line fd-line-bad" role="status">
          Your likes, saves and comments could not be saved to the database. They are kept in this browser and sent with your next change.
        </p>
      )}
    </>
  );
};

interface CardProps {
  ctx: ProjectCtx;
  desk: Desk;
  project: string;
  item: FeedItem;
  labels: ReadonlyMap<string, string>;
  keyword: string | null;
  onKeyword: (id: string | null) => void;
}

const sourceLine = (c: FeedCard): string => `${shortAuthors(c.entry.authors)} · ${c.entry.year}`;

/** A quotation in the authors' voice. `fold`: show a long passage up to a sentence end, with a way to the rest. */
const Quote: React.FC<{ card: FeedCard; className: string; marks?: boolean; fold?: boolean }> = ({ card, className, marks = true, fold = false }) => {
  const [whole, setWhole] = useState(false);
  const quote = readableQuote(card.idea.quote);
  const cut = fold && !whole ? foldAt(quote) : quote.length;
  return (
    <blockquote className={`fd-quote ${className}`}>
      <VoiceIcon voice="author" />
      {marks && "\u201c"}
      {quote.slice(0, cut)}
      {cut < quote.length ? "\u2026" : marks ? "\u201d" : ""}
      {fold && cut < quote.length && (
        <>
          {" "}
          <button type="button" className="fd-link" onClick={() => setWhole(true)}>
            Read the whole passage
          </button>
        </>
      )}
    </blockquote>
  );
};

const Idea: React.FC<{ text: string; className?: string }> = ({ text, className = "" }) =>
  text.trim() ? (
    <p className={`fd-idea ${className}`}>
      <VoiceIcon voice="agent" />
      {text}
    </p>
  ) : null;

const SingleBody: React.FC<{ item: FeedSingle }> = ({ item }) => {
  const { card, shape } = item;
  if (shape === "quote") return <Quote card={card} className="fd-quote-big" marks={false} />;
  if (shape === "number")
    return (
      <>
        <div className="fd-number">
          <div className="fd-number-n">{item.number}</div>
          <Idea text={card.idea.idea} />
        </div>
        <Quote card={card} className="fd-quote-box" />
      </>
    );
  return (
    <>
      <Idea text={card.idea.idea} className="fd-idea-lead" />
      <Quote card={card} className="" fold={shape === "long"} />
    </>
  );
};

/** A comment the owner wrote on a card, in their own voice. */
const Note: React.FC<{ text: string | null | undefined }> = ({ text }) =>
  text ? (
    <div className="fd-note">
      <VoiceIcon voice="you" />
      {text}
    </div>
  ) : null;

const GroupBody: React.FC<{ item: FeedGroup; state: DeskStateMap }> = ({ item, state }) =>
  item.kind === "pair" ? (
    <div className="fd-pair">
      {item.cards.map((c) => (
        <div key={c.id} className="fd-pair-side">
          <div className="fd-label">{sourceLine(c)}</div>
          <Quote card={c} className="fd-quote-mid" marks={false} />
          <Note text={state[c.id]?.comment} />
        </div>
      ))}
    </div>
  ) : (
    <ol className="fd-thread">
      {item.cards.map((c) => (
        <li key={c.id}>
          <div className="fd-label">{sourceLine(c)}</div>
          <Quote card={c} className="" marks={false} />
          <Note text={state[c.id]?.comment} />
        </li>
      ))}
    </ol>
  );

const chipOf = (item: FeedItem): string | null => {
  if (item.kind === "pair") return `Two takes, ${item.span} years apart`;
  if (item.kind === "thread") return `Thread · ${item.cards.length} ideas`;
  if (item.kind !== "single") return null;
  if (item.unread) return "From a paper you have not opened";
  if (item.shape === "long") return "Long read";
  return null;
};

const FeedCardView: React.FC<CardProps> = ({ ctx, desk, project, item, labels, keyword, onKeyword }) => {
  const [panel, setPanel] = useState<{ info: boolean; context: boolean; comment: boolean }>({ info: false, context: false, comment: false });
  const ids = memberIds(item);
  const members = item.kind === "single" ? [item.card] : item.cards;
  const first = members[0];
  const liked = itemHas(item, desk.state, "liked");
  const saved = itemHas(item, desk.state, "saved");
  const comment = item.kind === "single" ? (desk.state[item.id]?.comment ?? null) : null;
  const keywords = item.kind === "single" ? item.card.idea.keywords : [item.keyword];
  const label = (k: string) => labels.get(k) ?? k;
  const toggle = (what: keyof typeof panel) => setPanel((p) => ({ ...p, [what]: !p[what] }));
  const chip = chipOf(item);
  const domId = `fd-${item.id.replace(/[^a-z0-9]/gi, "-")}`;

  return (
    <article className="fd-card" aria-label={item.kind === "single" ? `Idea from ${sourceLine(first)}` : `${label(item.keyword)}: ${item.cards.length} ideas`}>
      <header className="fd-head">
        <div className="fd-source">{item.kind === "single" ? <SourceLine card={first} /> : <strong>{label(item.keyword)}{item.kind === "thread" ? `, ${first.entry.year} to ${members[members.length - 1].entry.year}` : ""}</strong>}</div>
        {chip && <div className={`fd-chip ${item.kind === "single" && item.unread ? "fd-chip-unread" : ""}`}>{chip}</div>}
      </header>

      {item.kind === "single" ? <SingleBody item={item} /> : <GroupBody item={item} state={desk.state} />}

      {item.kind === "single" && item.unread && (
        <div className="fd-unread">
          <span>This paper is in your library and you have not opened it yet.</span>
          <button type="button" className="tab-btn active" onClick={() => ctx.openRead(first.entry.id)}>
            Start reading
          </button>
        </div>
      )}

      {!panel.comment && <Note text={comment} />}

      <footer className="fd-foot">
        <div className="fd-terms">
          {keywords.map((k) => (
            <button key={k} type="button" className="fd-term" aria-pressed={keyword === k} onClick={() => onKeyword(keyword === k ? null : k)} title={keyword === k ? "Show every idea" : `Only ideas on ${label(k)}`}>
              {label(k)}
            </button>
          ))}
        </div>
        <div className="fd-acts">
          <button type="button" className="fd-act" aria-label="Where this was published" title="Where this was published" aria-expanded={panel.info} aria-controls={`${domId}-info`} onClick={() => toggle("info")}>
            <Svg>
              <circle cx="12" cy="12" r="8.5" />
              <path d="M12 11v5.5" />
              <path d="M12 7.6v.2" />
            </Svg>
          </button>
          <button type="button" className="fd-act" aria-label="The quotation in context" title="The quotation in context" aria-expanded={panel.context} aria-controls={`${domId}-context`} onClick={() => toggle("context")}>
            <Svg>
              <path d="M12 5v14" />
              <path d="M5 12h14" />
            </Svg>
          </button>
          {item.kind === "single" && (
            <button type="button" className={`fd-act ${comment ? "fd-on-note" : ""}`} aria-label={comment ? "Edit your comment" : "Comment on this idea"} title={comment ? "Edit your comment" : "Comment on this idea"} aria-expanded={panel.comment} aria-controls={`${domId}-comment`} onClick={() => toggle("comment")}>
              <Svg fill={comment ? "currentColor" : "none"}>
                <path d="M5 5.5h14v10.5h-7.5L7.5 19.5V16H5z" />
              </Svg>
            </button>
          )}
          <button type="button" className={`fd-act ${liked ? "fd-on-like" : ""}`} aria-label="Like" title={liked ? "Liked: the feed leans towards ideas like this" : "Like: the feed leans towards ideas like this"} aria-pressed={liked} onClick={() => ids.forEach((id) => desk.setLiked(id, !liked))}>
            <Svg fill={liked ? "currentColor" : "none"}>
              <path d="M12 20.5s-7.5-4.6-7.5-10.2A4.3 4.3 0 0 1 12 7.6a4.3 4.3 0 0 1 7.5 2.7c0 5.6-7.5 10.2-7.5 10.2z" />
            </Svg>
          </button>
          <button type="button" className={`fd-act ${saved ? "fd-on-save" : ""}`} aria-label="Save" title={saved ? "Saved: it is under the Saved tab" : "Save: keep it under the Saved tab"} aria-pressed={saved} onClick={() => ids.forEach((id) => desk.setSaved(id, !saved))}>
            <Svg fill={saved ? "currentColor" : "none"}>
              <path d="M6.5 4h11v16.5L12 16.2 6.5 20.5z" />
            </Svg>
          </button>
          {item.kind === "single" && <WritePrompt project={project} card={first} />}
          {item.kind === "single" && <OpenInPaper ctx={ctx} project={project} card={first} />}
        </div>
      </footer>

      {panel.comment && item.kind === "single" && (
        <CommentBox id={`${domId}-comment`} value={comment ?? ""} onSave={(text) => (desk.setComment(item.id, text), setPanel((p) => ({ ...p, comment: false })))} onCancel={() => toggle("comment")} />
      )}
      {panel.info && (
        <div className="fd-panel fd-info" id={`${domId}-info`}>
          {members.map((c) => (
            <InfoRow key={c.id} ctx={ctx} project={project} card={c} withOpen={item.kind !== "single"} />
          ))}
        </div>
      )}
      {panel.context && (
        <div className="fd-panel fd-context" id={`${domId}-context`}>
          {members.map((c) => (
            <ContextRow key={c.id} project={project} card={c} labelled={members.length > 1} />
          ))}
        </div>
      )}
    </article>
  );
};

const SourceLine: React.FC<{ card: FeedCard }> = ({ card }) => (
  <>
    <strong>{shortAuthors(card.entry.authors)}</strong> · {card.entry.year}
  </>
);

/** Opens the paper at the passage: its full text at the quotation's offset, or its page for an abstract card. */
function openCard(ctx: ProjectCtx, project: string, card: FeedCard): void {
  if (card.idea.source !== "text" || !ctx.onOpenReader) return ctx.onOpenPage(card.paperId);
  void loadCardDetail(project, card.id).then((d) => ctx.onOpenReader?.(card.paperId, d && !d.card.stale ? d.card.start : null));
}

const OpenInPaper: React.FC<{ ctx: ProjectCtx; project: string; card: FeedCard }> = ({ ctx, project, card }) => (
  <button type="button" className="fd-act" aria-label="Open this passage in the paper" title="Open this passage in the paper" onClick={() => openCard(ctx, project, card)}>
    <Svg>
      <path d="M9 5h10v10" />
      <path d="M19 5 6 18" />
    </Svg>
  </button>
);

/** How long the composer waits for a card's offset before it opens without one. */
const OFFSET_WAIT_MS = 1200;

/** Asks for a memory prompt about the card's quotation. Only the authors' words go with it, never the agent's idea line. */
const WritePrompt: React.FC<{ project: string; card: FeedCard }> = ({ project, card }) => {
  const asked = useRef(false);
  const write = async () => {
    if (asked.current) return;
    asked.current = true;
    let at: number | null = null;
    if (card.idea.source === "text") {
      const late = new Promise<null>((done) => setTimeout(() => done(null), OFFSET_WAIT_MS));
      const detail = await Promise.race([loadCardDetail(project, card.id), late]);
      if (detail && !detail.card.stale) at = detail.card.start;
    }
    asked.current = false;
    composePrompt({ kind: "idea_card", paper_id: card.paperId, ref: `${project}/${card.id}`, quote: readableQuote(card.idea.quote), page: card.idea.page, at });
  };
  return (
    <button type="button" className="fd-act" aria-label="Write a prompt about this idea" title="Write a prompt about this idea" onClick={() => void write()}>
      <Svg>
        <rect x="4" y="5" width="16" height="14" rx="2" />
        <path d="M10 10a2 2 0 1 1 2.8 1.8c-.5.3-.8.6-.8 1.2" />
        <path d="M12 15.9v.1" />
      </Svg>
    </button>
  );
};

const InfoRow: React.FC<{ ctx: ProjectCtx; project: string; card: FeedCard; withOpen: boolean }> = ({ ctx, project, card, withOpen }) => {
  const e = card.entry;
  // A DOI may be stored as its address: the link is built from the bare identifier.
  const doi = (e.doi ?? ctx.nodes.get(card.paperId)?.doi)?.replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, "");
  const where = e.container ?? ctx.nodes.get(card.paperId)?.venue;
  return (
    <div className="fd-info-row">
      <div className="fd-info-title">{e.title}</div>
      <div className="fd-info-meta">
        {where && <strong>{where}</strong>}
        {where && " · "}
        {e.year}
        {card.idea.source === "abstract" ? " · from the abstract" : card.idea.page !== null ? ` · p. ${card.idea.page}` : ""}
        {doi && (
          <>
            {" · "}
            <a href={`https://doi.org/${doi}`} target="_blank" rel="noreferrer">
              doi.org/{doi}
            </a>
          </>
        )}
        {withOpen && (
          <>
            {" · "}
            <button type="button" className="fd-link" onClick={() => openCard(ctx, project, card)}>
              Open in the paper
            </button>
          </>
        )}
      </div>
      <div className="fd-info-meta">{e.authors}</div>
    </div>
  );
};

/** The text around a quotation as it should be read: no Markdown marks, and a heading without its hashes. */
const passageText = (s: string): string => readableQuote(s, true).replace(/^#{1,6}\s+/gm, "");

/** The quotation with the sentences around it, the quotation at full strength and the rest dimmed. */
const ContextRow: React.FC<{ project: string; card: FeedCard; labelled: boolean }> = ({ project, card, labelled }) => {
  const [detail, setDetail] = useState<{ state: "loading" | "failed" } | { state: "ok"; data: IdeaCardDetail }>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setDetail({ state: "loading" });
    void loadCardDetail(project, card.id).then((d) => live && setDetail(d ? { state: "ok", data: d } : { state: "failed" }));
    return () => {
      live = false;
    };
  }, [project, card.id, attempt]);
  const context = detail.state === "ok" ? detail.data.context : null;
  const page = card.idea.page !== null ? ` · p. ${card.idea.page}` : "";
  return (
    <div className="fd-context-row">
      <div className="fd-label">{labelled ? `${sourceLine(card)}${page}` : `In context${page}`}</div>
      {detail.state === "loading" && (
        <p className="fd-line" role="status">
          Loading the passage...
        </p>
      )}
      {detail.state === "failed" && (
        <p className="fd-line fd-line-bad" role="alert">
          The passage could not be loaded.{" "}
          <button type="button" className="fd-link" onClick={() => setAttempt((a) => a + 1)}>
            Try again
          </button>
        </p>
      )}
      {detail.state === "ok" && !context && (
        <p className="fd-line">{card.idea.source === "abstract" ? "This quotation is from the abstract, so there is no passage around it." : "The paper's text has changed since this card was written, so its passage cannot be shown."}</p>
      )}
      {context && (
        <p className="fd-passage">
          <VoiceIcon voice="author" />
          {passageText(context.before)}
          {context.before && " "}
          <mark>{readableQuote(context.quote)}</mark>
          {context.after && " "}
          {passageText(context.after)}
        </p>
      )}
    </div>
  );
};

const CommentBox: React.FC<{ id: string; value: string; onSave: (text: string) => void; onCancel: () => void }> = ({ id, value, onSave, onCancel }) => {
  const [text, setText] = useState(value);
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => box.current?.focus(), []);
  return (
    <form
      className="fd-panel fd-comment"
      id={id}
      onSubmit={(e) => {
        e.preventDefault();
        onSave(text);
      }}
    >
      <label htmlFor={`${id}-box`}>
        <VoiceIcon voice="you" />
        Your comment. It is kept with this card.
      </label>
      <textarea id={`${id}-box`} ref={box} rows={3} maxLength={MAX_COMMENT} value={text} placeholder="A first thought is enough" onChange={(e) => setText(e.target.value)} />
      <div className="fd-comment-acts">
        <button type="submit" className="tab-btn active">
          {value && !text.trim() ? "Remove comment" : "Save comment"}
        </button>
        <button type="button" className="tab-btn" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
};
