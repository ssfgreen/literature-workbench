// A paper's figures and tables in the built app, with every /api route answered from made-up data: drawn in
// the text and in a tab of their own, opened over the screen from either or from a mention, and zoomed.
//
//   npm run build && npm -w apps/web run test:e2e
//
// Its own file and port, so that it can run beside the others.
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test, before, after } from "node:test";
import { chromium } from "playwright";
import { CANDIDATE_PAYLOAD, CORE_PAYLOAD } from "./fixtures.mjs";

const PORT = Number(process.env.FIGURES_PORT || 4329);
const BASE = `http://localhost:${PORT}`;
const webDir = fileURLToPath(new URL("..", import.meta.url));
const PHONE = { viewport: { width: 393, height: 852 }, hasTouch: true, isMobile: true };
const DESK = { viewport: { width: 1280, height: 900 } };
const SHOTS = process.env.SMOKE_SHOTS;

let server;
let browser;

before(async () => {
  const up = () => fetch(BASE).then((r) => r.ok, () => false);
  if (await up()) throw new Error(`Port ${PORT} is already in use; stop that server or set FIGURES_PORT.`);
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

const PROSE = (n) => Array.from({ length: n }, (_, i) => `Line ${i} of a paper that goes on for long enough to fill a column of the page here.`);

/**
 * Two pages. The first has a table between rules, whose first column reads like headings ("1. Plan"), which
 * once had its rows taken for text. The second has a chart, and a mention of the table. With `third`, a last
 * page has Table 2, and the foot of the first a sentence that looks like its caption until that page is read.
 */
function paperPdf(third) {
  const ops = third ? [[], [], []] : [[], []];
  const text = (page, x, y, s, font = "F1", size = 11) => ops[page].push(`BT /${font} ${size} Tf ${x} ${y} Td (${s.replace(/[\\()]/g, "\\$&")}) Tj ET`);
  const rule = (page, y) => ops[page].push(`0.8 w 60 ${y} m 540 ${y} l S`);
  ["As Table 1 shows, the study was run in phases, and each of them had its own methods.", ...PROSE(8)].forEach((l, i) => text(0, 60, 720 - i * 14, l));
  text(0, 60, 570, "Table 1: Phases of the made-up study", "F2");
  rule(0, 560);
  [["Phase", "Objective"], ["1. Plan", "Find a topic"], ["2. Explore", "Describe practice"], ["3. Evaluate", "Count the cards"]].forEach(([a, b], i) => {
    text(0, 60, 546 - i * 18, a, i ? "F2" : "F1");
    text(0, 300, 546 - i * 18, b);
  });
  rule(0, 540);
  rule(0, 484);
  PROSE(12).forEach((l, i) => text(0, 60, 450 - i * 14, l));
  PROSE(5).forEach((l, i) => text(1, 60, 720 - i * 14, l));
  ops[1].push("0.2 0.4 0.8 rg", "120 500 60 80 re f", "220 500 60 120 re f", "320 500 60 40 re f", "0 g");
  text(1, 130, 488, "Before", "F1", 8);
  text(1, 60, 460, "Figure 1: Cards kept in each phase", "F2");
  ["The cards in Figure 1 follow the phases in Table 1, and nothing here mentions Figure 9 by mistake.", ...PROSE(10)].forEach((l, i) => text(1, 60, 420 - i * 14, l));
  if (third) {
    text(0, 60, 100, "Table 2. It is on the last page.", "F2");
    PROSE(5).forEach((l, i) => text(2, 60, 720 - i * 14, l));
    text(2, 60, 620, "Table 2: Cards lost", "F2");
    for (const y of [610, 590, 560]) rule(2, y);
    text(2, 60, 596, "Week");
    text(2, 300, 596, "Cards");
    text(2, 60, 570, "One");
    text(2, 300, 570, "12");
    PROSE(8).forEach((l, i) => text(2, 60, 520 - i * 14, l));
  }
  const n = ops.length;
  const streams = ops.map((o) => o.join("\n"));
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${ops.map((_, i) => `${3 + i} 0 R`).join(" ")}] /Count ${n} >>`,
    ...ops.map((_, i) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${3 + 2 * n} 0 R /F2 ${4 + 2 * n} 0 R >> >> /Contents ${3 + n + i} 0 R >>`),
    ...streams.map((s) => `<< /Length ${s.length} >>\nstream\n${s}\nendstream`),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>",
  ];
  let out = "%PDF-1.4\n";
  const at = objects.map((o, i) => {
    const start = out.length;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return start;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  return `${out}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

/** The Read view of a one-work project, with the work's PDF. */
async function openPaper({ third, marks = [], fullScreen, ...options }) {
  const page = await browser.newPage(options);
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const project = { id: "smoke-project", title: "Smoke project", file: "smoke-project.json", reading_list_tag: "smoke", works: 1 };
  const seed = {
    schema: 1, id: project.id, title: project.title, reading_list_tag: "smoke", source: { title: "A list", pasted: "2026-01-01" },
    brief: "", reading_order: "", tag_legend: "", caveat: "", changes: [], verification: { intro: [], rows: [], truncated: false },
    themes: [{ id: "t1", code: "T1", title: "A theme", summary: "", priority_notes: {} }],
    entries: [{ id: "smoke-entry", theme: "t1", priority: "full", order: 1, source_tag: "in_library", citation: "Example 2021", authors: "Ada Example", year: 2021, title: "Smoke Test Paper One", doi: "10.5555/smoke.one", notes: [] }],
  };
  const payload = { ...CORE_PAYLOAD, nodes: CORE_PAYLOAD.nodes.map((n) => (n.id === "smoke-paper-one" ? { ...n, doi: "10.5555/smoke.one", zotero_pdf_key: "SMOKEPDF" } : n)) };
  await page.addInitScript((fullScreen) => {
    if (!fullScreen) Element.prototype.requestFullscreen = () => Promise.reject(new Error("No full screen in this test"));
    // The third page is not read until the test says so, as in a long paper that is still loading.
    const post = Worker.prototype.postMessage;
    const held = [];
    let holding = true;
    Worker.prototype.postMessage = function (message, ...rest) {
      const send = () => post.call(this, message, ...rest);
      if (holding && message?.data?.pageIndex === 2) held.push(send);
      else send();
    };
    window.readOn = () => {
      holding = false;
      held.forEach((send) => send());
    };
    localStorage.setItem("lit_project_nav_v1", JSON.stringify({ project: "smoke-project", view: "read", entry: "smoke-entry", sideClosed: true }));
  }, !!fullScreen);
  await page.route("**/api/**", (route) => {
    const url = new URL(route.request().url());
    const q = url.searchParams;
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (url.pathname === "/api/graph") return json(q.get("tier") === "candidates" ? CANDIDATE_PAYLOAD : payload);
    if (url.pathname === "/api/projects") return json(q.has("index") ? { ok: true, configured: true, projects: [project] } : q.has("seed") ? seed : { ok: true, configured: true, rows: [] });
    if (url.pathname === "/api/paper-marks") return json({ ok: true, configured: true, marks });
    if (url.pathname === "/api/focus-reading") return json({ ok: true, papers: [] });
    if (url.pathname === "/api/zotero-pdf") return route.fulfill({ status: 200, contentType: "application/pdf", body: paperPdf(third) });
    return json({ ok: false, error: "Not configured in this test." }, 503);
  });
  await page.goto(`${BASE}/?tab=reading`);
  const press = (at) => (options.hasTouch ? at.tap() : at.click());
  const viewer = (label) => page.getByRole("dialog", { name: new RegExp(`^${label} `) });
  const tab = (name) => page.locator(".proj-texttab", { hasText: name });
  const shot = (name) => SHOTS && page.screenshot({ path: `${SHOTS}/figures-${options.viewport.width}-${name}.png` });
  return { page, errors, press, viewer, tab, shot };
}

/** Waits for a canvas to have something dark drawn on it, and gives its shape. */
const drawn = (canvas) =>
  canvas.evaluate(async (c) => {
    for (let i = 0; i < 60; i++) {
      if (c.width > 300) {
        const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
        let dark = 0;
        for (let p = 0; p < d.length; p += 4) if (d[p + 3] > 200 && d[p] < 120) dark++;
        if (dark > 200) return { dark, ratio: c.width / c.height };
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  });
const zoomOf = (viewer) => viewer.locator(".figv-stage").getAttribute("data-zoom").then(Number);

for (const [where, options] of [["a phone", PHONE], ["a desktop", DESK]]) {
  test(`on ${where}, tables and figures are drawn in the text, and open from there and from a mention`, async () => {
    const { page, errors, press, viewer, tab, shot } = await openPaper(options);
    await press(tab("Full text"));
    const figures = page.locator(".learn-text .learn-figure");
    await figures.nth(1).waitFor();
    assert.equal(await figures.count(), 2);
    for (const i of [0, 1]) {
      await figures.nth(i).scrollIntoViewIfNeeded();
      const got = await drawn(figures.nth(i).locator("canvas"));
      assert.ok(got, `figure ${i} is drawn`);
      // The table alone is wide and low: its rules say where it ends.
      if (!i) assert.ok(got.ratio > 4 && got.ratio < 8, `the table's shape: ${got.ratio}`);
    }
    await shot("text");
    // Its cells are in the picture and no longer run on as text.
    const words = await page.locator(".learn-text").innerText();
    assert.ok(!words.includes("Describe practice"), "the table's cells are not text");
    assert.ok(words.includes("Line 11 of a paper"), "the text after it is");

    await press(figures.nth(0).locator("canvas"));
    await viewer("Table 1").waitFor();
    assert.ok(await drawn(viewer("Table 1").locator("canvas")));
    await press(viewer("Table 1").getByRole("button", { name: "Close" }));
    await viewer("Table 1").waitFor({ state: "detached" });

    const mention = page.locator(".fig-ref", { hasText: "Figure 1" }).first();
    await mention.scrollIntoViewIfNeeded();
    await press(mention);
    await viewer("Figure 1").waitFor();
    await page.keyboard.press("Escape");
    await viewer("Figure 1").waitFor({ state: "detached" });
    assert.ok(await page.locator(".learn-text").isVisible(), "the reader is still open behind it");
    assert.equal(await page.locator(".fig-ref", { hasText: "Figure 9" }).count(), 0, "a figure the paper does not have is no link");
    assert.deepEqual(errors, []);
    await page.close();
  });

  test(`on ${where}, the tab lists every figure and table, and one zooms, moves and leads to the next`, async () => {
    const { page, errors, press, viewer, tab, shot } = await openPaper(options);
    await press(tab("Figures and tables"));
    const figures = page.locator(".learn-text .learn-figure");
    await figures.nth(1).waitFor();
    assert.equal(await page.locator(".learn-text .learn-text-p").count(), 0, "only figures and tables");
    assert.ok(await drawn(figures.nth(0).locator("canvas")));
    await shot("tab");

    await press(figures.nth(0).locator("canvas"));
    const table = viewer("Table 1");
    await table.waitFor();
    assert.ok(await drawn(table.locator("canvas")));
    await shot("open");
    // It fills the width, and every button is in view and big enough for a finger.
    const { width, height } = options.viewport;
    const picture = await table.locator("canvas").boundingBox();
    assert.ok(picture.width > width * 0.9 && picture.width <= width, `as wide as the screen: ${picture.width}`);
    for (const b of await table.getByRole("button").all()) {
      const box = await b.boundingBox();
      assert.ok(box.width >= 44 && box.height >= 44 && box.x >= 0 && box.x + box.width <= width && box.y >= 0 && box.y + box.height <= height, `${await b.innerText()}: ${JSON.stringify(box)}`);
    }

    const stage = await table.locator(".figv-stage").boundingBox();
    const middle = [stage.x + stage.width / 2, stage.y + stage.height / 2];
    if (options.hasTouch) {
      // Two fingers moving apart, as the phone sends them.
      const cdp = await page.context().newCDPSession(page);
      const fingers = (gap) => [-gap, gap].map((d, id) => ({ x: middle[0] + d, y: middle[1], id }));
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: fingers(30) });
      for (const gap of [45, 60, 75, 90]) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: fingers(gap) });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      const pinched = await zoomOf(table);
      assert.ok(pinched > 2.3 && pinched < 3.7, `pinched to ${pinched}`);
      assert.equal(await page.evaluate(() => window.visualViewport.scale), 1, "the page itself did not zoom");
      await page.touchscreen.tap(...middle);
      await page.touchscreen.tap(...middle);
      await page.waitForFunction(() => document.querySelector(".figv-stage").dataset.zoom === "1.00");
    } else {
      await page.mouse.move(...middle);
      await page.mouse.wheel(0, -500);
      await page.waitForFunction(() => Number(document.querySelector(".figv-stage").dataset.zoom) > 2);
      await table.getByRole("button", { name: "Fit to the screen" }).click();
    }
    await press(table.getByRole("button", { name: "Zoom in" }));
    await press(table.getByRole("button", { name: "Zoom in" }));
    assert.ok((await zoomOf(table)) > 2);
    await shot("zoomed");
    // Dragged far to the right, it stops at its left edge.
    await page.mouse.move(...middle);
    await page.mouse.down();
    await page.mouse.move(middle[0] + 3000, middle[1], { steps: 4 });
    await page.mouse.up();
    const dragged = await table.locator("canvas").boundingBox();
    assert.ok(dragged.x >= 0 && dragged.x < 20, `its left edge is at ${dragged.x}`);

    await press(table.getByRole("button", { name: "Whole page" }));
    await page.waitForFunction(() => {
      const c = document.querySelector(".figv-picture canvas");
      return c && c.width < c.height;
    });
    await press(table.getByRole("button", { name: "Next figure or table" }));
    await viewer("Figure 1").waitFor();
    assert.equal(await zoomOf(viewer("Figure 1")), 1, "the next one starts whole");
    await press(viewer("Figure 1").getByRole("button", { name: "Close" }));
    await viewer("Figure 1").waitFor({ state: "detached" });
    assert.deepEqual(errors, []);
    await page.close();
  });
}

