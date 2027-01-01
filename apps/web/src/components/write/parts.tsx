// The small pieces of the Write tab: the donut, a change with its words marked, a draft set as plain text.
import React from "react";
import { blockText, diffWords, listNumbers, percents, type WriteBlock, type WriteRun, type WriteShare } from "@lit-workbench/core/write";

export const when = (iso: string): string => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const today = d.toDateString() === new Date().toDateString();
  return d.toLocaleString("en-GB", today ? { hour: "2-digit", minute: "2-digit" } : { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
};

export const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString("en-GB")} ${n === 1 ? one : many}`;

export const Donut: React.FC<{ share: WriteShare; size?: number }> = ({ share, size = 18 }) => {
  const p = percents(share);
  const r = 7;
  const round = 2 * Math.PI * r;
  let at = 0;
  return (
    <svg className="w-donut" width={size} height={size} viewBox="0 0 20 20" aria-hidden="true">
      <circle cx="10" cy="10" r={r} fill="none" stroke="var(--w-src-soft)" strokeWidth="4.5" />
      {(["ai", "you"] as const).map((who) => {
        const len = (p[who] / 100) * round;
        const arc = <circle key={who} cx="10" cy="10" r={r} fill="none" stroke={`var(--w-${who})`} strokeWidth="4.5" strokeDasharray={`${len} ${round - len}`} strokeDashoffset={-at} transform="rotate(-90 10 10)" />;
        at += len;
        return arc;
      })}
    </svg>
  );
};

/** One side of a changed block, with the words that differ from the other side marked. */
/** The stretch of a block's text from one letter to another, split by who wrote it. */
function authored(block: WriteBlock, from: number, to: number): Pick<WriteRun, "t" | "by">[] {
  let at = 0;
  return block.runs.flatMap((r) => {
    const t = r.t.slice(Math.max(0, from - at), Math.max(0, to - at));
    at += r.t.length;
    return t ? [{ t, by: r.by }] : [];
  });
}

export const DiffSide: React.FC<{ before: WriteBlock | null; after: WriteBlock | null; side: "before" | "after" }> = ({ before, after, side }) => {
  const [a, b] = [blockText(before), blockText(after)];
  if (!before || !after) return <>{side === "before" ? a : b}</>;
  const parts = diffWords(a, b).filter((p) => p.op !== (side === "before" ? "+" : "-"));
  let at = 0;
  return (
    <>
      {parts.map((p, i) => {
        const from = at;
        at += p.t.length;
        if (p.op === "=") return <React.Fragment key={i}>{p.t}</React.Fragment>;
        if (side === "before") return <del key={i}>{p.t}</del>;
        return authored(after, from, at).map((r, j) => <ins key={`${i}.${j}`} className={`is-${r.by}`}>{r.t}</ins>);
      })}
    </>
  );
};

const TAG = { h1: "h1", h2: "h2", h3: "h3", p: "p", quote: "blockquote", ul: "p", ol: "p" } as const;

/** A draft to read, not to edit: an earlier version of it. */
export const BlocksView: React.FC<{ blocks: readonly WriteBlock[] }> = ({ blocks }) => {
  const numbers = listNumbers(blocks);
  return (
    <div className="w-doc w-static">
      {blocks.map((b) => {
        const Tag = TAG[b.k];
        const list = b.k === "ul" || b.k === "ol";
        return (
          <Tag key={b.id} className={list ? "w-item" : undefined} style={list ? { marginLeft: `${1.5 * ((b.d ?? 0) + 1)}em` } : undefined}>
            {list && <span className="w-bullet">{b.k === "ul" ? "•" : `${numbers.get(b.id)}.`}</span>}
            {b.runs.map((r, i) => {
              const f = r.f ?? "";
              return (
                <span key={i} {...(r.by === "you" ? { className: "w-you" } : { "data-by": r.by })} style={{ fontWeight: f.includes("b") ? 700 : undefined, fontStyle: f.includes("i") ? "italic" : undefined, textDecoration: [f.includes("u") && "underline", f.includes("s") && "line-through"].filter(Boolean).join(" ") || undefined, whiteSpace: "pre-line" }}>
                  {r.t}
                </span>
              );
            })}
          </Tag>
        );
      })}
    </div>
  );
};
