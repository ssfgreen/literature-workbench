// The Desk view of a project: a large surface the owner pans and zooms, with one index card per
// quotable idea (an agent draft from /api/idea-cards) and a placeholder card for every entry that has
// none. What a card shows follows the zoom, as a map does: keywords from far off, then the one-line
// idea, then the whole card with its quotation. Clicking a card opens the passage in a drawer.
//
// The quotations are verbatim; the keywords, the idea line and the weight are an agent's. An agent's
// "key" is drawn only as a dashed grey suggestion: the solid red ring is the owner's own.
//
// Panning and zooming never re-render the cards: the view is kept in a ref and written to the one
// transformed world element, and the zoom level is an attribute on the surface that CSS reads.
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  LABEL_H,
  boundsOf,
  buildDeskCards,
  cardWidth,
  effectiveRing,
  estimateSize,
  fitView,
  keywordCounts,
  layoutDesk,
  levelForScale,
  readableQuote,
  seeded,
  zoomAbout,
  type Box,
  type DeskCard,
  type Placed,
  type RingKind,
  type Size,
  type View,
} from "../../utils/deskLayout";
import { loadCardDetail, useDesk, type Desk, type IdeaCardDetail } from "../../utils/deskStore";
import { PRIORITY_LABELS } from "../../utils/projectModel";
import type { Priority } from "../../utils/projectTypes";
import type { ProjectCtx } from "./ctx";
import { ListNotes, shortLabel } from "./parts";
import { PriorityChip } from "./PriorityChip";
import { sectionLabel, type HeaderSlotProps } from "./ProjectHeader";
import "./desk.css";

/** The Desk says what it holds in its own bar, so the header row carries nothing for it. */
export const DeskHeaderSlot: React.FC<HeaderSlotProps> = () => null;

const reducedMotion = (): boolean => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
const isPhone = (): boolean => typeof matchMedia === "function" && matchMedia("(max-width: 760px)").matches;

const shorten = (s: string, max: number): string => {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const at = cut.lastIndexOf(" ");
  return `${(at > max * 0.6 ? cut.slice(0, at) : cut).replace(/[\s,;:.]+$/, "")}...`;
};

const shortDate = (iso: string | null): string => {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
};

const RING_TITLE: Record<RingKind, string | undefined> = {
  owner: "Key idea: your ring",
  suggested: "Suggested as a key idea by the agent draft. The ring is yours to confirm or dismiss.",
  none: undefined,
};

/** A loop drawn by hand round the card: solid red when it is the owner's, dashed grey when an agent suggests it. */
const Ring: React.FC<{ kind: RingKind }> = ({ kind }) =>
  kind === "none" ? null : (
    <svg className={`dk-ring dk-ring-${kind}`} viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
      <path
        vectorEffect="non-scaling-stroke"
        d="M9 3.6 C30 1.2 72 2.2 92 3.8 C98.6 4.6 98.8 11 98.4 30 C98 55 99.2 78 97.4 92 C96.8 97.6 90 98.4 70 97.8 C45 97.2 20 99 7.4 96.8 C1.6 95.8 2 88 2.4 70 C3 45 1.4 22 3 9.6 C3.6 4.2 8.4 2.2 19 3.4"
      />
    </svg>
  );

interface CardProps {
  card: DeskCard;
  x: number;
  y: number;
  r: number;
  ring: RingKind;
  dim: boolean;
  open: boolean;
  priority: Priority;
  keyword: string | null;
  labels: ReadonlyMap<string, string>;
}

/** Type for the far face: as large as the card's longest keyword word allows. */
function farSize(words: readonly string[], width: number): number {
  const longest = Math.max(4, ...words.flatMap((w) => w.split(/\s+/)).map((w) => w.length));
  return Math.round(Math.max(26, Math.min(56, (width - 40) / (longest * 0.57))));
}

/** Type for the mid face's one line: wider cards and shorter lines are set larger. */
function midSize(text: string, width: number): number {
  return Math.round(Math.max(21, Math.min(31, width * 0.09 * (text.length > 120 ? 0.8 : text.length > 80 ? 0.9 : 1))));
}

