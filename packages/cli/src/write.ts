// The drafts of the Write tab from the command line (`lit write list|show|new|edit|check`), so that Claude
// in the owner's project can work on a draft the way the tab's own assistant does (docs/specs/write.md):
// block by block, with a reason for each change, recorded as a step of its own. The open page picks it up.
//
// The drafts live in the database only. `edit` refuses a locked block, a removal the owner switched off and
// an edit made from an old reading of a block; nothing is saved over work it has not seen.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import {
  DEFAULT_WRITE_SETTINGS, WRITE_ID, WRITE_LIMITS, WRITE_TABLES, applyCheck, applyOps, blockMarkdown, blocksAfter, cleanBlocks, cleanSettings, cleanStep,
  diffBlocks, draftForAssistant, fromMarkdown, percents, saveStatements, shareOf, stepSize, writeId,
  type WriteAuthor, type WriteDoc, type WriteOp, type WriteStep,
} from "@lit-workbench/core/write";
import { openDb, type DbClient, type SqlValue } from "./db.ts";
import { tableExists } from "./sealed.ts";

const SAVE_ATTEMPTS = 5;
const nothing = "There are no drafts in this database yet. Start one in the Write tab, or with `lit write new`.";

async function rows(db: DbClient, sql: string, args: SqlValue[] = []): Promise<Record<string, SqlValue>[]> {
  const r = await db.execute(sql, args);
  return r.rows.map((row) => Object.fromEntries(r.columns.map((c, i) => [c, row[i]!])));
}

interface Loaded {
  doc: WriteDoc;
  rev: number;
  steps: WriteStep[];
}
async function load(db: DbClient, id: string | undefined): Promise<Loaded> {
  if (!id || !WRITE_ID.test(id)) throw new Error("Give a draft's id (`lit write list` shows them).");
  if (!(await tableExists(db, "write_docs"))) throw new Error(nothing);
  const [row] = await rows(db, "SELECT title, blocks, settings, rev FROM write_docs WHERE id = ? AND removed_at IS NULL", [id]);
  if (!row) throw new Error(`There is no draft ${id} (it may have been removed).`);
  const blocks = cleanBlocks(JSON.parse(String(row.blocks)));
  if (!blocks) throw new Error(`Draft ${id} is not in a form this version can read.`);
  const steps = (await rows(db, "SELECT data FROM write_steps WHERE doc_id = ? ORDER BY seq, at", [id])).map((s) => JSON.parse(String(s.data)) as WriteStep);
  return { doc: { id, title: String(row.title), blocks, settings: cleanSettings(JSON.parse(String(row.settings))) }, rev: Number(row.rev), steps };
}

/** Saves what `change` makes of the draft; when it was saved elsewhere meanwhile, reads it and tries again. */
async function save<T>(db: DbClient, id: string | undefined, change: (now: Loaded) => { doc: WriteDoc; step: WriteStep | null; out: T }): Promise<T> {
  for (let i = 0; i < SAVE_ATTEMPTS; i++) {
    const now = await load(db, id);
    const { doc, step, out } = change(now);
    if (!step) return out;
    const kept = cleanStep(step);
    if (!kept || !cleanBlocks(doc.blocks)) throw new Error(`That is more than a draft can hold (${WRITE_LIMITS.chars} characters, ${WRITE_LIMITS.blocks} blocks).`);
    const [first] = await db.transaction(saveStatements(doc, now.rev, [kept], new Date().toISOString(), randomUUID()));
    if (first!.affected > 0) return out;
  }
  throw new Error("The draft kept changing while this was being saved. Nothing was saved: try again.");
}

const input = (file: string | undefined, what: string): string => {
  if (!file) throw new Error(`Give ${what}: a file, or - for standard input.`);
  return fs.readFileSync(file === "-" ? 0 : file, "utf8");
};
function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`That is not valid JSON: ${(err as Error).message}`);
  }
}
const flag = (flags: Record<string, string | boolean>, name: string): string => (typeof flags[name] === "string" ? (flags[name] as string).trim() : "");
const print = (v: unknown) => console.log(JSON.stringify(v, null, 2));

