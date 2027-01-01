// "Mine", the Feed view's first tab: the owner's own highlights and notes, a small set each day. Which
// ones and why is feedRank.ts; how each one is laid out comes from how long its quotation and its comment
// are (layoutOf, ownFeed.ts). Nothing here is an agent's words, and nothing changes a highlight or a note:
// only what was shown and what was answered is kept (ownFeedStore.ts).
import React, { useEffect, useMemo, useRef, useState } from "react";
import { isReviewable, studyDay } from "@lit-workbench/core/memory";
import { paletteOf } from "../../utils/abstractHighlights";
import { foldAt } from "../../utils/feedModel";
import { FEED_DEFAULTS, rankFeed, underOneId, type FeedConfig, type FeedPick, type FeedProject, type FeedWeights } from "../../utils/feedRank";
import { composePrompt, useMemory } from "../../utils/memoryStore";
import type { MemoryPrompt } from "../../utils/memoryTypes";
import { parseBlocks, type Inline } from "../../utils/miniMarkdown";
import { layoutOf, ownItems, placeOfItem, type OwnItem, type OwnNotes } from "../../utils/ownFeed";
import { addFeedEvent, loadOwnFeed, removeFeedEvent, submitFeedPasscode, useOwnFeed } from "../../utils/ownFeedStore";
import { simplerNote, unescaped } from "../../utils/notesText";
import { rememberPassage, zoteroMarkId } from "../../utils/revealMark";
import { useEntryPapersLoad } from "../memory/entryPapers";
import type { ProjectCtx } from "./ctx";
import { Svg } from "./feedParts";
import "./ownFeed.css";

// ---- Settings ------------------------------------------------------------------------------------

interface Settings {
  weights: FeedWeights;
  reveal: boolean;
  /** Keep a highlight away while the Memory prompt written from it is near its day. */
  memory: boolean;
}
const SETTINGS_KEY = "lit_own_feed_settings_v1";
const DEFAULT_SETTINGS: Settings = { weights: FEED_DEFAULTS.weights, reveal: true, memory: true };
const WEIGHTS: Array<{ key: keyof FeedWeights; label: string; text: string }> = [
  { key: "relevance", label: "Importance", text: "The paper's priority in this list, the type of highlight (Use, Claim and Doubt first), whether you commented, and words in common with why the list has it." },
  { key: "timing", label: "Timing", text: "New highlights first. One you have seen comes back after about 7 days, then 21, 60 and 180." },
  { key: "novelty", label: "Novelty", text: "Unlike what you were shown in the last fortnight and the rest of today's set." },
  { key: "taste", label: "Your taste", text: "The themes and keywords you answered More or Less to." },
  { key: "chance", label: "Chance", text: "A little variety from day to day." },
];