const DeskCardView = React.memo(function DeskCardView({ card, x, y, r, ring, dim, open, priority, keyword, labels }: CardProps) {
  const e = card.entry;
  const who = shortLabel(e).replace(/\s\d{4}$/, "");
  const idea = card.idea;
  const width = cardWidth(card);
  const words = idea ? idea.keywords.map((k) => labels.get(k) ?? k) : [];
  const note = e.notes[0];
  const hue = card.siblings > 1 ? Math.floor(seeded(e.id)() * 360) : null;
  const style = {
    transform: `translate(${x}px,${y}px) rotate(${r}deg)`,
    width,
    ...(hue === null ? {} : { ["--dk-paper" as string]: `hsl(${hue} 58% 46%)` }),
  } as React.CSSProperties;
  const keywords = (cls: string) =>
    idea && (
      <div className={cls}>
        {idea.keywords.map((k) => (
          <span key={k} className={`dk-kw ${keyword === k ? "is-on" : ""}`} data-kw={k}>
            {labels.get(k) ?? k}
          </span>
        ))}
      </div>
    );
  const label = idea
    ? `${words.join(", ")}. ${idea.idea} ${shortLabel(e)}${card.siblings > 1 ? `, card ${card.sibling} of ${card.siblings} from this paper` : ""}${ring === "owner" ? ". Key idea" : ring === "suggested" ? ". Suggested as key" : ""}`
    : `${shortLabel(e)}. ${e.title}. No idea card yet`;
  return (
    <article
      className={`dk-card dk-w-${card.kind === "placeholder" ? "placeholder" : card.weight} ${ring !== "none" ? `dk-has-ring dk-is-${ring}` : ""} ${dim ? "is-dim" : ""} ${open ? "is-open" : ""} ${hue === null ? "" : "dk-multi"}`}
      data-id={card.id}
      data-paper={card.siblings > 1 ? e.id : undefined}
      tabIndex={0}
      role="button"
      aria-label={label}
      title={RING_TITLE[ring]}
      style={style}
    >
      <Ring kind={ring} />
      {/* Far: what the idea is about. */}
      <div className="dk-face dk-far" aria-hidden="true">
        {idea ? (
          <div className="dk-far-words" style={{ fontSize: farSize(words, width) }}>
            {words.map((w) => (
              <span key={w}>{w}</span>
            ))}
          </div>
        ) : (
          <div className="dk-far-title">{shorten(e.title, 54)}</div>
        )}
        <div className="dk-far-who">
          {who} <span>{e.year}</span>
        </div>
      </div>
      {/* Mid: the idea in one line. */}
      <div className="dk-face dk-mid" aria-hidden="true">
        {keywords("dk-mid-kws")}
        {idea ? (
          <p className="dk-mid-idea" style={{ fontSize: midSize(idea.idea, width) }}>
            {idea.idea}
          </p>
        ) : (
          <p className="dk-mid-title">{shorten(e.title, 110)}</p>
        )}
        <div className="dk-mid-who">
          <b>{who}</b> {e.year}
          {e.container ? <span> · {shorten(e.container, 46)}</span> : null}
        </div>
      </div>
      {/* Near: the whole card. */}
      <div className="dk-face dk-near">
        <div className="dk-near-head">
          {keywords("dk-near-kws")}
          {!idea && <span className="dk-nocard">No idea card yet</span>}
          <span className="dk-stamps">
            {card.siblings > 1 && (
              <span className="dk-sibtag" title={`Card ${card.sibling} of ${card.siblings} from this paper`}>
                {card.sibling} of {card.siblings}
              </span>
            )}
            <span className={`dk-stamp dk-stamp-${priority}`}>{PRIORITY_LABELS[priority]}</span>
          </span>
        </div>
        {idea ? (
          <>
            <blockquote className="dk-quote">{readableQuote(idea.quote)}</blockquote>
            <div className="dk-qsrc">{idea.source === "abstract" ? "from the abstract" : idea.page ? `p. ${idea.page}` : "from the text"}</div>
            <p className="dk-idea">{idea.idea}</p>
          </>
        ) : (
          <p className="dk-ptitle">{e.title}</p>
        )}
        {note && (
          <p className="dk-note">
            <b>{note.label}</b> {note.text}
          </p>
        )}
        <footer className="dk-cite">
          <div className="dk-cite-who">
            {who} · {e.year}
          </div>
          {idea && <div className="dk-cite-title">{e.title}</div>}
          {e.container && <div className="dk-cite-venue">{e.container}</div>}
        </footer>
      </div>
    </article>
  );
});

type Gesture =
  | { type: "pinch"; d: number }
  | { type: "pan" | "card"; id: string | null; el: HTMLElement | null; kw: string | null; sx: number; sy: number; lx: number; ly: number; moved: boolean };

