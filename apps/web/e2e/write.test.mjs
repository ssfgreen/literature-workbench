// The Write tab in the built app, on a desk and on a phone, with the real /api/write over a local database
// and the real /api/write-assist over a made-up model: what the owner types is theirs, what the assistant
// did is marked and can be put back, what was not asked for is said, and nothing is lost on a reload.
//
//   npm run build && node --test apps/web/e2e/write.test.mjs
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, before, after } from "node:test";
import { createClient } from "@libsql/client";
import { chromium } from "playwright";
import { createWriteHandler } from "../api/_routes/write.js";
import { createWriteAssistHandler } from "../api/_routes/write-assist.js";
import { CANDIDATE_PAYLOAD, CORE_PAYLOAD, VIEWER_CONFIG } from "./fixtures.mjs";

const PORT = Number(process.env.WRITE_PORT || 4377);
const BASE = `http://localhost:${PORT}`;
const PHONE = { viewport: { width: 393, height: 852 }, hasTouch: true, isMobile: true };
const DESK = { viewport: { width: 1280, height: 860 } };
let server;
let browser;
let dir;
let client;
let api;

const TEXT = `# Kites and attention

## Aim

This section asks how kite flyers divide their attention.

Flyers watch the line more than the sky (Example and Sample, 2021).

One limit is that all of the flyers were volunteers.

- Short lines
- Long lines`;
const ID = (messages, words) => new RegExp(`\\[(\\w+)\\] [^\\n]*${words}`).exec(messages[messages.length - 1].content)[1];

/** The made-up model: searches, then changes one line, removes another unasked and adds a third. */
let requests;
async function model(params) {
  requests.push(params);
  const text = (t) => ({ content: [{ type: "text", text: t }], stop_reason: "end_turn", model: "made-up" });
  if (params.output_config.format) {
    const ids = [...params.messages[0].content.matchAll(/<change id="(\w+)">\n([\s\S]*?)\n<\/change>/g)].map((m) => [m[1], m[2]]);
    const gone = ids.find(([, body]) => body.includes("(removed)"));
    return text(JSON.stringify({
      changes: ids.map(([id, body]) => ({ id, asked: !body.includes("(removed)"), note: body.includes("(removed)") ? "The limit was taken out; the request was about wording." : "" })),
      flags: gone ? [{ title: "Limitation removed", detail: "The sentence on volunteers is gone.", why: "Readers may look for it.", ids: [gone[0]] }] : [],
    }));
  }
  const last = params.messages.at(-1);
  if (typeof last.content === "string") {
    if (/slow/.test(last.content)) await new Promise((r) => setTimeout(r, 1500));
    if (/question/.test(last.content)) return text("It reads well. Nothing was changed.");
    const at = (words) => ID(params.messages, words);
    const use = (n, name, input) => ({ type: "tool_use", id: `toolu_${n}`, name, input });
    return {
      stop_reason: "tool_use",
      model: "made-up",
      content: [
        use(1, "search_library", { query: "Smoke Example 2021" }),
        use(2, "replace_block", { id: at("Flyers watch"), text: "Flyers watch the line far more often than the sky (Example and Sample, 2021).", why: "Clearer comparison." }),
        use(3, "delete_block", { id: at("One limit"), why: "It repeats the method." }),
        use(4, "insert_after", { after: "end", text: "- Lines of silk", why: "A third kind." }),
      ],
    };
  }
  return text("I tightened one sentence, added a list item and removed the limit.");
}

