// The Write tab's two assistants, from the browser's side (api/_routes/write-assist.js): the one that edits
// works on a copy of the draft, turn by turn, and the draft changes only once it is done; the second
// reader then checks what was done against what was asked.
import { applyOps, blockMarkdown, draftForAssistant, writeId, type WriteBlock, type WriteChange, type WriteOp, type WriteStep } from "@lit-workbench/core/write";
import type { PaperNode } from "../types.ts";
import { isSignedOut } from "./signedOut.ts";
import { syncPasscodeHeaders } from "./syncAuth.ts";

export class PasscodeNeeded extends Error {}
export class NotConfigured extends Error {}

type Content = Record<string, unknown> & { type: string };
type Message = { role: "user" | "assistant"; content: string | Content[] };
const MAX_TURNS = 24;

async function post(body: unknown, signal?: AbortSignal, passcode?: string): Promise<Record<string, unknown>> {
  const res = await fetch("/api/write-assist", { method: "POST", signal, headers: { "Content-Type": "application/json", ...syncPasscodeHeaders(passcode) }, body: JSON.stringify(body) });
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (isSignedOut(res)) throw new Error("Signed out: reload to sign in.");
  if (res.status === 401) throw new PasscodeNeeded("Enter the sync passcode to ask the assistant.");
  if (data?.configured === false) throw new NotConfigured("No API key on this site.");
  if (!res.ok || !data) throw new Error(typeof data?.error === "string" ? data.error : `The assistant did not answer (HTTP ${res.status}).`);
  return data;
}