export const DeskView: React.FC<{ ctx: ProjectCtx }> = ({ ctx }) => {
  const { seed, links } = ctx;
  const desk = useDesk(seed.notes_from ?? seed.id);
  const surface = useRef<HTMLDivElement>(null);
  const world = useRef<HTMLDivElement>(null);
  const view = useRef<View>({ x: 0, y: 0, k: 1 });
  const [sizes, setSizes] = useState<ReadonlyMap<string, Size>>(new Map());
  const [measured, setMeasured] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [keyword, setKeyword] = useState<string | null>(null);
  const [confirmTidy, setConfirmTidy] = useState(false);
  /** Rearranging: a drag on a card moves the card. Off, a drag anywhere pans the desk. */
  const [arrange, setArrange] = useState(false);

  const cards = useMemo(() => buildDeskCards(seed, links, desk.cards), [seed, links, desk.cards]);
  const labels = useMemo(() => new Map((desk.set?.vocabulary ?? []).map((t) => [t.id, t.label])), [desk.set]);
  const layout = useMemo(() => layoutDesk(cards, seed.themes, sizes), [cards, seed.themes, sizes]);
  const shown = useMemo(() => (ctx.section ? cards.filter((c) => c.entry.theme === ctx.section) : cards), [cards, ctx.section]);
  const piles = useMemo(() => (ctx.section ? layout.piles.filter((p) => p.theme === ctx.section) : layout.piles), [layout, ctx.section]);
  const inQueue = useMemo(() => new Set(ctx.queue.map((q) => q.entry.id)), [ctx.queue]);
  const priorities = useMemo(() => new Map(ctx.all.map((q) => [q.entry.id, q.priority])), [ctx.all]);
  const terms = useMemo(() => keywordCounts(desk.set?.vocabulary ?? [], shown), [desk.set, shown]);
  const ideaCount = useMemo(() => shown.filter((c) => c.kind === "idea").length, [shown]);
  const placeholders = shown.length - ideaCount;
  const works = useMemo(() => new Set(shown.filter((c) => c.kind === "idea").map((c) => c.entry.id)).size, [shown]);
  // A keyword no card on the desk carries any more (another section, a new set of cards) is let go.
  useEffect(() => {
    if (keyword && !terms.some((t) => t.id === keyword)) setKeyword(null);
  }, [keyword, terms]);

  /** Where each card lies now: where the owner put it, else its place in its pile. */
  const places = useMemo(() => {
    const out = new Map<string, Placed>();
    for (const c of shown) {
      const home = layout.positions.get(c.id) ?? { x: 0, y: 0, r: 0 };
      const own = desk.state[c.id];
      out.set(c.id, own && own.x !== null && own.y !== null ? { x: own.x, y: own.y, r: home.r } : home);
    }
    return out;
  }, [shown, layout, desk.state]);
  const placesRef = useRef(places);
  placesRef.current = places;
  const moved = useMemo(() => Object.values(desk.state).some((s) => s.x !== null && s.y !== null), [desk.state]);

  // ---- The view ---------------------------------------------------------------------------

  const apply = useCallback(() => {
    const s = surface.current;
    const w = world.current;
    if (!s || !w) return;
    const v = view.current;
    w.style.transform = `translate(${v.x}px,${v.y}px) scale(${v.k})`;
    const level = levelForScale(v.k);
    if (s.dataset.level !== level) s.dataset.level = level;
    // The desk's dotted mat moves and scales with it.
    let g = 44 * v.k;
    while (g < 16) g *= 4;
    s.style.backgroundSize = `${g}px ${g}px`;
    s.style.backgroundPosition = `${v.x}px ${v.y}px`;
    // Pile labels stay readable however far out: their type grows as the desk shrinks.
    const label = Math.round(22 * Math.min(8, Math.max(1, 0.85 / v.k)));
    if (s.dataset.label !== String(label)) {
      s.dataset.label = String(label);
      w.querySelectorAll<HTMLElement>(".dk-pile-label").forEach((el) => (el.style.fontSize = `${label}px`));
    }
  }, []);

  const glide = useCallback(
    (next: View) => {
      const w = world.current;
      view.current = next;
      if (w && !reducedMotion()) {
        w.classList.add("is-gliding");
        window.setTimeout(() => w.classList.remove("is-gliding"), 260);
      }
      apply();
    },
    [apply]
  );

  const sizeOf = useCallback((c: DeskCard): Size => sizes.get(c.id) ?? estimateSize(c), [sizes]);

  /** Everything on the desk now: the cards where they lie, and the piles' labels. */
  const extent = useCallback(
    (theme?: string): Box => {
      const boxes: Box[] = piles.filter((p) => theme === undefined || p.theme === theme).map((p) => ({ x: p.x, y: p.y, w: p.w, h: LABEL_H }));
      for (const c of shown) {
        const at = placesRef.current.get(c.id);
        if (at && (theme === undefined || c.entry.theme === theme)) boxes.push({ x: at.x, y: at.y, ...sizeOf(c) });
      }
      return boundsOf(boxes, 36) ?? { x: 0, y: 0, w: 1, h: 1 };
    },
    [piles, shown, sizeOf]
  );

  /** Fits the whole desk on the surface; `firstPile` fits only the first pile (how a phone starts, the desk being wide). */
  const fitAll = useCallback(
    (smooth: boolean, firstPile = false) => {
      const s = surface.current;
      if (!s) return;
      // The controls lie over the bottom edge: the fit leaves them a strip.
      const next = fitView(extent(firstPile ? piles[0]?.theme : undefined), s.clientWidth, s.clientHeight - 44, isPhone() ? 10 : 24);
      if (smooth) glide(next);
      else {
        view.current = next;
        apply();
      }
    },
    [extent, piles, glide, apply]
  );

  const zoomBy = (f: number) => {
    const s = surface.current;
    if (s) glide(zoomAbout(view.current, s.clientWidth / 2, s.clientHeight / 2, f));
  };

  // Measure the cards once they are drawn (and again when the fonts arrive): the piles are laid out
  // from real heights, so no card is cut short and none overlaps.
  const measure = useCallback(() => {
    const w = world.current;
    if (!w) return;
    const next = new Map<string, Size>();
    let changed = false;
    w.querySelectorAll<HTMLElement>(".dk-card").forEach((el) => {
      const id = el.dataset.id!;
      const size = { w: el.offsetWidth, h: el.offsetHeight };
      next.set(id, size);
      const old = sizes.get(id);
      if (!old || old.w !== size.w || old.h !== size.h) changed = true;
    });
    if (changed || next.size !== sizes.size) setSizes(next);
    setMeasured(true);
  }, [sizes]);
  const measureRef = useRef(measure);
  measureRef.current = measure;
  useLayoutEffect(() => {
    measureRef.current();
  }, [shown, labels, ctx.all]);
  useEffect(() => {
    let live = true;
    void document.fonts?.ready.then(() => live && measureRef.current());
    return () => {
      live = false;
    };
  }, []);

  // Fit the desk when it is first laid out, and when the section or the set of cards changes.
  // The fit waits until every card on the desk has been measured, so it frames the piles as they will lie.
  const fitKey = `${seed.id}|${ctx.section ?? ""}|${desk.status}|${cards.length}`;
  const fitted = useRef("");
  useLayoutEffect(() => {
    if (!measured || fitted.current === fitKey || !shown.every((c) => sizes.has(c.id))) return;
    fitted.current = fitKey;
    fitAll(false, isPhone());
  });
  useLayoutEffect(() => {
    // New labels are drawn at the size the current zoom gives the others.
    if (surface.current) delete surface.current.dataset.label;
    apply();
  }, [apply, piles]);

  // ---- Opening a card ------------------------------------------------------------------------

  const cardEl = (id: string): HTMLElement | null => world.current?.querySelector<HTMLElement>(`.dk-card[data-id="${CSS.escape(id)}"]`) ?? null;

  /** Pans just far enough to bring a card wholly onto the surface. */
  const reveal = useCallback(
    (id: string) => {
      const s = surface.current;
      const el = cardEl(id);
      if (!s || !el) return;
      s.scrollLeft = 0;
      s.scrollTop = 0;
      const a = s.getBoundingClientRect();
      const b = el.getBoundingClientRect();
      const pad = 16;
      let dx = 0;
      let dy = 0;
      if (b.width > a.width - pad * 2) dx = a.left + a.width / 2 - (b.left + b.width / 2);
      else if (b.left < a.left + pad) dx = a.left + pad - b.left;
      else if (b.right > a.right - pad) dx = a.right - pad - b.right;
      if (b.height > a.height - pad * 2) dy = a.top + pad - b.top;
      else if (b.top < a.top + pad) dy = a.top + pad - b.top;
      else if (b.bottom > a.bottom - pad) dy = a.bottom - pad - b.bottom;
      if (dx || dy) glide({ ...view.current, x: view.current.x + dx, y: view.current.y + dy });
    },
    [glide]
  );

  const drawer = useRef<HTMLElement>(null);
  const lastOpen = useRef<string | null>(null);
  const close = useCallback(() => {
    const id = lastOpen.current;
    setOpenId(null);
    if (id) cardEl(id)?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    if (!openId) return;
    lastOpen.current = openId;
    drawer.current?.focus({ preventScroll: true });
    // The drawer takes room from the surface: wait for that, then bring the card back into sight.
    const t = window.setTimeout(() => !isPhone() && reveal(openId), 40);
    return () => window.clearTimeout(t);
  }, [openId, reveal]);
  // A card that is no longer on the desk (another section, another project) closes its drawer.
  const openCard = openId ? shown.find((c) => c.id === openId) ?? null : null;
  useEffect(() => {
    if (openId && !openCard) setOpenId(null);
  }, [openId, openCard]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      // An open menu (the priority chip's) takes the key first.
      if (document.querySelector(".dk-drawer .proj-menu")) return;
      if (confirmTidy) setConfirmTidy(false);
      else if (openId) close();
      else if (keyword) setKeyword(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openId, keyword, confirmTidy, close]);

  // ---- Pointer: pan, pinch, drag a card, click -------------------------------------------------

  const live = useRef({ move: desk.move, open: setOpenId, pick: setKeyword, arrange });
  live.current = { move: desk.move, open: setOpenId, pick: setKeyword, arrange };
  useEffect(() => {
    const s = surface.current;
    if (!s) return;
    const ptrs = new Map<number, { x: number; y: number }>();
    let gesture: Gesture | null = null;
    const at = new Map<string, Placed>();
    const point = (e: { clientX: number; clientY: number }) => {
      const r = s.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const p = point(e);
      view.current = zoomAbout(view.current, p.x, p.y, Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0016)));
      apply();
    };
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0 && e.pointerType === "mouse") return;
      s.setPointerCapture(e.pointerId);
      ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (ptrs.size === 2) {
        const [a, b] = [...ptrs.values()];
        // A second finger turns a drag into a pinch; a card being dragged stays where it has got to.
        if (gesture && gesture.type === "card" && gesture.moved && gesture.id) {
          const p = at.get(gesture.id);
          if (p) live.current.move(gesture.id, p.x, p.y);
          gesture.el?.classList.remove("is-dragging");
        }
        gesture = { type: "pinch", d: Math.hypot(a.x - b.x, a.y - b.y) };
        return;
      }
      const target = e.target as HTMLElement;
      const el = target.closest<HTMLElement>(".dk-card");
      // A keyword is a control only where it is drawn as one: on the mid and near faces.
      const kw = s.dataset.level === "far" ? null : target.closest<HTMLElement>("[data-kw]")?.dataset.kw ?? null;
      gesture = { type: el && live.current.arrange ? "card" : "pan", el, id: el?.dataset.id ?? null, kw, sx: e.clientX, sy: e.clientY, lx: e.clientX, ly: e.clientY, moved: false };
    };
    const onMove = (e: PointerEvent) => {
      if (!ptrs.has(e.pointerId) || !gesture) return;
      ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (gesture.type === "pinch") {
        if (ptrs.size < 2) return;
        const [a, b] = [...ptrs.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        const p = point({ clientX: (a.x + b.x) / 2, clientY: (a.y + b.y) / 2 });
        view.current = zoomAbout(view.current, p.x, p.y, d / gesture.d);
        gesture.d = d;
        return apply();
      }
      if (!gesture.moved && Math.hypot(e.clientX - gesture.sx, e.clientY - gesture.sy) < 5) return;
      const dx = e.clientX - gesture.lx;
      const dy = e.clientY - gesture.ly;
      gesture.moved = true;
      gesture.lx = e.clientX;
      gesture.ly = e.clientY;
      if (gesture.type === "pan" || !gesture.id || !gesture.el) {
        s.classList.add("is-panning");
        view.current = { ...view.current, x: view.current.x + dx, y: view.current.y + dy };
        return apply();
      }
      const from = at.get(gesture.id) ?? placesRef.current.get(gesture.id);
      if (!from) return;
      const next = { ...from, x: from.x + dx / view.current.k, y: from.y + dy / view.current.k };
      at.set(gesture.id, next);
      gesture.el.classList.add("is-dragging");
      gesture.el.style.transform = `translate(${next.x}px,${next.y}px) rotate(${next.r}deg)`;
    };
    const onEnd = (e: PointerEvent) => {
      if (!ptrs.has(e.pointerId)) return;
      ptrs.delete(e.pointerId);
      const g = gesture;
      if (!g) return;
      if (g.type === "pinch") {
        if (ptrs.size === 0) gesture = null;
        return;
      }
      gesture = null;
      s.classList.remove("is-panning");
      if (!g.id) return;
      g.el?.classList.remove("is-dragging");
      const p = at.get(g.id);
      at.delete(g.id);
      if (g.moved && p) live.current.move(g.id, p.x, p.y);
      else if (!g.moved && e.type === "pointerup") {
        if (g.kw) live.current.pick((k) => (k === g.kw ? null : g.kw));
        else live.current.open(g.id);
      }
    };
    s.addEventListener("wheel", onWheel, { passive: false });
    s.addEventListener("pointerdown", onDown);
    s.addEventListener("pointermove", onMove);
    s.addEventListener("pointerup", onEnd);
    s.addEventListener("pointercancel", onEnd);
    return () => {
      s.removeEventListener("wheel", onWheel);
      s.removeEventListener("pointerdown", onDown);
      s.removeEventListener("pointermove", onMove);
      s.removeEventListener("pointerup", onEnd);
      s.removeEventListener("pointercancel", onEnd);
    };
  }, [apply]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const el = (e.target as HTMLElement).closest<HTMLElement>(".dk-card");
    if (!el?.dataset.id) return;
    e.preventDefault();
    setOpenId(el.dataset.id);
  };

  /** The other cards of the same paper light up with the one under the pointer or the focus. */
  const lit = useRef<string | null>(null);
  const lightSiblings = (target: EventTarget, on: boolean) => {
    const paper = (on && (target as HTMLElement).closest<HTMLElement>(".dk-card")?.dataset.paper) || null;
    if (paper === lit.current) return;
    lit.current = paper;
    world.current?.querySelectorAll<HTMLElement>(".dk-card.is-sib").forEach((el) => el.classList.remove("is-sib"));
    if (paper) world.current?.querySelectorAll<HTMLElement>(`.dk-card[data-paper="${CSS.escape(paper)}"]`).forEach((el) => el.classList.add("is-sib"));
  };

  const picked = keyword ? terms.find((t) => t.id === keyword) : undefined;

  return (
    <div className="dk-root">
      <div className="dk-bar">
        <span className="dk-count" role="status">
          {picked
            ? `${picked.count} of ${ideaCount} cards carry “${picked.label}”`
            : ideaCount > 0
              ? `${ideaCount} ${ideaCount === 1 ? "idea" : "ideas"} from ${works} ${works === 1 ? "work" : "works"}${placeholders ? ` · ${placeholders} without a card` : ""}`
              : `${shown.length} ${shown.length === 1 ? "work" : "works"}`}
        </span>
        {terms.length > 0 && (
          <div className="dk-terms" role="group" aria-label="Keywords, most used first. Pick one to dim the other cards.">
            {picked && (
              <button type="button" className="dk-term dk-term-clear" onClick={() => setKeyword(null)}>
                Show all
              </button>
            )}
            {terms.map((t) => (
              <button key={t.id} type="button" className="dk-term" aria-pressed={keyword === t.id} onClick={() => setKeyword(keyword === t.id ? null : t.id)}>
                {t.label} <span className="dk-term-n">{t.count}</span>
              </button>
            ))}
          </div>
        )}
      </div>
      <DeskNotices desk={desk} ideaCount={desk.cards.length} />
      <div className="dk-stage">
        <div className="dk-surface-wrap">
          <div
            className={arrange ? "dk-surface is-arranging" : "dk-surface"}
            ref={surface}
            data-level="far"
            onKeyDown={onKeyDown}
            onPointerOver={(e) => lightSiblings(e.target, true)}
            onPointerLeave={(e) => lightSiblings(e.target, false)}
            onFocus={(e) => {
              lightSiblings(e.target, true);
              const id = (e.target as HTMLElement).closest<HTMLElement>(".dk-card")?.dataset.id;
              // Only the keyboard's focus pans: a click must not move the desk under the pointer.
              if (id && (e.target as HTMLElement).matches(":focus-visible")) reveal(id);
            }}
            onBlur={(e) => lightSiblings(e.target, false)}
          >
            <div className={`dk-world ${measured ? "" : "is-measuring"}`} ref={world}>
              {piles.map((p) => (
                <div key={p.theme} className="dk-pile-label" style={{ left: p.x, top: p.y + LABEL_H - 22, maxWidth: Math.max(p.w, 520) }}>
                  <b>{p.code}</b>
                  {p.title !== p.code && <span>{p.title}</span>}
                  <i>{p.count}</i>
                </div>
              ))}
              {shown.map((c) => {
                const at = places.get(c.id)!;
                const kind: RingKind = c.kind === "idea" ? effectiveRing(c.weight, desk.state[c.id]?.ring) : "none";
                const dim = !inQueue.has(c.entry.id) || (!!keyword && !(c.idea?.keywords.includes(keyword) ?? false));
                return <DeskCardView key={c.id} card={c} x={at.x} y={at.y} r={at.r} ring={kind} dim={dim} open={openId === c.id} priority={priorities.get(c.entry.id) ?? c.entry.priority} keyword={keyword} labels={labels} />;
              })}
            </div>
          </div>
          <div className="dk-tools" role="group" aria-label="Desk controls">
            <button type="button" className="dk-tool dk-tool-sq" onClick={() => zoomBy(1 / 1.4)} title="Zoom out" aria-label="Zoom out">
              −
            </button>
            <button type="button" className="dk-tool dk-tool-sq" onClick={() => zoomBy(1.4)} title="Zoom in" aria-label="Zoom in">
              +
            </button>
            <button type="button" className="dk-tool" onClick={() => fitAll(true)} title="Fit every card on the screen">
              Whole desk
            </button>
            <button type="button" className="dk-tool dk-tool-mode" aria-pressed={arrange} onClick={() => setArrange((on) => !on)} title={arrange ? "Stop rearranging: a drag moves the desk again" : "Rearrange: drag cards to move them. When off, a drag anywhere moves the desk."}>
              {arrange ? "Done" : "Rearrange"}
            </button>
            {confirmTidy ? (
              <span className="dk-confirm" role="group" aria-label="Tidy up">
                Put every card back in its pile?
                <button
                  type="button"
                  className="dk-tool dk-tool-go"
                  autoFocus
                  onClick={() => {
                    desk.clearPositions();
                    setConfirmTidy(false);
                  }}
                >
                  Tidy up
                </button>
                <button type="button" className="dk-tool" onClick={() => setConfirmTidy(false)}>
                  Cancel
                </button>
              </span>
            ) : (
              <button type="button" className="dk-tool" disabled={!moved} onClick={() => setConfirmTidy(true)} title={moved ? "Put every card you moved back in its pile. Your key rings are kept." : "No card has been moved"}>
                Tidy up
              </button>
            )}
          </div>
        </div>
        {openCard && (
          <DeskDrawer
            key={openCard.id}
            ref={drawer}
            ctx={ctx}
            desk={desk}
            card={openCard}
            siblings={shown.filter((c) => c.entry.id === openCard.entry.id)}
            labels={labels}
            keyword={keyword}
            priority={priorities.get(openCard.entry.id) ?? openCard.entry.priority}
            onKeyword={(k) => setKeyword(keyword === k ? null : k)}
            onOpen={setOpenId}
            onClose={close}
          />
        )}
      </div>
    </div>
  );
};