before(async () => {
  const at = (p) => fileURLToPath(new URL(p, import.meta.url));
  const vite = [at("../node_modules/vite/bin/vite.js"), at("../../../node_modules/vite/bin/vite.js")].find(existsSync);
  server = spawn(process.execPath, [vite, "preview", "--port", String(PORT), "--strictPort"], { cwd: at(".."), stdio: "ignore" });
  let gone = false;
  server.once("exit", () => (gone = true));
  for (let i = 0; ; i++) {
    if (gone || i > 100) throw new Error(`vite preview did not start on ${BASE}: is the port in use?`);
    if (await fetch(BASE).then((r) => r.ok, () => false)) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  process.env.ANTHROPIC_API_KEY = "made-up";
  delete process.env.SYNC_PASSCODE;
  dir = mkdtempSync(join(tmpdir(), "write-e2e-"));
  client = createClient({ url: `file:${join(dir, "state.db")}` });
  api = {
    "/api/write": createWriteHandler({
      dbConfigured: () => true,
      query: async (sql, args = []) => (await client.execute({ sql, args })).rows.map((r) => ({ ...r })),
      writeBatch: (statements) => client.batch(statements, "write"),
    }),
    "/api/write-assist": createWriteAssistHandler(model),
  };
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  server?.kill();
  client?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const run = (handler, method, url, body) =>
  new Promise((resolve) => {
    const query = Object.fromEntries(new URL(url, BASE).searchParams);
    void handler({ method, query, headers: {}, body }, { setHeader() {}, status: (status) => ({ json: (json) => resolve({ status, json }) }) });
  });

async function open(options, path = "/?tab=write", { offline = () => false, bare = false } = {}) {
  requests = [];
  const context = await browser.newContext({ ...options, ...(process.env.WRITE_SHOTS ? { deviceScaleFactor: 2 } : {}), permissions: ["clipboard-read", "clipboard-write"] });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/api/**", async (route) => {
    const r = route.request();
    const { pathname, searchParams } = new URL(r.url());
    const json = (b, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(b) });
    if (api[pathname] && !bare) {
      if (offline()) return route.abort();
      const a = await run(api[pathname], r.method(), r.url(), r.method() === "POST" ? r.postDataJSON() : undefined);
      return json(a.json, a.status);
    }
    if (pathname === "/api/graph") return json(searchParams.get("tier") === "candidates" ? CANDIDATE_PAYLOAD : CORE_PAYLOAD);
    if (pathname === "/api/config") return json({ ok: true, configured: true, config: VIEWER_CONFIG });
    return json({ ok: true, configured: false });
  });
  await page.goto(BASE + path);
  return { page, errors, context };
}

const draft = (page) => page.getByRole("textbox", { name: "Draft" });
async function start(page, text = TEXT, mine = true) {
  await page.getByRole("button", { name: "Start from a text" }).click();
  await page.getByLabel("Text to start from").fill(text);
  if (!mine) await page.getByLabel(/Someone else/).check();
  await page.getByRole("button", { name: "Start the draft" }).click();
  await draft(page).waitFor();
}
async function ask(page, text, phone = false) {
  if (phone) await page.locator(".w-sides button", { hasText: "Assistant" }).click();
  await page.getByLabel("Ask the assistant").fill(text);
  await page.getByRole("button", { name: "Ask", exact: true }).click();
}
/** With WRITE_SHOTS set to a folder, pictures of the page on the way. */
const shot = (page, name) => process.env.WRITE_SHOTS && page.screenshot({ path: join(process.env.WRITE_SHOTS, `${name}.png`) });
const saved = (page) => page.locator(".w-saved", { hasText: /^Saved$/ }).waitFor();

test("the assistant's changes are marked, flagged, put back and kept", async () => {
  const { page, errors } = await open(DESK);
  await page.locator(".tabs .tab-btn", { hasText: /^Write$/ }).waitFor();
  await start(page);
  assert.equal(await page.getByLabel("Title").inputValue(), "Kites and attention");
  assert.equal(await page.locator(".w-share > button").innerText().then((t) => t.replace(/\s+/g, " ").trim()), "AI 0% 100% You");

  await ask(page, "Tighten the wording.");
  await page.locator(".w-flag h3", { hasText: "Limitation removed" }).waitFor();
  // What the model was given, and what it was not.
  const turn = requests[0];
  assert.match(turn.messages[0].content, /<draft title="Kites and attention">/);
  assert.ok(turn.tools.some((t) => t.name === "delete_block"));
  const results = requests[1].messages.at(-1).content;
  assert.match(results[0].content, /Smoke Test Paper One/);
  assert.ok(results.every((r) => !r.is_error));
  assert.doesNotMatch(requests[2].messages[0].content, /I tightened|repeats the method/, "the second reader is not told what the first said");

  // The text, the bars and the triangle.
  const text = await draft(page).innerText();
  assert.match(text, /far more often than/);
  assert.doesNotMatch(text, /volunteers/);
  assert.equal(await page.locator(".w-spot.is-both").count(), 1);
  assert.equal(await page.locator(".w-spot.is-ai").count(), 1);
  assert.equal(await page.locator(".w-spot.is-removed.is-unasked").count(), 1);

  // A changed line: only the words that changed are marked, with the request and the reason.
  await page.locator(".w-spot.is-both").click();
  const changed = page.locator(".w-panel", { hasText: "Changed by AI, asked for" });
  assert.equal((await changed.locator("ins").allInnerTexts()).join("").replace(/\s+/g, " ").trim(), "far often");
  await changed.getByText("“Tighten the wording.”").waitFor();
  await changed.getByText("Clearer comparison.").waitFor();
  await shot(page, "1-changed");
  await changed.getByRole("button", { name: "Keep", exact: true }).click();
  await page.locator(".w-spot.is-both.is-kept").waitFor();

  // The card leads to what was removed, in its place, and puts it back as the owner's words.
  await page.getByRole("button", { name: "View" }).click();
  await page.locator(".w-panel", { hasText: "Removed by AI, not asked for" }).getByText("all of the flyers were volunteers").waitFor();
  await shot(page, "2-removed");
  await page.getByRole("button", { name: "Put it back" }).first().click();
  await page.locator(".w-flag-done", { hasText: "put back" }).waitFor();
  assert.match(await draft(page).innerText(), /sky \(Example and Sample, 2021\)\.\s+One limit is that all of the flyers were volunteers\.\s+Short lines/);
  assert.equal(await page.locator(".w-spot.is-removed").count(), 0);

  // Highlights: the owner's words are theirs, the new ones the assistant's.
  await page.locator(".w-seg button", { hasText: "Highlights" }).click();
  assert.ok((await draft(page).locator(".w-you").allInnerTexts()).some((t) => t.includes("volunteers")));
  assert.deepEqual((await draft(page).locator('[data-by="ai"]').allInnerTexts()).map((t) => t.trim()).filter(Boolean).at(-1), "Lines of silk");

  // Typed in the middle of the assistant's words: the owner's.
  await draft(page).getByText("Lines of silk").click();
  await page.keyboard.press("Home");
  for (let i = 0; i < 9; i++) await page.keyboard.press("ArrowRight");
  await page.keyboard.type("raw ");
  await draft(page).locator(".w-you", { hasText: /^raw $/ }).waitFor();
  await saved(page);
  await shot(page, "3-highlights");

  // All of it is there after a reload.
  await page.reload();
  await draft(page).getByText("volunteers").waitFor();
  assert.ok((await draft(page).locator('[data-by="ai"]').allInnerTexts()).join("").includes("silk"));
  await page.locator(".w-flag-done").waitFor();
  assert.equal(await page.locator(".w-spot.is-both.is-kept").count(), 1);

  // History: the draft as it was before, and back.
  await page.getByRole("button", { name: "History" }).click();
  await page.locator(".w-col.is-ai").click();
  const then = page.locator(".w-static");
  await then.waitFor();
  assert.doesNotMatch(await then.innerText(), /volunteers|raw/);
  await shot(page, "4-history");
  await page.locator(".w-col").first().click();
  assert.match(await then.innerText(), /volunteers/);
  assert.doesNotMatch(await then.innerText(), /silk/);
  await page.getByRole("button", { name: "Go on from this version" }).click();
  assert.doesNotMatch(await draft(page).innerText(), /silk/);
  await draft(page).click();
  await page.keyboard.press("Control+z");
  await draft(page).getByText("silk").waitFor();
  assert.deepEqual(errors, []);
});

test("asking about a selection, switching removal off, a question, and typing while it works", async () => {
  const { page, errors } = await open(DESK);
  await start(page, TEXT, false);
  await page.getByLabel("May remove passages").uncheck();
  await draft(page).getByText("divide their attention").click({ clickCount: 3 });
  await page.locator(".w-picked", { hasText: "divide their attention" }).waitFor();
  await ask(page, "A question: is this clear?");
  await page.locator(".w-reply", { hasText: "Nothing was changed" }).waitFor();
  assert.match(requests[0].messages[0].content, /<selected blocks="\w+">\nThis section asks/);
  assert.ok(!requests[0].tools.some((t) => t.name === "delete_block"));
  assert.equal(requests.length, 1, "nothing changed, so there is nothing to check");

  await page.getByLabel("Ask about the whole draft instead").click();
  await ask(page, "A slow change, please.");
  // Meanwhile, the owner rewrites the line the assistant is about to change.
  await draft(page).getByText("Flyers watch").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" Mostly.");
  await page.getByText("You changed 1 passage while the assistant was working on it. Yours stayed.").waitFor();
  const text = await draft(page).innerText();
  assert.match(text, /2021\)\. Mostly\./);
  assert.match(text, /volunteers/);
  assert.match(text, /Lines of silk/);
  await page.locator(".w-busy").waitFor({ state: "detached" });
  await page.locator(".w-seg button", { hasText: "Highlights" }).click();
  assert.ok((await draft(page).locator('[data-by="src"]').count()) > 3, "brought in text is not called the owner's");
  assert.deepEqual(errors, []);
});

test("work saved elsewhere joins the open draft, and a lost connection loses nothing", async () => {
  let down = false;
  const { page, errors, context } = await open(DESK, "/?tab=write", { offline: () => down });
  await start(page);
  await saved(page);
  const id = new URL(page.url()).searchParams.get("draft");
  const stored = (await run(api["/api/write"], "GET", `/api/write?doc=${id}`)).json;
  const { applyOps, diffBlocks } = await import("@lit-workbench/core/dist/write.js");
  const target = stored.doc.blocks.find((b) => b.runs[0].t.startsWith("This section"));
  const edited = applyOps(stored.doc.blocks, [{ op: "replace", id: target.id, text: "This section asks how kite flyers share out their attention." }], { step: "cli00001" }).blocks;
  const { order, changes } = diffBlocks(stored.doc.blocks, edited);

  down = true;
  await draft(page).getByText("Long lines").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" of hemp");
  await page.locator(".w-saved", { hasText: "Not sent yet" }).waitFor();
  const a = await run(api["/api/write"], "POST", "/api/write", { doc: { ...stored.doc, blocks: edited }, base_rev: stored.doc.rev, steps: [{ id: "cli00001", seq: 9, by: "ai", via: "cli", at: new Date().toISOString(), order, changes, request: "Plainer words." }] });
  assert.equal(a.status, 200);
  down = false;
  await page.reload();
  await draft(page).getByText("share out their attention").waitFor();
  assert.match(await draft(page).innerText(), /Long lines of hemp/);
  await saved(page);
  await page.getByText("Claude, from your project").waitFor();
  const now = (await run(api["/api/write"], "GET", `/api/write?doc=${id}`)).json;
  assert.match(JSON.stringify(now.doc.blocks), /hemp/);
  assert.match(JSON.stringify(now.doc.blocks), /share out/);
  assert.deepEqual(errors, []);
  await context.close();
});

test("on a phone: one pane at a time, markers that can be tapped, and no sideways scroll", async () => {
  const { page, errors } = await open(PHONE);
  await start(page);
  await ask(page, "Tighten the wording.", true);
  await page.locator(".w-flag").waitFor();
  await shot(page, "5-phone-assistant");
  await page.getByRole("button", { name: "View" }).tap();
  const panel = page.locator(".w-panel", { hasText: "Removed by AI" });
  await panel.waitFor();
  assert.ok(await draft(page).isVisible());
  await shot(page, "6-phone-removed");
  await page.locator(".w-spot.is-removed").tap();
  await panel.waitFor({ state: "detached" });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const box = await page.locator(".w-share > button").boundingBox();
  assert.ok(box.x + box.width <= 393);
  assert.deepEqual(errors, []);
});

test("a bare site: drafts stay in this browser, a pasted text is not called yours, and a passage can be locked", async () => {
  const { page, errors } = await open(DESK, "/?tab=write", { bare: true });
  await page.getByText("drafts are kept in this browser only").waitFor();
  await page.getByRole("button", { name: "New draft" }).click();
  await draft(page).click();
  await page.keyboard.type("Typed here. ");
  await page.evaluate(() => navigator.clipboard.writeText("These fourteen words were copied from some other page and then put into the draft."));
  await page.keyboard.press("Control+v");
  await draft(page).locator('[data-by="src"]', { hasText: "fourteen words" }).waitFor();
  await page.getByText("ANTHROPIC_API_KEY").waitFor();
  await page.getByRole("button", { name: /lock/i }).first().click();
  await page.locator(".w-lock").waitFor();
  await page.locator(".w-saved", { hasText: "Kept in this browser" }).waitFor();
  await page.reload();
  await draft(page).getByText("Typed here.").waitFor();
  assert.ok((await draft(page).locator('[data-by="src"]').count()) > 0);
  await page.locator(".w-lock").waitFor();
  assert.deepEqual(errors, []);
});
