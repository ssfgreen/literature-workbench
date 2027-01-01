// `lit focus read` (src/focusRead.ts): one paper read by a faked model, and by a faked `claude` command.
// Invented text only.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { paper, setupRepo, writePapers } from "./helpers/repo.ts";

const dir = setupRepo();
fs.mkdirSync(path.join(dir, "_markdown"), { recursive: true });
const MD = "<!-- page 1 -->\n\n# Remembering With Gadgets\n\n## 1 Introduction\n\nWe define gadget reliance as the share of reminders stored outside memory. Our first result is that gadget reliance grows when the list is long.\n";
fs.writeFileSync(path.join(dir, "_markdown/g.md"), MD);
fs.writeFileSync(path.join(dir, "_markdown/long.md"), "word ".repeat(120_000));
writePapers(dir, [paper("gadgets2024", { markdown_path: "_markdown/g.md" }), paper("long2024", { markdown_path: "_markdown/long.md" }), paper("nomd2024")]);

const { childEnv, claudeCode, focusRead, jsonIn, parseClaudeOutput } = await import("../src/focusRead.ts");
const FILE = path.join(dir, "library/focus/gadgets2024.json");
const GOOD = [
  { quote: "1 Introduction", colour: "purple", page: 1 },
  { quote: "We define gadget reliance as the share of reminders stored outside memory.", colour: "orange", page: 1, why: "Defines the measure." },
  { quote: "Our first result is that gadget reliance grows when the list is long.", colour: "yellow", page: 1, why: "States the main result." },
];
const answer = (passages: unknown[]) => "```json\n" + JSON.stringify({ schema_version: 1, paper_id: "gadgets2024", passages }) + "\n```";
const fake = (answers: string[], prompts: string[] = []) => async (prompt: string) => {
  prompts.push(prompt);
  return { text: answers[prompts.length - 1], input_tokens: 100, cached_tokens: 0, output_tokens: 10 };
};

test("a good answer is checked against the paper and written once", async () => {
  const said: string[] = [];
  const r = await focusRead("gadgets2024", fake([answer(GOOD)]), { model: "test-model", onProgress: (t) => void said.push(t) });
  assert.deepEqual([r.kept, r.attempts, r.input_tokens], [3, 1, 100]);
  assert.deepEqual(said, ["Reading the paper"]);
  const file = JSON.parse(fs.readFileSync(FILE, "utf8"));
  assert.equal(file.provenance, "agent_draft");
  assert.equal(file.model, "test-model");
  assert.equal(file.passages.length, 3);
  // Asked again for the same text, it answers from the file and asks no model.
  const again = await focusRead("gadgets2024", async () => assert.fail("asked the model"));
  assert.deepEqual([again.kept, again.attempts], [3, 0]);
  fs.rmSync(FILE);
});

test("invented quotes are asked about once more, and never stored", async () => {
  const prompts: string[] = [];
  const bad = [...GOOD.slice(0, 2), { quote: "Gadgets always make everybody happier in the end.", colour: "yellow", page: 1 }];
  const r = await focusRead("gadgets2024", fake([answer(bad), answer(GOOD)], prompts));
  assert.deepEqual([r.attempts, r.kept, r.input_tokens], [2, 3, 200]);
  assert.match(prompts[1], /Gadgets always make everybody happier/);
  fs.rmSync(FILE);
  // So does a second call that fails, or a status line that cannot be written.
  let calls = 0;
  const cut = await focusRead("gadgets2024", async () => {
    if (calls++) throw new Error("usage limit reached");
    return { text: answer(bad), input_tokens: 1, cached_tokens: 0, output_tokens: 1 };
  }, { onProgress: () => { throw new Error("database away"); } });
  assert.deepEqual([cut.kept, calls], [2, 2]);
  fs.rmSync(FILE);
  // A second answer that is no use leaves the first one's verified passages.
  const kept = await focusRead("gadgets2024", fake([answer(bad), "Sorry."]));
  assert.equal(kept.kept, 2);
  assert.ok(!fs.readFileSync(FILE, "utf8").includes("happier"));
  fs.rmSync(FILE);
});

test("two useless answers, no text, and a very long paper each fail with a reason and write nothing", async () => {
  await assert.rejects(() => focusRead("gadgets2024", fake(["Sorry.", "Sorry."])), /nothing was stored/);
  await assert.rejects(() => focusRead("nomd2024", fake([])), /no converted full text/);
  await assert.rejects(() => focusRead("long2024", fake([])), /too long/);
  assert.ok(!fs.existsSync(path.join(dir, "library/focus")) || fs.readdirSync(path.join(dir, "library/focus")).length === 0);
});

test("Claude Code is run without tools or this process's other credentials, and its errors are passed on", async () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "fake-claude-"));
  const command = path.join(bin, "claude");
  fs.writeFileSync(
    command,
    `#!${process.execPath}
let p = ""; process.stdin.on("data", (d) => (p += d)).on("end", () => {
  const seen = { args: process.argv.slice(2), turso: process.env.TURSO_AUTH_TOKEN ?? null, files: require("fs").readdirSync("."), prompt: p };
  console.log(JSON.stringify({ result: JSON.stringify(seen), usage: { input_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 4, output_tokens: 5 } }));
});`,
    { mode: 0o755 }
  );
  process.env.TURSO_AUTH_TOKEN = "not-for-the-model";
  const r = await claudeCode(command)("the prompt", { model: "m", effort: "high" });
  delete process.env.TURSO_AUTH_TOKEN;
  const seen = JSON.parse(r.text);
  assert.equal(seen.prompt, "the prompt");
  assert.equal(seen.turso, null);
  assert.deepEqual(seen.files, []);
  assert.equal(seen.args[seen.args.indexOf("--tools") + 1], "");
  assert.deepEqual([r.input_tokens, r.cached_tokens, r.output_tokens], [9, 4, 5]);
  await assert.rejects(() => claudeCode(path.join(bin, "missing"))("x", { model: "m", effort: "high" }), /could not be started/);
  assert.throws(() => parseClaudeOutput(JSON.stringify({ is_error: true, result: "Invalid API key" })), /Invalid API key/);
  assert.throws(() => jsonIn("no object here"), /no JSON/);
  // A subscription token wins over an API key, so a reading is not billed by surprise.
  assert.deepEqual(childEnv({ CLAUDE_CODE_OAUTH_TOKEN: "t", ANTHROPIC_API_KEY: "k", GITHUB_TOKEN: "g", PATH: "/bin" }), { CLAUDE_CODE_OAUTH_TOKEN: "t", PATH: "/bin" });
});