function readSettings(): Settings {
  try {
    const v = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "null") as Partial<Settings> | null;
    const weights = { ...DEFAULT_SETTINGS.weights };
    for (const { key } of WEIGHTS) {
      const n = v?.weights?.[key];
      if (typeof n === "number" && n >= 0 && n <= 1) weights[key] = n;
    }
    return { weights, reveal: v?.reveal !== false, memory: v?.memory !== false };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

// ---- The day's set -------------------------------------------------------------------------------

/**
 * The sets worked out on this visit. Coming back from a paper, or highlighting something in it, does not
 * change what is on the page; a new day, other settings or a reload does.
 */
const kept = new Map<string, FeedPick[][]>();

/** What the page looked like when it was left for a paper: how many more were asked for, and the scroll. */
const left = new Map<string, { batches: number; top: number }>();
const scrollerOf = (el: HTMLElement | null): HTMLElement | null => {
  let box = el;
  while (box && !/auto|scroll/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
  return box;
};

export const OwnFeed: React.FC<{ ctx: ProjectCtx }> = ({ ctx }) => {
  const { seed, links, nodes, store } = ctx;
  const feed = useOwnFeed();
  const [settings, setSettings] = useState(readSettings);
  const [about, setAbout] = useState(false);
  const today = useStudyDay();
  const place = `${seed.id}|${ctx.section ?? ""}|${today}`;
  // More was asked for on this day and place only: another starts with its own set.
  const [more, setMore] = useState({ place, batches: 0 });
  const batches = more.place === place && more.batches ? more.batches : (left.get(place)?.batches ?? 1);
  const root = useRef<HTMLDivElement>(null);
  const memory = useMemory();
  useEffect(() => void loadOwnFeed(), []);

  const change = (next: Settings) => {
    setSettings(next);
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
    } catch {
      // Storage full or blocked: for this visit only.
    }
  };

  // Marks made in another list are kept under that list's id of the work.
  const unknown = useMemo(() => {
    const here = new Set(seed.entries.map((e) => e.id));
    return ctx.papersPending ? [] : feed.highlights.map((h) => h.paper_id).filter((id) => !here.has(id));
  }, [seed, feed.highlights, ctx.papersPending]);
  const elsewhere = useEntryPapersLoad(unknown, nodes);
  // A set is chosen once for the day, so not before everything it is chosen from is here.
  const ready = feed.status === "ready" && (store.mode === "database" || store.mode === "browser") && nodes.size > 0 && !ctx.papersPending && !elsewhere.loading && (!settings.memory || memory.ready || memory.unread);
  const key = `${place}|${JSON.stringify(settings)}`;
  const items = useMemo(() => {
    if (!ready) return [];
    const notes: OwnNotes[] = seed.entries.map((e) => ({ entry: e.id, notes: store.notesFor(e.id), updated_at: store.rows.get(e.id)?.notes_updated_at ?? store.rows.get(e.id)?.updated_at ?? "" })).filter((n) => n.notes.trim());
    const highlights = feed.highlights.map((h) => (elsewhere.papers.has(h.paper_id) ? { ...h, paper_id: elsewhere.papers.get(h.paper_id)!.paper_id } : h));
    return ownItems(seed, links, nodes, highlights, notes, ctx.section);
    // Notes change with every key typed elsewhere: read when the feed is opened, like the highlights.
  }, [ready, seed, links, nodes, feed.highlights, elsewhere.papers, ctx.section]);
  const rows = useMemo(() => {
    if (!items.length) return [];
    const had = kept.get(key);
    if (had && had.length >= batches) return had.slice(0, batches);
    const config: FeedConfig = { ...FEED_DEFAULTS, weights: settings.weights, revealFromLevel: settings.reveal ? FEED_DEFAULTS.revealFromLevel : null };
    const priority = new Map(ctx.all.map((i) => [i.entry.id, i.priority]));
    const project: FeedProject = {
      id: seed.id,
      title: seed.title,
      thesis: seed.brief,
      priorityOf: (id) => priority.get(id),
      themes: new Map(seed.themes.map((t) => [t.id, t.title])),
      keywordsOf: (id) => nodes.get(id)?.candidate?.keywords ?? nodes.get(id)?.keywords ?? [],
      // Only that a highlight has a prompt, and its day: never how a review went (docs/specs/memory.md, section 3).
      memory: settings.memory ? dueDays(memory.prompts, today) : undefined,
    };
    // What was on the page already stays as it was.
    const next = [...(had ?? []), ...rankFeed(items, feed.events, project, today, batches, config, (had ?? []).map((b) => b.map((p) => p.item.id)))];
    kept.set(key, next);
    return next;
    // Today's own events do not change today's set, so it is not worked out again for them.
  }, [items, key, batches]);

  // Back from a paper: to where the page was left.
  const drawn = rows.length > 0;
  useEffect(() => {
    const box = scrollerOf(root.current);
    if (!drawn || !box) return;
    const was = left.get(place);
    if (was) box.scrollTop = was.top;
    const note = () => left.set(place, { batches, top: box.scrollTop });
    note();
    box.addEventListener("scroll", note, { passive: true });
    return () => box.removeEventListener("scroll", note);
  }, [drawn, place, batches]);

  const onToday = useMemo(() => {
    const m = new Map<string, Set<string>>();
    // A card stays on the page under the id it was drawn with, also when its passage goes by another since.
    for (const [item, kind, day] of [...feed.events, ...underOneId(items, feed.events)]) if (day === today || kind === "hide") (m.get(item) ?? m.set(item, new Set()).get(item)!).add(kind);
    return m;
  }, [items, feed.events, today]);

  const flat = rows.flat();
  const ended = ready && flat.length > 0 && rows.length < batches;
  return (
    <div ref={root} className="of-root">
      <div className="of-top">
        <p className="fd-line">{ready && flat.length > 0 ? `${flat.length} of your ${items.length} highlights and notes, chosen for today.` : feed.status === "error" || store.mode === "error" || ready ? "" : "Loading your highlights..."}</p>
        <button type="button" className="fd-link" aria-expanded={about} aria-controls="of-about" onClick={() => setAbout(!about)}>
          How these are chosen
        </button>
      </div>
      {about && <About settings={settings} onChange={change} />}
      {feed.status === "error" && (
        <p className="fd-line fd-line-bad" role="alert">
          Your highlights could not be loaded.{" "}
          <button type="button" className="tab-btn" onClick={() => void loadOwnFeed()}>
            Try again
          </button>
        </p>
      )}
      {store.mode === "error" && (
        <p className="fd-line fd-line-bad" role="alert">
          Your notes on this list could not be loaded, so today's set is not chosen yet.
        </p>
      )}
      <SaveLine saved={feed.saved} />
      {ready && feed.noDatabase && <p className="fd-empty">Your highlights are read from the database, and there is none here. Only your notes come up.</p>}
      {ready && items.length === 0 && !feed.noDatabase && <p className="fd-empty">Nothing of yours {ctx.section ? "in this section" : "on this list"} yet. Highlight something in an abstract or a full text, or write a note on a paper, and it comes up here.</p>}
      {ready && items.length > 0 && flat.length === 0 && <p className="fd-empty">Nothing is due back today. What you have seen here returns after a few days.</p>}
      {group(flat).map((g) => (
        <Card key={g.map((p) => p.item.id).join("+")} picks={g} ctx={ctx} today={today} answers={onToday} />
      ))}
      {ready && flat.length > 0 && (
        <div className="of-end">
          <p>{ended ? "That is everything for today." : "That is today's set. You are done unless you want more."}</p>
          {!ended && (
            <button type="button" className="tab-btn" onClick={() => setMore({ place, batches: batches + 1 })}>
              Show {FEED_DEFAULTS.moreSize} more
            </button>
          )}
        </div>
      )}
    </div>
  );
};

/** The study day, turned over on a page that is left open. */
function useStudyDay(): string {
  const [day, setDay] = useState(() => studyDay(new Date()));
  useEffect(() => {
    const look = () => setDay(studyDay(new Date()));
    const timer = window.setInterval(look, 60_000);
    document.addEventListener("visibilitychange", look);
    window.addEventListener("focus", look);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", look);
      window.removeEventListener("focus", look);
    };
  }, []);
  return day;
}