export async function runWriteCommand(positional: string[], flags: Record<string, string | boolean>): Promise<void> {
  const [sub, id, file] = positional;
  switch (sub) {
    case "list": {
      const db = openDb();
      if (!(await tableExists(db, "write_docs"))) return console.log(nothing);
      const docs = await rows(db, "SELECT id, title, share, updated_at FROM write_docs WHERE removed_at IS NULL ORDER BY updated_at DESC");
      if (!docs.length) return console.log(nothing);
      for (const d of docs) {
        const share = JSON.parse(String(d.share)) as ReturnType<typeof shareOf>;
        const p = percents(share);
        console.log(`${d.id}  ${d.title || "Untitled"}  (${share.words} words; you ${p.you}%, AI ${p.ai}%, brought in ${p.src}%; ${String(d.updated_at).slice(0, 16).replace("T", " ")} UTC)`);
      }
      return;
    }

    case "show": {
      const { doc, steps } = await load(openDb(), id);
      const wanted = flag(flags, "step");
      if (wanted) {
        // What a second reader needs, and only that: not the reasons or the reply of whoever made the changes.
        const index = steps.findIndex((s) => s.id === wanted);
        if (index < 0) throw new Error(`Draft ${doc.id} has no step ${wanted}.`);
        const step = steps[index]!;
        return print({
          request: step.request ?? "",
          before: draftForAssistant(blocksAfter(doc.blocks, steps, index - 1)),
          changes: step.changes.map((c) => ({ id: c.id, before: c.before && blockMarkdown(c.before), after: c.after && blockMarkdown(c.after) })),
        });
      }
      console.log(`# ${doc.title || "Untitled"}`);
      console.log(`Removing passages: ${doc.settings.canDelete ? "allowed" : "switched off by the writer"}. Each line starts with [id~print]; use it as it stands.\n`);
      console.log(draftForAssistant(doc.blocks, { prints: true }) || "(empty)");
      if (flags.steps) {
        console.log("\n## Steps");
        for (const s of steps) {
          const size = stepSize(s);
          console.log(`${s.id}  ${s.at.slice(0, 16)}  ${{ you: "writer", ai: "AI", src: "brought in" }[s.by]}  +${size.added} -${size.removed} words${s.request ? `  "${s.request.slice(0, 100)}"` : ""}`);
        }
      }
      return;
    }

    case "new": {
      const by = flag(flags, "by") as WriteAuthor;
      if (!["you", "ai", "src"].includes(by)) throw new Error("Say who wrote the text with --by: you (the owner), ai, or src (someone else, or a mix).");
      const blocks = fromMarkdown(input(id, "a Markdown file"), by);
      const head = blocks[0]?.k === "h1" && !flag(flags, "title") ? blocks.shift()! : null;
      const doc: WriteDoc = { id: writeId(12), title: (flag(flags, "title") || (head?.runs.map((r) => r.t).join("") ?? "")).slice(0, WRITE_LIMITS.title), blocks, settings: { ...DEFAULT_WRITE_SETTINGS } };
      const { order, changes } = diffBlocks([], blocks);
      const request = flag(flags, "request");
      const step = cleanStep({ id: writeId(8), seq: 1, by, at: new Date().toISOString(), order, changes, via: "cli", ...(request ? { request } : {}) });
      if (!step || !cleanBlocks(blocks)) throw new Error("That text is too long for one draft.");
      const db = openDb();
      await db.transaction(WRITE_TABLES.map((sql) => ({ sql })));
      await db.transaction(saveStatements(doc, 0, [step], new Date().toISOString(), randomUUID()));
      return print({ doc: doc.id, title: doc.title, blocks: blocks.length, open: `?tab=write&draft=${doc.id}` });
    }

    case "edit": {
      const raw = json(input(file, "the edits"));
      const ops = (Array.isArray(raw) ? raw : (raw as { ops?: unknown })?.ops) as WriteOp[] | undefined;
      if (!Array.isArray(ops) || !ops.length || !ops.every((o) => o && typeof o === "object")) throw new Error('The edits are a list: [{ "op": "replace", "id": "ab12cd~x1y2", "text": "...", "why": "..." }, ...].');
      const request = flag(flags, "request");
      if (!request) throw new Error("--request is needed: the owner's own words asking for this. The tab shows them beside each change.");
      if (ops.some((o) => !String(o.why ?? "").trim())) throw new Error("Each edit needs a why: one short sentence, shown beside the change.");
      const stepId = writeId(8);
      const out = await save(openDb(), id, (now) => {
        const r = applyOps(now.doc.blocks, ops, { step: stepId, canDelete: now.doc.settings.canDelete, needPrints: true });
        const { order, changes, empty } = diffBlocks(now.doc.blocks, r.blocks);
        const results = r.results.map((x, i) => ({ edit: i + 1, ok: x.ok, message: x.message }));
        if (empty || flags["dry-run"]) return { doc: now.doc, step: null, out: { saved: false, step: null as string | null, results } };
        const step: WriteStep = {
          id: stepId, seq: now.steps.reduce((n, s) => Math.max(n, s.seq), 0) + 1, by: "ai", via: "cli", at: new Date().toISOString(), order,
          changes: changes.map((c) => (r.why.has(c.id) ? { ...c, why: r.why.get(c.id) } : c)),
          request,
          ...(flag(flags, "reply") ? { reply: flag(flags, "reply") } : {}),
          ...(flag(flags, "model") ? { model: flag(flags, "model") } : {}),
        };
        return { doc: { ...now.doc, blocks: r.blocks }, step, out: { saved: true, step: stepId as string | null, results } };
      });
      print(out);
      if (out.results.some((r) => !r.ok)) process.exitCode = 1;
      return;
    }

    case "check": {
      const stepId = positional[2];
      const check = json(input(positional[3], "the second reader's answer"));
      if (!check || typeof check !== "object" || !Array.isArray((check as { changes?: unknown }).changes)) throw new Error('The check is { "changes": [{ "id", "asked", "note" }], "flags": [{ "title", "detail", "why", "ids" }] }.');
      const out = await save(openDb(), id, (now) => {
        const step = now.steps.find((s) => s.id === stepId);
        if (!step) throw new Error(`Draft ${now.doc.id} has no step ${stepId}.`);
        if (step.by !== "ai") throw new Error("Only an assistant's step is checked against a request.");
        const next = applyCheck(step, check);
        return { doc: now.doc, step: next, out: { step: step.id, not_asked_for: next.changes.filter((c) => c.asked === false).length, flags: next.flags?.length ?? 0 } };
      });
      return print(out);
    }

    default:
      throw new Error("Usage: lit write list | show <doc> [--steps | --step <id>] | new <file.md|-> --by you|ai|src | edit <doc> <edits.json|-> --request \"...\" | check <doc> <step> <check.json|->");
  }
}
