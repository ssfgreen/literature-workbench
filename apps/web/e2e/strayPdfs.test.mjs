// PDFs in Zotero with no entry, in the built app at a phone's size, with every /api route answered from
// made-up data: the list opens from one line, a paper is confirmed, corrected, or named by hand, and undone.
//
//   npm run build && npm -w apps/web run test:e2e
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test, before, after } from "node:test";
import { chromium } from "playwright";
import { CANDIDATE_PAYLOAD, CORE_PAYLOAD } from "./fixtures.mjs";

const PORT = Number(process.env.STRAYS_PORT || 4341);
const BASE = `http://localhost:${PORT}`;
const webDir = fileURLToPath(new URL("..", import.meta.url));
const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };

let server;
let browser;
before(async () => {
  const up = () => fetch(BASE).then((r) => r.ok, () => false);
  if (await up()) throw new Error(`Port ${PORT} is already in use; stop that server or set STRAYS_PORT.`);
  const bin = ["../node_modules", "../../../node_modules"].map((d) => fileURLToPath(new URL(`${d}/vite/bin/vite.js`, import.meta.url))).find(existsSync);
  server = spawn(process.execPath, [bin, "preview", "--port", String(PORT), "--strictPort"], { cwd: webDir, stdio: "ignore" });
  for (let i = 0; !(await up()); i++) {
    if (i > 100) throw new Error(`vite preview did not start on ${BASE}`);
    await new Promise((r) => setTimeout(r, 200));
  }
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  server?.kill();
});

const item = (title, over = {}) => ({ itemType: "journalArticle", title, DOI: `10.1234/${title.length}.1`, date: "2019", publicationTitle: "Journal of Synthetic Studies", creators: [{ creatorType: "author", firstName: "Ada", lastName: "Example" }], ...over });
const stray = (key, over) => ({ key, state: "open", name: `${key}.pdf`, opening: "Words from the first page", pages: 12, action: null, sure: false, reasons: [], target: null, item: null, options: [], decided_by: null, under: null, updated_at: "2026-01-01T00:00:00Z", ...over });