/** The days a highlight's prompts are due. One written today does not count yet: its card is on today's page. */
function dueDays(prompts: readonly MemoryPrompt[], today: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const p of prompts) {
    if (!isReviewable(p) || !p.source_ref || studyDay(new Date(p.created_at)) === today) continue;
    const id = `${p.source_kind}:${p.source_ref}`;
    (out.get(id) ?? out.set(id, []).get(id)!).push(p.due_on);
  }
  return out;
}

/** Pairs as one, in the order they come. */
function group(picks: readonly FeedPick[]): FeedPick[][] {
  const out: FeedPick[][] = [];
  for (let i = 0; i < picks.length; i++) {
    if (picks[i].pair && picks[i + 1]?.item.id === picks[i].pair!.with) out.push([picks[i], picks[++i]]);
    else out.push([picks[i]]);
  }
  return out;
}

const SaveLine: React.FC<{ saved: "browser" | "database" | "passcode" | "error" }> = ({ saved }) => {
  const [code, setCode] = useState("");
  if (saved === "error")
    return (
      <p className="fd-line fd-line-bad" role="status">
        What you answered could not be saved to the database yet. It is kept in this browser and sent with your next answer.
      </p>
    );
  if (saved !== "passcode") return null;
  return (
    <form
      className="fd-line fd-line-bad fd-passcode"
      role="alert"
      onSubmit={(e) => {
        e.preventDefault();
        if (code.trim()) submitFeedPasscode(code.trim());
        setCode("");
      }}
    >
      <span>Enter the sync passcode so the feed remembers what you have seen on every device.</span>
      <input className="search-input" type="password" aria-label="Sync passcode" placeholder="Passcode" value={code} onChange={(e) => setCode(e.target.value)} />
      <button className="tab-btn" type="submit">
        Save
      </button>
    </form>
  );
};

