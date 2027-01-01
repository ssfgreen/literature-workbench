// "Request AI highlights" on a paper's page, on a phone: the tap, the reading under way, the button that
// opens the highlights when they are made, and what is said when they cannot be.
//
//   npm run build && node --test apps/web/e2e/focusRequest.test.mjs
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test, before, after } from "node:test";
import { chromium } from "playwright";
import { CANDIDATE_PAYLOAD, CORE_PAYLOAD, VIEWER_CONFIG } from "./fixtures.mjs";

const PORT = Number(process.env.FOCUS_REQUEST_PORT || 4357);
const BASE = `http://localhost:${PORT}`;
const ID = "smoke-paper-one";
const BODY = "We define a gadget as a small device. The main result is that gadgets help.";
let server;
let browser;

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
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  server?.kill();
});

const job = (status, extra = {}) => ({ id: "focus-1", type: "focus_reading", status, payload: { paper_id: ID }, result: null, error: null, run_url: null, created_at: new Date().toISOString(), ...extra });

/** The paper's page on a phone. `state` is the server's side, and can be changed while the page is open. */
async function openPaper(state) {
  const page = await browser.newPage({ viewport: { width: 393, height: 852 }, hasTouch: true, isMobile: true });
  page.setDefaultTimeout(8000);
  const posts = [];
  await page.route("**/api/**", (route) => {
    const req = route.request();
    const { pathname, searchParams: q } = new URL(req.url());
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (pathname === "/api/graph") return json(q.get("tier") === "candidates" ? CANDIDATE_PAYLOAD : CORE_PAYLOAD);
    if (pathname === "/api/config") return json({ ok: true, configured: true, config: VIEWER_CONFIG });
    if (pathname === "/api/focus-request") {
      if (req.method() === "GET") return json({ ok: true, configured: true, can_start: true, has_text: state.text ?? true, job: state.job ?? null });
      posts.push({ body: req.postDataJSON(), passcode: req.headers()["x-sync-passcode"] });
      if (state.passcode && req.headers()["x-sync-passcode"] !== state.passcode) return json({ ok: false, passcodeRequired: true, error: "Passcode required." }, 401);
      state.job = job("queued");
      return json({ ok: true, job: state.job }, 202);
    }
    if (pathname === "/api/focus-reading") {
      const items = [{ seq: 0, start: 0, end: 37, colour: "orange", quote: BODY.slice(0, 37), why: "Defines the term.", page: 1 }];
      if (state.indexDown) return route.fulfill({ status: 502, contentType: "text/html", body: "Bad gateway" });
      if (q.get("paper_id")) return json({ ok: true, text: { format_version: 1, sha256: "x", chars: BODY.length, pages: 1, body: BODY }, highlights: { model: "a test model", coverage: 0.4, stale: false, items } });
      return json({ ok: true, papers: state.made ? [{ paper_id: ID, chars: BODY.length, pages: 1, kept: 1, coverage: 0.4 }] : [] });
    }
    return json({ ok: false, error: "Not configured in this test." }, 503);
  });
  await page.goto(`${BASE}/?tab=paper&paper=${ID}`);
  return { page, posts, row: page.locator("[data-focus-request]") };
}

const noSidewaysScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test("a tap requests the highlights, the page follows the reading, and then opens them", async () => {
  const state = {};
  const { page, posts, row } = await openPaper(state);
  await row.getByRole("button", { name: "Request AI highlights" }).tap();
  await row.getByText("Waiting to start").waitFor();
  assert.deepEqual(posts, [{ body: { paper_id: ID }, passcode: undefined }]);
  assert.equal(await row.getByRole("button").count(), 0, "it cannot be asked for twice");
  assert.ok(await noSidewaysScroll(page));

  // Another visit finds the reading still under way.
  state.job = job("running", { result: { progress: { text: "Reading the paper" } } });
  await page.reload();
  await row.getByText("Reading the paper").waitFor();

  // The list cannot be read at first: the page says so, and looks again by itself.
  state.indexDown = true;
  state.job = job("succeeded");
  state.made = true;
  await row.getByText("Loading the highlights").waitFor();
  assert.equal(await row.getByRole("button").count(), 0, "a made reading is not offered again");
  state.indexDown = false;
  await row.getByRole("button", { name: "Read with 1 AI highlights" }).tap();
  const mark = page.locator("mark.fr-hl");
  await mark.first().waitFor();
  assert.equal(await mark.first().innerText(), BODY.slice(0, 37));
  await page.close();
});

test("a passcode is asked for once, and the request then goes through", async () => {
  const { page, posts, row } = await openPaper({ passcode: "open sesame" });
  await row.getByRole("button", { name: "Request AI highlights" }).tap();
  await row.getByLabel("Sync passcode").fill("open sesame");
  await row.getByRole("button", { name: "Request" }).tap();
  await row.getByText("Waiting to start").waitFor();
  assert.deepEqual(posts.map((p) => p.passcode), [undefined, "open sesame"]);
  await page.close();
});

test("a failed reading says why and can be asked for again; a paper without text has no button", async () => {
  const failed = await openPaper({ job: job("failed", { error: "Claude is not connected yet: add the secret CLAUDE_CODE_OAUTH_TOKEN to the corpus repository." }) });
  await failed.row.getByText("Claude is not connected yet").waitFor();
  assert.ok(await noSidewaysScroll(failed.page), "a long reason wraps");
  await failed.row.getByRole("button", { name: "Request again" }).tap();
  await failed.row.getByText("Waiting to start").waitFor();
  await failed.page.close();

  const none = await openPaper({ text: false });
  await none.row.getByText("AI highlights need this paper's text").waitFor();
  assert.equal(await none.row.getByRole("button").count(), 0);
  await none.page.close();
});
