// `lit write` (src/write.ts) against a local file: database. Invented text only.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setupRepo } from "./helpers/repo.ts";

const dir = setupRepo();
process.env.TURSO_DATABASE_URL = "file:.lit/lit.sqlite";
const { runWriteCommand } = await import("../src/write.ts");
const { openDb } = await import("../src/db.ts");

async function lit(args: string[], flags: Record<string, string | boolean> = {}): Promise<string> {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    await runWriteCommand(args, flags);
  } finally {
    console.log = log;
  }
  return lines.join("\n");
}
const file = (name: string, body: unknown) => {
  const p = path.join(dir, name);
  fs.writeFileSync(p, typeof body === "string" ? body : JSON.stringify(body));
  return p;
};
const ref = (shown: string, words: string) => new RegExp(`\\[(\\w+~\\w+)\\][^\\n]*${words}`).exec(shown)![1]!;
const exit = () => {
  const code = process.exitCode;
  process.exitCode = 0;
  return code;
};

test("a draft is started, shown, changed with reasons and checked", async () => {
  assert.match(await lit(["list"]), /no drafts/);
  const md = file("kites.md", "# Kites\n\nKites need wind.\n\nMost flyers were volunteers.\n");
  await assert.rejects(lit(["new", md]), /--by/);
  const { doc } = JSON.parse(await lit(["new", md], { by: "you" }));
  assert.match(await lit(["list"]), /Kites {2}\(7 words; you 100%, AI 0%/);

  const shown = await lit(["show", doc]);
  const edits = file("edits.json", [
    { op: "replace", id: ref(shown, "need wind"), text: "Kites need steady wind.", why: "More exact." },
    { op: "delete", id: ref(shown, "volunteers"), why: "Repeats the method." },
  ]);
  await assert.rejects(lit(["edit", doc, edits]), /--request/);
  const tried = JSON.parse(await lit(["edit", doc, edits], { request: "Be exact about wind.", "dry-run": true }));
  assert.equal(tried.saved, false);
  const done = JSON.parse(await lit(["edit", doc, edits], { request: "Be exact about wind.", reply: "Done." }));
  assert.equal(done.saved, true);
  assert.ok(!exit());
  assert.match(await lit(["show", doc]), /steady wind/);

  // The same edits again were made from a text that is no longer there.
  const stale = JSON.parse(await lit(["edit", doc, edits], { request: "Again." }));
  assert.equal(stale.saved, false);
  assert.ok(stale.results.every((r: { ok: boolean }) => !r.ok));
  assert.equal(exit(), 1);

  const packet = await lit(["show", doc], { step: done.step });
  assert.match(packet, /Be exact about wind/);
  assert.match(packet, /volunteers/);
  assert.doesNotMatch(packet, /More exact|Repeats the method/, "the second reader does not see the first one's reasons");
  const gone = JSON.parse(packet).changes.find((c: { after: unknown }) => c.after === null).id;
  const check = file("check.json", { changes: [{ id: gone, asked: false, note: "Taken out." }], flags: [{ title: "Limit removed", detail: "d", why: "w", ids: [gone] }] });
  assert.deepEqual(JSON.parse(await lit(["check", doc, done.step, check])), { step: done.step, not_asked_for: 1, flags: 1 });
  const r = await openDb().execute("SELECT data FROM write_steps WHERE id = ?", [done.step]);
  const step = JSON.parse(String(r.rows[0]![0]));
  assert.equal(step.via, "cli");
  assert.equal(step.changes.find((c: { id: string }) => c.id === gone).asked, false);
});

test("a lock and the writer's switch on removal are honoured", async () => {
  const { doc } = JSON.parse(await lit(["new", file("two.md", "One line.\n\nAnother line.")], { by: "you" }));
  const db = openDb();
  const row = await db.execute("SELECT blocks FROM write_docs WHERE id = ?", [doc]);
  const blocks = JSON.parse(String(row.rows[0]![0]));
  blocks[0].locked = true;
  await db.execute("UPDATE write_docs SET blocks = ?, settings = ? WHERE id = ?", [JSON.stringify(blocks), '{"canDelete":false}', doc]);
  const shown = await lit(["show", doc]);
  assert.match(shown, /switched off/);
  assert.match(shown, /\(locked\) One line/);
  const edits = file("no.json", [
    { op: "replace", id: ref(shown, "One line"), text: "Changed.", why: "w" },
    { op: "delete", id: ref(shown, "Another"), why: "w" },
  ]);
  const out = JSON.parse(await lit(["edit", doc, edits], { request: "r" }));
  assert.equal(out.saved, false);
  assert.equal(exit(), 1);
});