const About: React.FC<{ settings: Settings; onChange: (s: Settings) => void }> = ({ settings, onChange }) => {
  const sum = WEIGHTS.reduce((n, w) => n + settings.weights[w.key], 0) || 1;
  const changed = WEIGHTS.some((w) => settings.weights[w.key] !== FEED_DEFAULTS.weights[w.key]);
  return (
    <section className="of-about" id="of-about" aria-label="How these are chosen">
      <p>
        Each day takes {FEED_DEFAULTS.dailySize} of your highlights and notes, at most {FEED_DEFAULTS.maxPerPaper} from one paper, with some new, some returning and {FEED_DEFAULTS.wildcards} from less important papers. Each gets a score from five parts. Move a slider to change how much a part counts. The numbers are first guesses, to be tuned.
      </p>
      {WEIGHTS.map(({ key, label, text }) => (
        <div key={key} className="of-weight">
          <label htmlFor={`of-w-${key}`}>{label}</label>
          <input id={`of-w-${key}`} type="range" min={0} max={0.6} step={0.05} value={settings.weights[key]} aria-describedby={`of-t-${key}`} onChange={(e) => onChange({ ...settings, weights: { ...settings.weights, [key]: Number(e.target.value) } })} />
          <output htmlFor={`of-w-${key}`}>{Math.round((100 * settings.weights[key]) / sum)}%</output>
          <p id={`of-t-${key}`}>{text}</p>
        </div>
      ))}
      <label className="of-check">
        <input type="checkbox" checked={settings.reveal} onChange={(e) => onChange({ ...settings, reveal: e.target.checked })} />
        Hide my comment (or the quotation) on ones I have seen a few times, until I tap
      </label>
      <label className="of-check">
        <input type="checkbox" checked={settings.memory} onChange={(e) => onChange({ ...settings, memory: e.target.checked })} />
        Keep a highlight away from {FEED_DEFAULTS.memoryGap} days before its Memory prompt is due until I have reviewed it
      </label>
      {changed && (
        <button type="button" className="fd-link" onClick={() => onChange({ ...settings, weights: FEED_DEFAULTS.weights })}>
          Back to the first settings
        </button>
      )}
    </section>
  );
};

// ---- A card --------------------------------------------------------------------------------------

/** How long a card has to be in view to count as shown. */
const SEEN_MS = 1200;

/** Calls `onSeen` once the element has been half in view, or has filled half the screen, for a moment. */
function useSeen(ref: React.RefObject<HTMLElement | null>, done: boolean, onSeen: () => void): void {
  const cb = useRef(onSeen);
  cb.current = onSeen;
  useEffect(() => {
    const el = ref.current;
    if (!el || done || typeof IntersectionObserver === "undefined") return;
    let timer = 0;
    const io = new IntersectionObserver(
      ([e]) => {
        const enough = e.intersectionRatio >= 0.5 || e.intersectionRect.height >= window.innerHeight / 2;
        if (enough && !timer) timer = window.setTimeout(() => cb.current(), SEEN_MS);
        else if (!enough) {
          window.clearTimeout(timer);
          timer = 0;
        }
      },
      { threshold: [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.75] }
    );
    io.observe(el);
    return () => {
      window.clearTimeout(timer);
      io.disconnect();
    };
  }, [ref, done]);
}