test("going to the figures and back keeps the place in the text", async () => {
  const { page, press, tab } = await openPaper(PHONE);
  await press(tab("Full text"));
  const second = page.locator('.learn-text [data-page="2"]').first();
  await second.waitFor();
  const top = () =>
    second.evaluate((el) => {
      let box = el;
      while (!/auto|scroll/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
      return el.getBoundingClientRect().top - box.getBoundingClientRect().top;
    });
  await second.evaluate((el) => {
    let box = el;
    while (!/auto|scroll/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
    box.scrollTop += el.getBoundingClientRect().top - box.getBoundingClientRect().top + 20;
  });
  await page.locator(".learn-pdf-page", { hasText: "2 / 2" }).waitFor();
  const before = await top();
  // Pressed without scrolling up to it, as the keyboard would.
  await tab("Figures and tables").evaluate((b) => b.click());
  await page.locator(".learn-text .learn-figure").first().waitFor();
  await tab("Full text").evaluate((b) => b.click());
  await page.locator(".learn-text .learn-text-p").first().waitFor();
  await page.waitForTimeout(200);
  assert.ok(Math.abs((await top()) - before) < 40, `from ${before} to ${await top()}`);
  await page.close();
});

test("focus mode has the figures too", async () => {
  const { page, errors, press, viewer, tab, shot } = await openPaper(PHONE);
  await page.getByText("Focus", { exact: true }).first().click();
  const focus = page.getByRole("dialog", { name: /^Focus mode/ });
  await focus.waitFor();
  await page.keyboard.press("f");
  await press(focus.locator(".proj-texttab", { hasText: "Figures and tables" }));
  await press(focus.locator(".learn-figure canvas").first());
  await viewer("Table 1").waitFor();
  await shot("focus");
  await page.keyboard.press("Escape");
  await viewer("Table 1").waitFor({ state: "detached" });
  assert.ok(await focus.isVisible(), "Escape closed the table and not focus mode");
  assert.deepEqual(errors, []);
  await page.close();
});

test("an open figure stays as it is, zoomed in, while the rest of the paper is read", async () => {
  const { page, errors, press, viewer, tab } = await openPaper({ ...PHONE, third: true });
  await press(tab("Figures and tables"));
  // (Table 1, the sentence that looks like a caption of Table 2, and Figure 1, which is then the second.)
  await page.locator(".learn-text .learn-figure").nth(2).waitFor();
  await press(page.locator('.learn-text [data-figure="Figure 1"]').first());
  const figure = viewer("Figure 1");
  await figure.locator("canvas").waitFor();
  await press(figure.getByRole("button", { name: "Zoom in" }));
  const zoom = await zoomOf(figure);
  assert.ok(zoom > 1);
  await figure.locator("canvas").evaluate((c) => (c.dataset.same = "yes"));
  await page.evaluate(() => window.readOn());
  await page.locator('.learn-text .learn-figure-page', { hasText: "3" }).waitFor({ state: "attached" });
  assert.equal(await page.locator(".learn-text .learn-figure").count(), 3);
  await page.waitForTimeout(200);
  assert.ok(await figure.isVisible(), "the same figure is open");
  assert.equal(await zoomOf(figure), zoom);
  assert.equal(await figure.locator("canvas").getAttribute("data-same"), "yes", "and was not drawn again");
  assert.deepEqual(errors, []);
  await page.close();
});

test("a mention inside the reader's own highlight opens the table, unless it is all that is highlighted", async () => {
  const mark = (id, quote, page) => ({ id, page, quote, color: "#ffd400", comment: "" });
  const { page, press, viewer, tab } = await openPaper({ ...DESK, marks: [mark("m-long", "As Table 1 shows, the study was run in phases", 1), mark("m-only", "Table 1", 2)] });
  await press(tab("Full text"));
  await press(page.locator('.fig-ref:has([data-mark="m-long"]), [data-mark="m-long"] .fig-ref').first());
  await viewer("Table 1").waitFor();
  await page.keyboard.press("Escape");
  await viewer("Table 1").waitFor({ state: "detached" });
  const only = page.locator('[data-mark="m-only"]').first();
  await only.scrollIntoViewIfNeeded();
  await page.waitForTimeout(300); // scrolling closes the highlight's pop-up
  await press(only);
  await page.locator(".ah-pop").waitFor();
  assert.equal(await viewer("Table 1").count(), 0, "a tap here opens the highlight, or it could not be removed");
  await page.close();
});

test("in full screen, where the browser keeps Escape, it closes the figure and then focus mode", async () => {
  const { page, press, viewer } = await openPaper({ ...DESK, fullScreen: true });
  await page.getByText("Focus", { exact: true }).first().click();
  const focus = page.getByRole("dialog", { name: /^Focus mode/ });
  await focus.waitFor();
  await page.waitForFunction(() => !!document.fullscreenElement);
  await page.keyboard.press("f");
  await press(focus.locator(".learn-figure canvas").first());
  await viewer("Table 1").waitFor();
  // What Escape does there: the page hears only that full screen has ended.
  await page.evaluate(() => document.exitFullscreen());
  await viewer("Table 1").waitFor({ state: "detached" });
  assert.ok(await focus.isVisible());
  await page.keyboard.press("Escape");
  await focus.waitFor({ state: "detached" });
  await page.close();
});