/** The quiet lines under the bar: no cards yet, a failed load, where the arrangement is kept. */
const DeskNotices: React.FC<{ desk: Desk; ideaCount: number }> = ({ desk, ideaCount }) => {
  const [passcode, setPasscode] = useState("");
  return (
    <>
      {desk.status === "loading" && (
        <p className="dk-line" role="status">
          Loading the idea cards...
        </p>
      )}
      {desk.status === "error" && (
        <p className="dk-line dk-line-bad" role="alert">
          The idea cards could not be loaded, so each work shows as a plain card.{" "}
          <button type="button" className="tab-btn" onClick={desk.retry}>
            Try again
          </button>
        </p>
      )}
      {desk.status === "ready" && ideaCount === 0 && (
        <p className="dk-line">
          No idea cards for this list yet, so each work shows as a plain card. Cards are added with <code>lit cards put</code>.
        </p>
      )}
      {desk.saved === "passcode" && (
        <form
          className="dk-line dk-line-bad dk-passcode"
          role="alert"
          onSubmit={(e) => {
            e.preventDefault();
            if (passcode.trim()) {
              desk.submitPasscode(passcode.trim());
              setPasscode("");
            }
          }}
        >
          <span>Enter the sync passcode to save your arrangement and rings. They are kept in this browser meanwhile.</span>
          <input className="search-input" type="password" aria-label="Sync passcode" placeholder="Passcode" value={passcode} onChange={(e) => setPasscode(e.target.value)} />
          <button className="tab-btn" type="submit">
            Save
          </button>
        </form>
      )}
      {desk.saved === "error" && (
        <p className="dk-line dk-line-bad" role="status">
          Your arrangement and rings could not be saved to the database. They are kept in this browser and sent with your next change.
        </p>
      )}
    </>
  );
};