const InlineText: React.FC<{ parts: Inline[] }> = ({ parts }) => (
  <>
    {parts.map((p, i) =>
      p.kind === "text" ? <React.Fragment key={i}>{unescaped(p.text)}</React.Fragment> : p.kind === "code" ? <code key={i}>{unescaped(p.text)}</code> : p.kind === "strong" ? <strong key={i}><InlineText parts={p.children} /></strong> : <em key={i}><InlineText parts={p.children} /></em>
    )}
  </>
);

/** The owner's own words, as the Markdown they typed. */
const Words: React.FC<{ text: string }> = ({ text }) => {
  const blocks = useMemo(() => parseBlocks(text), [text]);
  return (
    <>
      {blocks.map((b, i) => {
        if (b.kind === "list") {
          const List = b.ordered ? "ol" : "ul";
          return (
            <List key={i} start={b.ordered ? b.start : undefined}>
              {b.items.map((item, k) => (
                <li key={k}>
                  <InlineText parts={item} />
                </li>
              ))}
            </List>
          );
        }
        if (b.kind === "heading") return <p key={i}><strong><InlineText parts={b.children} /></strong></p>;
        return (
          <p key={i}>
            {b.lines.map((l, k) => (
              <React.Fragment key={k}>
                {k > 0 && <br />}
                <InlineText parts={l} />
              </React.Fragment>
            ))}
          </p>
        );
      })}
    </>
  );
};

/** A long quotation is shown to a sentence's end, with a way to the rest. */
const FOLD = 300;
const Quote: React.FC<{ item: OwnItem; fold?: boolean }> = ({ item, fold }) => {
  const [whole, setWhole] = useState(false);
  const cut = fold && !whole ? foldAt(item.quote, FOLD) : item.quote.length;
  return (
    <blockquote className="of-quote">
      {"\u201c"}
      {item.quote.slice(0, cut)}
      {cut < item.quote.length ? "\u2026 " : "\u201d"}
      {cut < item.quote.length && (
        <button type="button" className="fd-link" onClick={() => setWhole(true)}>
          Read it all
        </button>
      )}
    </blockquote>
  );
};
/** A comment longer than this is set to be read, not to stand out. */
const LONG_COMMENT = 220;
const Comment: React.FC<{ item: OwnItem }> = ({ item }) => (
  <div className={`of-comment ${item.comment.length > LONG_COMMENT ? "of-comment-long" : ""}`} aria-label="Your comment">
    <Words text={item.comment} />
  </div>
);

/** What is hidden is the comment, or every other time the quotation it was about. */
const hidesQuote = (p: FeedPick): boolean => !!p.history && p.history.shown % 2 === 1 && p.item.comment.length >= 40;

const Body: React.FC<{ pick: FeedPick; open: boolean; onReveal: () => void; small?: boolean }> = ({ pick, open, onReveal, small }) => {
  const { item } = pick;
  const layout = layoutOf(item);
  if (item.kind === "note") return <div className="of-note-text"><Words text={simplerNote(item.comment)} /></div>;
  const long = item.quote.length > FOLD + 40;
  const quote = <Quote key="q" item={item} fold={long} />;
  const comment = item.comment ? <Comment key="c" item={item} /> : null;
  if (pick.presentation === "reveal" && !open) {
    const noQuote = hidesQuote(pick);
    return (
      <>
        {noQuote ? comment : quote}
        <button type="button" className="of-reveal" onClick={onReveal}>
          {noQuote ? "Which passage was this about?" : "What did you make of this?"}
          <span>Tap to see</span>
        </button>
      </>
    );
  }
  // Your own words lead when they are the larger part.
  return layout === "thought" && !small ? <>{comment}{quote}</> : <>{quote}{comment}</>;
};