async function open(options, strays) {
  const db = { strays, auto: false, posts: [], locked: false };
  const page = await browser.newPage(options);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/api/**", (route) => {
    const url = new URL(route.request().url());
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (url.pathname === "/api/graph") return json(url.searchParams.get("part") === "candidates" ? CANDIDATE_PAYLOAD : CORE_PAYLOAD);
    if (url.pathname !== "/api/zotero-strays") return json({ ok: false }, 503);
    if (route.request().method() === "GET") return json({ ok: true, configured: true, auto: db.auto, strays: db.strays });
    const body = route.request().postDataJSON();
    if (db.locked && route.request().headers()["x-sync-passcode"] !== "secret") return json({ ok: false, passcodeRequired: true, error: "Passcode required." }, 401);
    db.locked = false;
    db.posts.push(body);
    if (body.do === "find") return json({ ok: true, records: [item("Gadgets in the library")] });
    if (body.do === "auto") {
      db.auto = body.on;
      return json({ ok: true, auto: body.on });
    }
    const s = db.strays.find((x) => x.key === body.key);
    const under = body.item?.title ?? s.target?.title ?? null;
    Object.assign(s, body.do === "undo" || body.do === "leave" ? { state: "left" } : body.do === "bin" ? { state: "binned" } : { state: "filed", under, decided_by: "owner" });
    return json({ ok: true, state: s.state, under: s.state === "filed" ? under : null });
  });
  await page.goto(`${BASE}/?tab=queue`);
  return { page, db, errors, box: page.getByTestId("stray-pdfs") };
}

test("nothing is shown when there are none", async () => {
  const { page, box } = await open(PHONE, []);
  await page.getByRole("button", { name: "Resync Zotero" }).waitFor();
  assert.equal(await box.count(), 0);
  await page.close();
});

test("on a phone: confirm one, correct one, name one by hand, then undo", async () => {
  const { page, db, errors, box } = await open(PHONE, [
    stray("STRAY001", { action: "attach", reasons: ["This entry has another PDF already."], target: { key: "ENTRY001", title: "Readers and their notes", authors: ["Ada Example"], year: 2019, itemType: "book", hasPdf: true } }),
    stray("STRAY002", { action: "create", item: item("A wrong guess") }),
    stray("STRAY003", { item: { itemType: "presentation", title: "A talk", creators: [] } }),
  ]);
  db.locked = true;
  const line = box.getByRole("button", { name: /3 PDFs in Zotero have no entry/ });
  await line.tap();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "nothing runs off the side");
  const card = (key) => box.locator(`[data-testid="stray-open"][data-key="${key}"]`);
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT, fullPage: true });

  await card("STRAY001").getByText("another PDF already").waitFor();
  await card("STRAY001").getByRole("button", { name: "File it there" }).tap();
  // The passcode is asked for once, and what was pressed is then done.
  await box.getByLabel("Sync passcode").fill("secret");
  await box.getByRole("button", { name: "Unlock" }).tap();
  await box.getByText("Filed under “Readers and their notes”").waitFor();
  assert.deepEqual(db.posts, [{ do: "attach", key: "STRAY001", target: "ENTRY001" }]);

  await card("STRAY002").getByRole("button", { name: "It’s something else" }).tap();
  await card("STRAY002").getByLabel("DOI, arXiv link or title").fill("10.1234/22.1");
  await card("STRAY002").getByRole("button", { name: "Find" }).tap();
  await card("STRAY002").getByRole("button", { name: "Use this" }).tap();
  await box.getByText("Filed under “Gadgets in the library”").waitFor();
  assert.equal(db.posts.at(-1).item.title, "Gadgets in the library");

  await card("STRAY003").getByLabel("Authors, separated by ;").fill("Ada Example; Ben Sample");
  await card("STRAY003").getByLabel("Year").fill("2022");
  await card("STRAY003").getByRole("button", { name: "Make this entry" }).tap();
  await box.getByText("Filed under “A talk”").waitFor();
  assert.deepEqual(db.posts.at(-1).item, { itemType: "presentation", title: "A talk", date: "2022", creators: [{ creatorType: "author", firstName: "Ada", lastName: "Example" }, { creatorType: "author", firstName: "Ben", lastName: "Sample" }] });

  await box.locator('[data-testid="stray-done"][data-key="STRAY003"]').getByRole("button", { name: "Undo" }).tap();
  await box.getByText("Put back as it was.").waitFor();
  assert.deepEqual(db.posts.at(-1), { do: "undo", key: "STRAY003" });
  assert.deepEqual(errors, []);
  await page.close();
});

test("a search made before the passcode was typed shows what it found", async () => {
  const { page, db, box } = await open(PHONE, [stray("STRAY001", { item: { itemType: "document", title: "", creators: [] } })]);
  db.locked = true;
  await box.getByRole("button", { name: /1 PDF in Zotero has no entry/ }).tap();
  await box.getByLabel("DOI, arXiv link or title").fill("gadgets");
  await box.getByRole("button", { name: "Find" }).tap();
  await box.getByLabel("Sync passcode").fill("secret");
  await box.getByRole("button", { name: "Unlock" }).tap();
  await box.getByText("Gadgets in the library").waitFor();
  await page.close();
});

test("a second copy is offered for the bin, and the setting is the owner's to turn on", async () => {
  const { page, db, box } = await open({ viewport: { width: 1280, height: 900 } }, [stray("STRAY001", { action: "duplicate", target: { key: "ENTRY001", title: "Readers and their notes", authors: ["Ada Example"], year: 2019, itemType: "book", hasPdf: true } })]);
  await box.getByRole("button", { name: /1 PDF in Zotero has no entry/ }).click();
  const auto = box.getByRole("checkbox", { name: /without asking/ });
  assert.equal(await auto.isChecked(), false);
  await auto.click();
  await page.waitForFunction(() => document.querySelector(".stray-auto input").checked);
  assert.deepEqual(db.posts, [{ do: "auto", on: true }]);
  await box.getByRole("button", { name: "Move this copy to the bin" }).click();
  await box.getByText("Moved to Zotero’s bin.").waitFor();
  assert.deepEqual(db.posts.at(-1), { do: "bin", key: "STRAY001", target: "ENTRY001" });
  await page.close();
});