interface DrawerProps {
  ctx: ProjectCtx;
  desk: Desk;
  card: DeskCard;
  siblings: DeskCard[];
  labels: ReadonlyMap<string, string>;
  keyword: string | null;
  priority: Priority;
  onKeyword: (id: string) => void;
  onOpen: (id: string) => void;
  onClose: () => void;
}

/** The drawer beside the desk: the passage in context, the idea, the ring, and the ways into the paper. */
const DeskDrawer = React.forwardRef<HTMLElement, DrawerProps>(function DeskDrawer({ ctx, desk, card, siblings, labels, keyword, priority, onKeyword, onOpen, onClose }, ref) {
  const e = card.entry;
  const idea = card.idea;
  const [detail, setDetail] = useState<{ state: "loading" | "failed" } | { state: "ok"; data: IdeaCardDetail }>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  const mark = useRef<HTMLElement>(null);
  const project = ctx.seed.notes_from ?? ctx.seed.id;
  const cardId = idea?.id ?? null;
  useEffect(() => {
    if (!cardId) return;
    let live = true;
    setDetail({ state: "loading" });
    void loadCardDetail(project, cardId).then((d) => live && setDetail(d ? { state: "ok", data: d } : { state: "failed" }));
    return () => {
      live = false;
    };
  }, [project, cardId, attempt]);
  const context = detail.state === "ok" ? detail.data.context : null;
  useEffect(() => {
    // Bring the quotation to the middle of its own box, without scrolling the drawer.
    const m = mark.current;
    const box = m?.parentElement;
    if (context && m && box) box.scrollTop = m.offsetTop - (box.clientHeight - m.offsetHeight) / 2;
  }, [context]);

  const theme = ctx.seed.themes.find((t) => t.id === e.theme);
  const own = desk.state[card.id]?.ring ?? null;
  const start = detail.state === "ok" ? detail.data.card.start : null;
  const stale = idea ? (detail.state === "ok" ? detail.data.card.stale : idea.stale) : false;
  const canOpenText = !!idea && idea.source === "text" && !!ctx.onOpenReader;
  const set = desk.set;

  return (
    <aside className="dk-drawer" ref={ref} tabIndex={-1} aria-label={idea ? "Idea card" : "Work without an idea card"}>
      <header className="dk-d-head">
        <div className="dk-d-top">
          <span className="dk-d-tags">
            {theme && <span className="dk-d-theme">{sectionLabel(theme)}</span>}
            <PriorityChip priority={priority} listPriority={e.priority} disabled={ctx.locked} onChange={(p) => ctx.store.setPriority(e.id, p)} />
          </span>
          <button type="button" className="tab-btn" onClick={onClose} title="Close (Esc)">
            Close
          </button>
        </div>
        <h3 className="dk-d-title">{e.title}</h3>
        <div className="dk-d-cite">
          {e.authors} ({e.year}){e.container ? `. ${e.container}` : ""}
        </div>
        {siblings.length > 1 && (
          <div className="dk-d-sibs" role="group" aria-label="Cards from this paper">
            <span>Cards from this paper</span>
            {siblings.map((s) => (
              <button key={s.id} type="button" className="dk-d-sib" aria-pressed={s.id === card.id} onClick={() => onOpen(s.id)} title={s.idea?.idea}>
                {s.sibling}
              </button>
            ))}
          </div>
        )}
      </header>
      <div className="dk-d-body">
        {idea ? (
          <>
            <section aria-label="The idea">
              <p className="dk-d-idea">{idea.idea}</p>
              <div className="dk-d-kws">
                {idea.keywords.map((k) => (
                  <button key={k} type="button" className="dk-term" aria-pressed={keyword === k} onClick={() => onKeyword(k)} title="Dim the cards that do not carry this keyword">
                    {labels.get(k) ?? k}
                  </button>
                ))}
              </div>
            </section>
            <section className="dk-d-ring" aria-label="Key idea ring">
              <div className="dk-seg" role="group" aria-label="Is this a key idea for you?">
                <button type="button" aria-pressed={own === "key"} onClick={() => desk.setRing(card.id, "key")} title="Ring this card in red as one of your key ideas">
                  Key idea
                </button>
                <button type="button" aria-pressed={own === "none"} onClick={() => desk.setRing(card.id, "none")} title="No ring, whatever the agent draft suggests">
                  Not key
                </button>
                <button type="button" aria-pressed={own === null} onClick={() => desk.setRing(card.id, null)} title="Leave it to the agent draft's suggestion">
                  As suggested
                </button>
              </div>
              <p className="dk-d-faint">
                {idea.weight === "key" ? "The agent draft suggests this as a key idea (dashed grey ring)." : `The agent draft marks this as ${idea.weight === "support" ? "supporting" : "background"}.`} The red ring is yours alone.
              </p>
            </section>
            <section aria-label="The passage in context">
              <h4 className="dk-d-h">
                The passage{(context?.page ?? idea.page) ? ` · p. ${context?.page ?? idea.page}` : ""}
                {idea.source === "abstract" ? " · from the abstract" : ""}
              </h4>
              <div className="dk-d-passage">
                {context ? (
                  <>
                    <span className="dk-d-around">{readableQuote(context.before, true)}</span>
                    <mark ref={mark}>{readableQuote(context.quote, true)}</mark>
                    <span className="dk-d-around">{readableQuote(context.after, true)}</span>
                  </>
                ) : (
                  <mark>{readableQuote(idea.quote)}</mark>
                )}
              </div>
              {detail.state === "loading" && <p className="dk-d-faint">Loading the text around it...</p>}
              {detail.state === "failed" && (
                <p className="dk-d-faint">
                  The text around the quotation could not be loaded.{" "}
                  <button type="button" className="proj-linkbtn" onClick={() => setAttempt((a) => a + 1)}>
                    Try again
                  </button>
                </p>
              )}
              {detail.state === "ok" && !context && (
                <p className="dk-d-faint">{idea.source === "abstract" ? "Quoted from the abstract: there is no full text to show around it." : stale ? "The paper's text has changed since this card was made, so the quotation is shown without the text around it." : "The text around the quotation is not available."}</p>
              )}
            </section>
          </>
        ) : (
          <p className="dk-d-faint">No idea card for this work yet.</p>
        )}
        {e.notes.length > 0 && (
          <section aria-label="The list's notes">
            <h4 className="dk-d-h">The list's notes</h4>
            <ListNotes entry={e} />
          </section>
        )}
        <div className="dk-d-actions">
          {canOpenText && (
            <button type="button" className="tab-btn active" disabled={detail.state === "loading"} onClick={() => ctx.onOpenReader?.(idea!.paper_id, stale ? null : start)} title="Open the paper's full text at this passage">
              Open in full text
            </button>
          )}
          <button type="button" className="tab-btn" onClick={() => ctx.openRead(e.id)} title="Open this work in the Read view, with your notes">
            Open in Read view
          </button>
        </div>
        {idea && (
          <p className="dk-d-prov">
            Agent draft{set?.model ? ` · ${set.model}` : ""}
            {shortDate(set?.created_at ?? null) ? ` · ${shortDate(set?.created_at ?? null)}` : ""}. The quotation is the paper's own words; the keywords, the idea line and the suggestion are the agent's.
          </p>
        )}
      </div>
    </aside>
  );
});