const TypeTag: React.FC<{ item: OwnItem }> = ({ item }) =>
  item.kind === "note" ? <span className="of-type of-type-note">Your note{item.heading ? ` · ${item.heading}` : ""}</span> : <span className="of-type" title={paletteOf(item.type).meaning}>{paletteOf(item.type).label}</span>;

const Source: React.FC<{ item: OwnItem; onOpen: () => void }> = ({ item, onOpen }) => (
  <button type="button" className="of-source" onClick={onOpen} title={item.kind === "note" ? "Open the note" : "Open this passage in the paper"}>
    <span className="of-source-title">{item.title}</span>
    <span className="of-source-meta">
      {[item.label, item.kind === "note" ? "" : placeOfItem(item)].filter(Boolean).join(" · ")}
    </span>
  </button>
);

/** Goes to where the words are: the note, or the passage in the abstract or the full text. */
function openItem(ctx: ProjectCtx, item: OwnItem): void {
  if (item.entry && (item.kind === "note" || !item.inCatalogue)) return ctx.openRead(item.entry.id);
  if (item.kind === "abstract" || !ctx.onOpenReader) return ctx.onOpenPage(item.paperId, item.ref);
  if (item.kind === "text") return ctx.onOpenReader(item.paperId, null, item.ref);
  const mark = zoteroMarkId(item.ref);
  rememberPassage(mark, { quote: item.raw ?? item.quote, page: item.page });
  ctx.onOpenReader(item.paperId, null, mark);
}

const PART_LABELS: Array<[keyof FeedWeights, string]> = WEIGHTS.map((w) => [w.key, w.label]);