export async function assistConfigured(): Promise<boolean> {
  try {
    const res = await fetch("/api/write-assist");
    const data = (await res.json()) as { configured?: boolean };
    return res.ok && data.configured === true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// The library, as the assistant may search it
// ---------------------------------------------------------------------------------------------

export interface OwnHighlight {
  paper_id: string;
  quote: string;
  comment: string | null;
  page: number | null;
}

const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const termsOf = (q: string) => [...new Set(fold(q).match(/[\p{L}\p{N}]{2,}/gu) ?? [])].filter((t) => !/^(the|and|for|with|from|that|this|are|was|et|al|of|in|on|to|by|an|is|or)$/.test(t));

/** Library papers that answer a query, with your highlights on them, as text for the assistant. Screening candidates are left out. */
export function searchLibrary(query: string, papers: readonly PaperNode[], highlights: readonly OwnHighlight[], limit = 8): string {
  const terms = termsOf(query);
  if (!terms.length) return "Give a few words to search for.";
  const marks = new Map<string, OwnHighlight[]>();
  for (const h of highlights) marks.set(h.paper_id, [...(marks.get(h.paper_id) ?? []), h]);
  const found = papers
    .filter((p) => !p.candidate)
    .map((p) => {
      const parts: [string, number][] = [
        [fold(p.title), 4],
        [fold(`${p.authors.join(" ")} ${p.year ?? ""}`), 4],
        [fold(p.abstract ?? ""), 1],
        [fold((marks.get(p.id) ?? []).map((h) => `${h.quote} ${h.comment ?? ""}`).join(" ")), 2],
      ];
      let score = 0;
      let hit = 0;
      for (const t of terms) {
        const best = Math.max(...parts.map(([text, w]) => (text.includes(t) ? w : 0)));
        if (best) hit++;
        score += best;
      }
      return { p, score: score * (hit / terms.length), hit };
    })
    .filter((f) => f.hit >= Math.ceil(terms.length / 2))
    .sort((a, b) => b.score - a.score || (b.p.year ?? 0) - (a.p.year ?? 0))
    .slice(0, limit);
  if (!found.length) return "Nothing in the library matches. Do not cite a work for this from memory.";
  return found
    .map(({ p }) => {
      const own = (marks.get(p.id) ?? [])
        .map((h) => ({ h, n: terms.filter((t) => fold(`${h.quote} ${h.comment ?? ""}`).includes(t)).length }))
        .sort((a, b) => b.n - a.n)
        .slice(0, 5)
        .map(({ h }) => `  Highlighted${h.page ? ` (p. ${h.page})` : ""}: "${h.quote.slice(0, 500)}"${h.comment ? ` Writer's comment: ${h.comment.slice(0, 300)}` : ""}`);
      return [`${p.authors.join(", ") || "Unknown author"} (${p.year ?? "n.d."}). ${p.title}.${p.venue ? ` ${p.venue}.` : ""}${p.doi ? ` doi:${p.doi}` : ""}`, p.abstract ? `  Abstract: ${p.abstract.slice(0, 1500)}` : "  No abstract.", ...own].join("\n");
    })
    .join("\n\n");
}

let highlightsOnce: Promise<OwnHighlight[]> | null = null;
/** Your highlights and comments, read once a visit, when the assistant first searches. */
export function ownHighlights(): Promise<OwnHighlight[]> {
  highlightsOnce ??= fetch("/api/own-feed")
    .then((r) => r.json())
    .then((d: { highlights?: OwnHighlight[] }) => (Array.isArray(d.highlights) ? d.highlights : []))
    .catch(() => {
      highlightsOnce = null;
      return [];
    });
  return highlightsOnce;
}

// ---------------------------------------------------------------------------------------------
// The assistant that edits
// ---------------------------------------------------------------------------------------------

export interface AssistInput {
  title: string;
  blocks: WriteBlock[];
  request: string;
  /** What was selected when asking, and the blocks it is in. */
  about?: { text: string; ids: string[] };
  canDelete: boolean;
  /** Earlier requests and replies on this draft, oldest first. */
  earlier: { request: string; reply: string }[];
  papers: readonly PaperNode[];
  onLog: (lines: string[]) => void;
  signal: AbortSignal;
  passcode?: string;
}
export interface AssistResult {
  step: Pick<WriteStep, "id" | "at" | "log" | "reply" | "model" | "seconds">;
  blocks: WriteBlock[];
  why: Map<string, string>;
}

const esc = (s: string) => s.replace(/<(?=\/?(?:draft|selected|request)\b)/gi, "&lt;");

export function firstMessage(i: Pick<AssistInput, "title" | "blocks" | "request" | "about">): string {
  return [
    `<draft title="${esc(i.title || "Untitled").replace(/"/g, "'")}">\n${esc(draftForAssistant(i.blocks)) || "(empty)"}\n</draft>`,
    i.about ? `<selected blocks="${i.about.ids.join(" ")}">\n${esc(i.about.text)}\n</selected>\nThe request is about the selected words only.` : "",
    `<request>\n${esc(i.request)}\n</request>`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

const short = (s: string, n = 60) => (s.length > n ? `${s.slice(0, n).trimEnd()}…` : s);

/** One tool call as an edit, or null when it is not one. */
export function toOp(name: string, input: unknown): WriteOp | null {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const s = (k: string) => (typeof i[k] === "string" ? (i[k] as string) : "");
  if (name === "replace_block") return { op: "replace", id: s("id"), text: s("text"), why: s("why") };
  if (name === "insert_after") return { op: "insert", after: s("after"), text: s("text"), why: s("why") };
  if (name === "delete_block") return { op: "delete", id: s("id"), why: s("why") };
  return null;
}

export async function runAssist(i: AssistInput): Promise<AssistResult> {
  const began = Date.now();
  const id = writeId(8);
  const why = new Map<string, string>();
  const log: string[] = ["Read the draft"];
  const say = (line: string) => {
    log.push(line);
    i.onLog([...log]);
  };
  i.onLog([...log]);
  let blocks = i.blocks;
  let model = "";
  // Only ever added to: the model refuses a conversation whose earlier turns were edited.
  const messages: Message[] = [
    ...i.earlier.flatMap((e): Message[] => [
      { role: "user", content: `<request>\n${esc(e.request)}\n</request>` },
      { role: "assistant", content: e.reply },
    ]),
    { role: "user", content: firstMessage(i) },
  ];
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const a = await post({ mode: "turn", messages, can_delete: i.canDelete }, i.signal, turn === 0 ? i.passcode : undefined);
    const content = a.content as Content[];
    model = String(a.model ?? model);
    messages.push({ role: "assistant", content });
    const calls = content.filter((b) => b.type === "tool_use");
    if (a.stop_reason !== "tool_use" || !calls.length) {
      const reply = content.filter((b) => b.type === "text").map((b) => String(b.text)).join("\n\n").trim();
      return { step: { id, at: new Date().toISOString(), log, reply: reply || "Done.", model, seconds: Math.round((Date.now() - began) / 1000) }, blocks, why };
    }
    const results: Content[] = [];
    for (const c of calls) {
      const op = toOp(String(c.name), c.input);
      let text: string;
      let ok = true;
      if (op) {
        const target = op.op === "insert" ? null : blocks.find((b) => b.id === op.id);
        const r = applyOps(blocks, [op], { step: id, canDelete: i.canDelete });
        blocks = r.blocks;
        r.why.forEach((v, k) => why.set(k, v));
        ({ ok, message: text } = r.results[0]!);
        const words = short(target ? target.runs.map((x) => x.t).join("") : op.op === "insert" ? op.text.replace(/\s+/g, " ") : "");
        say(ok ? `${op.op === "replace" ? "Changed" : op.op === "insert" ? "Added" : "Removed"} “${words}”` : `Could not ${op.op}: ${text}`);
      } else if (c.name === "search_library") {
        const q = String((c.input as { query?: unknown })?.query ?? "");
        say(`Searched your library for “${short(q)}”`);
        text = searchLibrary(q, i.papers, await ownHighlights());
      } else {
        ok = false;
        text = `There is no tool called ${String(c.name)}.`;
      }
      results.push({ type: "tool_result", tool_use_id: c.id, content: text, ...(ok ? {} : { is_error: true }) });
    }
    messages.push({ role: "user", content: results });
    i.signal.throwIfAborted();
  }
  throw new Error("The assistant took too many steps, so nothing was changed. Ask for less at once.");
}

// ---------------------------------------------------------------------------------------------
// The second reader
// ---------------------------------------------------------------------------------------------

/** Asks the second reader about a step. It is given the request and the changes, not what the first assistant said of them. */
export async function runCheck(step: WriteStep, before: readonly WriteBlock[], opts: { signal?: AbortSignal; passcode?: string } = {}): Promise<unknown> {
  const side = (b: WriteChange["before"]) => (b ? blockMarkdown(b) : undefined);
  const a = await post(
    { mode: "check", request: step.request, about: step.about, outline: draftForAssistant(before), changes: step.changes.map((c) => ({ id: c.id, before: side(c.before), after: side(c.after) })) },
    opts.signal,
    opts.passcode
  );
  return a.check;
}