const Card: React.FC<{ picks: FeedPick[]; ctx: ProjectCtx; today: string; answers: ReadonlyMap<string, ReadonlySet<string>> }> = ({ picks, ctx, today, answers }) => {
  const ref = useRef<HTMLElement>(null);
  const [first] = picks;
  const { item } = first;
  const [open, setOpen] = useState(false);
  const [why, setWhy] = useState(false);
  const has = (kind: string) => picks.every((p) => answers.get(p.item.id)?.has(kind));
  const add = (kind: string) => picks.forEach((p) => addFeedEvent(p.item.id, kind, today));
  const drop = (kind: string, day?: string) => picks.forEach((p) => [p.item.id, ...(p.item.also ?? [])].forEach((id) => removeFeedEvent(id, kind, day)));
  useSeen(ref, has("seen"), () => add("seen"));

  // A prompt asked for here: once it has been written, the highlight can rest. Those it had before do not count.
  const memory = useMemory();
  const [asked, setAsked] = useState<ReadonlySet<string> | null>(null);
  const written = !!asked && memory.prompts.some((p) => !asked.has(p.id) && p.source_ref === item.ref && p.source_kind === item.kind);
  useEffect(() => {
    if (written) addFeedEvent(item.id, "prompt", today);
  }, [written, item.id, today]);

  if (has("hide"))
    return (
      <p className="of-hidden" role="status">
        Hidden from your feed.{" "}
        <button type="button" className="fd-link" onClick={() => drop("hide")}>
          Undo
        </button>
      </p>
    );
  const pick = (kind: "more" | "less") => {
    if (has(kind)) return drop(kind, today);
    drop(kind === "more" ? "less" : "more", today);
    add(kind);
  };
  const go = (it: OwnItem) => {
    addFeedEvent(it.id, "open", today);
    openItem(ctx, it);
  };
  const paired = picks.length > 1;
  const layout = paired ? "pair" : first.presentation === "reveal" && !open ? "asking" : layoutOf(item);
  const revealed = first.presentation === "reveal" && open;
  return (
    <article ref={ref} className={`of-card of-${layout} ah-${item.type || "none"}`} data-layout={layout} aria-label={paired ? `Two passages: ${first.pair!.on}` : `${item.kind === "note" ? "Note" : paletteOf(item.type).label}, ${item.label || item.title}`}>
      {paired ? (
        <>
          <h3 className="of-pair-on">{first.pair!.on}</h3>
          <div className="of-sides">
            {picks.map((p) => (
              <div key={p.item.id} className={`of-side ah-${p.item.type}`}>
                <TypeTag item={p.item} />
                <Body pick={{ ...p, presentation: "plain" }} open onReveal={() => {}} small />
                <Source item={p.item} onOpen={() => go(p.item)} />
              </div>
            ))}
          </div>
        </>
      ) : (
        <>
          <TypeTag item={item} />
          <div className="of-body">
            <Body pick={first} open={open} onReveal={() => setOpen(true)} />
          </div>
          {revealed && (
            <div className="of-recall" role="group" aria-label="Did you remember?">
              <button type="button" className="tab-btn" aria-pressed={has("remembered")} onClick={() => (has("remembered") ? drop("remembered", today) : (drop("forgot", today), add("remembered")))}>
                Remembered
              </button>
              <button type="button" className="tab-btn" aria-pressed={has("forgot")} onClick={() => (has("forgot") ? drop("forgot", today) : (drop("remembered", today), add("forgot")))}>
                Had forgotten
              </button>
              {has("forgot") && <span className="fd-line">It comes back sooner. A Memory prompt would keep it.</span>}
            </div>
          )}
          <Source item={item} onOpen={() => go(item)} />
        </>
      )}
      <footer className="of-foot">
        <button type="button" className="of-why" aria-expanded={why} onClick={() => setWhy(!why)} title="Show the working">
          {first.why}
        </button>
        <div className="of-acts">
          <Act label="More like this" on={has("more")} toggle onClick={() => pick("more")}>
            <path d="M12 19V5" />
            <path d="M6 11l6-6 6 6" />
          </Act>
          <Act label="Less like this" on={has("less")} toggle onClick={() => pick("less")}>
            <path d="M12 5v14" />
            <path d="M6 13l6 6 6-6" />
          </Act>
          {!paired && item.kind !== "note" && (
            <Act
              label={written || has("prompt") ? "A prompt is written from this" : "Make a Memory prompt"}
              on={written || has("prompt")}
              onClick={() => {
                setAsked(new Set(memory.prompts.map((p) => p.id)));
                composePrompt({ kind: item.kind as "abstract" | "text" | "zotero", paper_id: item.paperId, ref: item.ref, quote: item.quote, page: item.page, note: item.comment || undefined });
              }}
            >
              <rect x="4" y="5" width="16" height="14" rx="2" />
              <path d="M10 10a2 2 0 1 1 2.8 1.8c-.5.3-.8.6-.8 1.2" />
              <path d="M12 15.9v.1" />
            </Act>
          )}
          <Act label="Hide from the feed" onClick={() => add("hide")}>
            <path d="M6 6l12 12" />
            <path d="M18 6L6 18" />
          </Act>
        </div>
      </footer>
      {why && (
        <div className="of-working">
          {picks.map((p) => (
            <div key={p.item.id}>
              {paired && <p>{p.item.label}: {p.why}</p>}
              <dl>
                {PART_LABELS.map(([k, label]) => (
                  <div key={k}>
                    <dt>{label}</dt>
                    <dd>
                      <span style={{ width: `${Math.round(p.parts[k] * 100)}%` }} />
                      <b>{Math.round(p.parts[k] * 100)}</b>
                    </dd>
                  </div>
                ))}
              </dl>
              <p>
                Score {Math.round(p.score * 100)} of 100. {p.history ? `Shown on ${p.history.shown} ${p.history.shown === 1 ? "day" : "days"} before.` : "Not shown before."}
              </p>
            </div>
          ))}
        </div>
      )}
    </article>
  );
};

const Act: React.FC<{ label: string; on?: boolean; toggle?: boolean; onClick: () => void; children: React.ReactNode }> = ({ label, on, toggle, onClick, children }) => (
  <button type="button" className={`fd-act ${on ? "of-on" : ""}`} aria-label={label} title={label} aria-pressed={toggle ? !!on : undefined} onClick={onClick}>
    <Svg>{children}</Svg>
  </button>
);
