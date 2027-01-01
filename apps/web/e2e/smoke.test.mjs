// Browser smoke test for the viewer: progressive load, switching tabs, a screening decision and the
// paper page, against the built app (vite preview) with every /api route answered from fixtures.
//
//   npm run build && npm -w apps/web run test:e2e
//
// Needs a Chromium for Playwright (`npx playwright install chromium` once, or PLAYWRIGHT_BROWSERS_PATH).
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test, before, after } from "node:test";
import { chromium } from "playwright";
import { CANDIDATE_PAYLOAD, CORE_PAYLOAD, EVIDENCE, MEMORY_HIGHLIGHTS, RUN_HITS, VIEWER_CONFIG, memoryPrompt } from "./fixtures.mjs";

const PORT = Number(process.env.SMOKE_PORT || 4317);
const BASE = `http://localhost:${PORT}`;
const webDir = fileURLToPath(new URL("..", import.meta.url));

let server;
let browser;

async function waitForServer(url, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`vite preview did not start on ${url}`);
}

before(async () => {
  // Refuse to start if something already answers on the port: the test would run against it.
  const stale = await fetch(BASE).then(
    () => true,
    () => false
  );
  if (stale) throw new Error(`Port ${PORT} is already in use; stop that server or set SMOKE_PORT.`);
  const viteBin = fileURLToPath(new URL("../node_modules/vite/bin/vite.js", import.meta.url));
  const rootVite = fileURLToPath(new URL("../../../node_modules/vite/bin/vite.js", import.meta.url));
  const { existsSync } = await import("node:fs");
  server = spawn(process.execPath, [existsSync(viteBin) ? viteBin : rootVite, "preview", "--port", String(PORT), "--strictPort"], {
    cwd: webDir,
    stdio: "ignore",
  });
  const exited = new Promise((_, reject) => server.once("exit", (code) => reject(new Error(`vite preview exited early (code ${code})`))));
  exited.catch(() => {});
  await Promise.race([waitForServer(BASE), exited]);
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  server?.removeAllListeners("exit");
  server?.kill();
});

/** A page whose /api calls are answered from the fixtures; records writes and uncaught errors. */
async function openPage(options) {
  const page = await browser.newPage(options);
  const errors = [];
  const writes = [];
  page.on("pageerror", (e) => errors.push(e.message));
  // An older build left the passcode here in plain text; the viewer must remove it on start-up.
  await page.addInitScript(() => localStorage.setItem("lit_sync_passcode_v1", "left-by-an-old-build"));
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (req.method() !== "GET") writes.push({ path: url.pathname, body: req.postDataJSON(), headers: req.headers() });
    switch (url.pathname) {
      case "/api/graph":
        return json(url.searchParams.get("tier") === "candidates" ? CANDIDATE_PAYLOAD : CORE_PAYLOAD);
      case "/api/config":
        return json({ ok: true, configured: true, config: VIEWER_CONFIG });
      case "/api/extractions":
        if (url.searchParams.get("facets") !== "1") break;
        return json({
          ok: true,
          configured: true,
          migrated: true,
          sealed_count: EVIDENCE.sealed_count,
          rows: url.searchParams.get("reveal") === "1"
            ? [...EVIDENCE.rows, { paper_id: "smoke-paper-one-sealed", sealed: true, provenance: "agent_draft", quotes_passed: 0, quotes_failed: 0, facets: {} }]
            : EVIDENCE.rows,
        });
      case "/api/memory":
        return json({ ok: true, configured: false });
      case "/api/search-run-hits":
        return json({ ok: true, hits: RUN_HITS[url.searchParams.get("run_id")] ?? [] });
      case "/api/screening":
        if (req.method() === "GET") return json({ ok: true, decisions: {} });
        return json({
          ok: true,
          decisions: Object.fromEntries((req.postDataJSON()?.decisions ?? []).map((d) => [d.id, { decision: d.decision }])),
        });
    }
    // Everything else behaves as on a deployment without that feature configured.
    return json({ ok: false, error: "Not configured in the smoke test." }, 503);
  });
  return { page, errors, writes };
}

test("loads progressively, switches tabs, saves a screening decision and opens a paper page", async () => {
  const { page, errors, writes } = await openPage();
  const tab = (label) => page.locator(".tabs .tab-btn", { hasText: label }).first();

  await page.goto(`${BASE}/?tab=library`);
  await page.getByText("Smoke Test Paper One").first().waitFor();
  // The candidate tier arrives in the background and fills the Discover tab's count (kept out of the label, in its tooltip).
  await page.locator('.tabs .tab-btn[data-count="1"]', { hasText: /^Discover$/ }).waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("lit_sync_passcode_v1")), null);

  // Browse: the old Library link opens the table; the switch shows the graph, then the author table.
  const toggle = (group, label) => page.locator(`.browse-head [aria-label="${group}"] button`, { hasText: label });
  assert.equal(await toggle("Show as", "Table").getAttribute("aria-pressed"), "true");
  await toggle("Show as", "Graph").click();
  await page.locator(".graph-wrap canvas").first().waitFor();
  assert.match(page.url(), /tab=graph/);
  await toggle("Show as", "Table").click();
  await toggle("Browse", "Authors").click();
  await page.locator(".author-table").waitFor();
  assert.match(page.url(), /tab=library&view=authors/);
  await toggle("Browse", "Papers").click();
  await page.getByText("Smoke Test Paper One").first().waitFor();

  // Discover: Searches, then the run log, a run's hits (fetched when expanded), then the other sections.
  await tab(/^Discover/).click();
  await page.getByText("R-SMOKE-1").first().click();
  await page.getByText("Off Topic Record").waitFor();
  await page.getByText("Smoke Candidate One").first().waitFor();
  // Coverage and Pipeline are reached from the Log's header and from the "..." menu, then "← Log" leads back.
  await page.locator(".discover-audit-links button", { hasText: "Coverage" }).click();
  await page.getByText("Synthetic lens").waitFor();
  await page.locator(".discover-back").click();
  await page.getByText("R-SMOKE-1").first().waitFor();
  await page.locator(".topbar-overflow > .tab-btn").click();
  await page.getByRole("menuitem", { name: /Pipeline/ }).click();
  await page.getByText("Identified", { exact: true }).waitFor();

  // Screening, from the Discover sidebar: include the candidate and see the decision posted, without a stored passcode.
  await page.locator(".prisma-nav-btn", { hasText: "Screening" }).click();
  await page.getByText("Smoke Candidate One").first().waitFor();
  const saved = page.waitForResponse((r) => r.url().endsWith("/api/screening") && r.request().method() === "POST", { timeout: 15000 });
  await page.getByRole("button", { name: "Include", exact: true }).first().click();
  await saved;
  const post = writes.find((w) => w.path === "/api/screening");
  assert.ok(post, "a screening decision was posted");
  assert.deepEqual(
    post.body.decisions.map((d) => [d.id, d.decision]),
    [["cand-smoke-one", "include"]]
  );
  assert.equal(post.headers["x-sync-passcode"], undefined);

  // Home is Read, first in the tabs; an old graph link with no tab still opens the graph.
  await page.goto(`${BASE}/`);
  await page.locator(".read-switch").waitFor();
  assert.deepEqual(
    (await page.locator(".tabs > .tab-btn").allInnerTexts()).slice(0, 3),
    ["Read", "Browse", "Discover"]
  );
  // The bar carries no counts or catalogue stats: those are in the "..." menu.
  assert.equal(await page.locator(".brand .subtitle").count(), 0);
  await page.locator(".topbar-overflow > .tab-btn").click();
  await page.locator(".topbar-overflow-note", { hasText: /works · .* links/ }).first().waitFor();
  await page.keyboard.press("Escape");
  await page.goto(`${BASE}/?paper=smoke-paper-one`);
  await page.locator(".graph-wrap canvas").first().waitFor();

  // The paper page, opened straight from its URL.
  await page.goto(`${BASE}/?tab=paper&paper=smoke-paper-one`);
  await page.getByText("An abstract for Smoke Test Paper One.").first().waitFor();

  assert.deepEqual(errors, []);
  await page.close();
});

test("on a phone the tabs open from a burger menu", async () => {
  const { page, errors } = await openPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await page.goto(`${BASE}/?tab=library`);
  await page.getByText("Smoke Test Paper One").first().waitFor();

  const burger = page.locator(".nav-burger");
  const nav = page.locator("#main-nav");
  assert.equal(await nav.isVisible(), false, "the tabs are hidden until the menu opens");
  assert.equal(await burger.innerText(), "Browse");

  await burger.click();
  await nav.waitFor({ state: "visible" });
  assert.equal(await burger.getAttribute("aria-expanded"), "true");
  await nav.locator(".tab-btn", { hasText: /^Read$/ }).click();
  await nav.waitFor({ state: "hidden" });
  assert.equal(await burger.innerText(), "Read");
  assert.doesNotMatch(page.url(), /tab=/, "Read is the home page");

  // Tapping outside the open menu closes it without changing the view.
  await burger.click();
  await nav.waitFor({ state: "visible" });
  await page.mouse.click(195, 800);
  await nav.waitFor({ state: "hidden" });
  assert.equal(await burger.innerText(), "Read");

  assert.deepEqual(errors, []);
  await page.close();
});

test("a reading list row opens focus mode and has Focus, Graph, Paper and Zotero buttons", async () => {
  const { page, errors } = await openPage();
  const items = [
    { item_id: "smoke-paper-one", added_at: "2026-01-01", position: 1, status: "to_read", projects: [] },
    { item_id: "smoke-paper-two", added_at: "2026-01-02", position: 2, status: "to_read", projects: [] },
  ];
  await page.route("**/api/reading-list", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, items }) })
  );
  await page.goto(`${BASE}/?tab=reading`);
  const row = page.locator('[data-reading-row="smoke-paper-two"]');
  await row.waitFor();
  const buttons = row.locator("[data-reading-open]");
  assert.deepEqual(await buttons.locator(".ext-link").allInnerTexts(), ["Focus", "Graph", "Paper", "Zotero"]);
  // Not in Zotero, so its Zotero button is off.
  assert.equal(await buttons.getByRole("button", { name: "Zotero" }).isDisabled(), true);

  // A double click to select text in the row does not open focus mode.
  await row.locator("[data-reading-title]").dblclick();
  await page.waitForTimeout(500);
  assert.equal(await page.getByRole("dialog").count(), 0);

  // A single click on the row itself opens focus mode at that work.
  await row.locator("[data-reading-title]").click();
  const focus = page.getByRole("dialog", { name: "Focus mode: Smoke Test Paper Two" });
  await focus.waitFor();
  await page.getByRole("button", { name: "Leave focus mode" }).click();
  await focus.waitFor({ state: "hidden" });

  // The status menu keeps its own click.
  await row.getByLabel("Reading status").click();
  assert.equal(await page.getByRole("dialog").count(), 0);

  // Paper opens the paper page instead.
  await buttons.getByRole("button", { name: "Paper" }).click();
  await page.getByText("An abstract for Smoke Test Paper Two.").first().waitFor();
  assert.match(page.url(), /tab=paper/);

  assert.deepEqual(errors, []);
  await page.close();
});

test("the Browse filters keep only works with a chosen reading list tag, and the link remembers it", async () => {
  const { page, errors } = await openPage();
  const items = [
    { item_id: "smoke-paper-one", added_at: "2026-01-01", position: 1, status: "to_read", projects: ["Chapter 2"] },
    { item_id: "smoke-paper-two", added_at: "2026-01-02", position: 2, status: "to_read", projects: ["Methods"] },
  ];
  await page.route("**/api/reading-list", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, items }) })
  );
  await page.goto(`${BASE}/?tab=library`);
  const works = page.locator(".browse-table");
  await works.getByText("Smoke Test Paper Two").first().waitFor();
  const pill = page.getByRole("group", { name: "Reading list tag" }).getByRole("button", { name: "Chapter 2" });
  await page.locator(".fs-fold-btn", { hasText: "Reading list" }).click();
  await pill.click();
  await works.getByText("Smoke Test Paper Two").first().waitFor({ state: "detached" });
  await works.getByText("Smoke Test Paper One").first().waitFor();
  assert.equal(await pill.getAttribute("aria-pressed"), "true");
  await page.waitForFunction(() => new URL(location.href).searchParams.get("rlt") === "chapter 2");

  // The graph shares the filter, and a reload keeps it.
  await page.locator('.browse-head [aria-label="Show as"] button', { hasText: "Graph" }).click();
  await page.locator(".graph-wrap canvas").first().waitFor();
  await page.reload();
  await page.locator(".graph-wrap canvas").first().waitFor();
  assert.equal(new URL(page.url()).searchParams.get("rlt"), "chapter 2");

  assert.deepEqual(errors, []);
  await page.close();
});

/** A one-page PDF with a line of text per entry, 14pt apart, made here so no paper is kept in the repo. */
function textPdf(lines, pages = 1) {
  const text = lines.map((l) => `(${l}) Tj T*`).join("\n");
  const stream = `BT /F1 11 Tf 14 TL 72 720 Td\n${text}\nET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${Array(pages).fill("3 0 R").join(" ")}] /Count ${pages} >>`,
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets = objects.map((o, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  return `${out}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

test("in the full text, a passage's marker is level with the line the passage starts on", async () => {
  const lines = [
    "Readers often keep notes while they work through a long paper, and they return to",
    "those notes when they write. The habit is old, but the tools for it have changed a",
    "great deal in recent years, and so have the ways in which people decide what to keep.",
    "Some of them copy whole sentences and others write a few words in the margin instead.",
    "Offloading memory to a tool changes what a reader monitors during the task itself, and",
    "that change can be measured. The rest of this paragraph goes on for a while so that",
    "the passage has ordinary text after it as well as before it, as it would in a paper.",
  ];
  const quote = "Offloading memory to a tool changes what a reader monitors during the task itself";
  const body = lines.join(" ");
  const start = body.indexOf(quote);
  const payload = { ...CORE_PAYLOAD, nodes: CORE_PAYLOAD.nodes.map((n) => (n.id === "smoke-paper-one" ? { ...n, zotero_pdf_key: "SMOKEPDF" } : n)) };
  const items = [{ item_id: "smoke-paper-one", added_at: "2026-01-01", position: 1, status: "to_read", projects: [] }];
  const highlights = {
    model: "a test model",
    coverage: 0.2,
    stale: false,
    items: [{ seq: 0, start, end: start + quote.length, colour: "yellow", quote, why: "The main claim.", page: 1 }],
  };
  for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
    const { page, errors } = await openPage({ viewport });
    // Focus mode goes full screen, and a full screen window cannot be resized below.
    await page.addInitScript(() => {
      Element.prototype.requestFullscreen = () => Promise.reject(new Error("No full screen in this test"));
    });
    const answer = (pattern, f) =>
      page.route(pattern, (route) =>
        route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(f(new URL(route.request().url()).searchParams)) })
      );
    await answer("**/api/graph**", (q) => (q.get("tier") === "candidates" ? CANDIDATE_PAYLOAD : payload));
    await answer("**/api/reading-list", () => ({ ok: true, items }));
    await answer("**/api/focus-reading**", (q) =>
      q.get("paper_id")
        ? { ok: true, text: { format_version: 1, sha256: "x", chars: body.length, pages: 1, body }, highlights }
        : { ok: true, papers: [{ paper_id: "smoke-paper-one", chars: body.length, pages: 1, kept: 1, coverage: 0.2 }] }
    );
    await page.route("**/api/zotero-pdf**", (route) => route.fulfill({ status: 200, contentType: "application/pdf", body: textPdf(lines) }));
    await page.goto(`${BASE}/?tab=reading`);
    await page.locator('[data-reading-row="smoke-paper-one"] [data-reading-title]').click();
    await page.getByRole("dialog", { name: /^Focus mode/ }).waitFor();
    await page.keyboard.press("f");
    const whole = page.getByRole("button", { name: "Whole text" });
    await page.locator(".learn-text .learn-key").first().waitFor();
    if ((await whole.getAttribute("aria-pressed")) !== "true") await whole.click();
    await page.locator(".learn-text", { hasText: "Readers often keep notes" }).waitFor();

    // The middle of the marker against the passage's first line, and the paragraph's first line.
    const measure = () =>
      page.evaluate(() => {
        const dot = document.querySelector(".learn-text-dot").getBoundingClientRect();
        const key = document.querySelector(".learn-text .learn-key");
        // The passage's span has no box of its own (learn.css): measure its words.
        const words = document.createRange();
        words.selectNodeContents(key);
        const line = [...words.getClientRects()].find((r) => r.width > 1);
        return { middle: dot.top + dot.height / 2, top: line.top, bottom: line.bottom, blockTop: key.parentElement.getBoundingClientRect().top };
      });
    const level = (m, when) => {
      assert.ok(m.top - m.blockTop > 20, `${when}: the passage starts below the paragraph's first line`);
      assert.ok(m.middle > m.top && m.middle < m.bottom, `${when}: marker at ${m.middle}, passage's line ${m.top} to ${m.bottom}`);
    };
    level(await measure(), `${viewport.width}px`);
    if (process.env.SMOKE_SHOTS) await page.screenshot({ path: `${process.env.SMOKE_SHOTS}/markers-${viewport.width}.png` });
    // Narrower, the text reflows and the marker moves with its line.
    await page.setViewportSize({ width: viewport.width === 390 ? 340 : 1000, height: viewport.height });
    await page.waitForTimeout(300);
    level(await measure(), `${viewport.width}px, then narrower`);
    assert.deepEqual(errors, []);
    await page.close();
  }
});

/** Every box a finger could scroll around the full text, its switches or the page itself: there should be one. */
const scrollers = (page) =>
  page.evaluate((width) => {
    const out = [];
    const can = (v) => v === "auto" || v === "scroll";
    const paper = document.querySelector(".proj-focus-paper") ?? document.querySelector(".proj-paper");
    for (const el of [...paper.querySelectorAll("*"), ...ancestors(paper)]) {
      const s = getComputedStyle(el);
      const name = el.className || el.tagName;
      if (can(s.overflowY) && el.scrollHeight > el.clientHeight + 1) out.push(`${name} up and down`);
      if (can(s.overflowX) && el.scrollWidth > el.clientWidth + 1) out.push(`${name} sideways`);
    }
    // The emulated phone widens its window to fit what sticks out, so this is against the screen's own width.
    if (document.documentElement.scrollWidth > width) out.push("the page sideways");
    return out;
    function ancestors(el) {
      return el ? [el, ...ancestors(el.parentElement)] : [];
    }
  }, page.viewportSize().width);

/** Fields Safari would zoom the page into, and leave it shifted sideways: text under 16px. */
const zoomingFields = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll(".proj-reader, .proj-focus")].flatMap((root) =>
      [...root.querySelectorAll("textarea, input:not([type=checkbox], [type=range]), [contenteditable=true]")]
        .filter((el) => parseFloat(getComputedStyle(el).fontSize) < 16)
        .map((el) => `${el.className || el.tagName} ${getComputedStyle(el).fontSize}`)
    )
  );

/** Scrolls whatever box holds the text until `text` is a little below its top. */
const scrollToText = (page, text) =>
  page.locator(".learn-text [data-page]", { hasText: text }).first().evaluate((el) => {
    let box = el;
    while (!/auto|scroll/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
    box.scrollTop += el.getBoundingClientRect().top - box.getBoundingClientRect().top;
  });

/** The Read view of a one-work project, with the work's full text from a made-up PDF of four pages. */
async function openFullText(viewport) {
  // Words with nowhere to break, as in a reference list, and enough lines to scroll.
  const lines = [
    "Readers often keep notes while they work through a long paper, and they return to",
    "https://example.org/a/very/long/address/that/has/no/spaces/in/it/and/runs/past/the/edge/of/a/phone",
    ...Array.from({ length: 45 }, (_, i) => `Line ${i} of a paper that goes on for long enough to need scrolling on a phone.`),
  ];
  const payload = { ...CORE_PAYLOAD, nodes: CORE_PAYLOAD.nodes.map((n) => (n.id === "smoke-paper-one" ? { ...n, doi: "10.5555/smoke.one", zotero_pdf_key: "SMOKEPDF" } : n)) };
  const body = lines.join(" ");
  // Ten passages in each colour: two-digit counts make the row of colours as wide as it gets.
  const items = ["purple", "yellow", "orange", "blue"].flatMap((colour, c) =>
    Array.from({ length: 10 }, (_, k) => {
      const quote = `Line ${c * 10 + k} of a paper that goes`;
      const start = body.indexOf(quote);
      return { seq: c * 10 + k, start, end: start + quote.length, colour, quote, why: "Why an agent picked this passage.", page: 1 };
    })
  );
  const highlights = { model: "a test model", coverage: 0.2, stale: false, items };
  const project = { id: "smoke-project", title: "Smoke project", file: "smoke-project.json", reading_list_tag: "smoke", works: 1 };
  const seed = {
    schema: 1, id: project.id, title: project.title, reading_list_tag: "smoke", source: { title: "A list", pasted: "2026-01-01" },
    brief: "", reading_order: "", tag_legend: "", caveat: "", changes: [], verification: { intro: [], rows: [], truncated: false },
    themes: [{ id: "t1", code: "T1", title: "A theme", summary: "", priority_notes: {} }],
    entries: [{ id: "smoke-entry", theme: "t1", priority: "full", order: 1, source_tag: "in_library", citation: "Example 2021", authors: "Ada Example", year: 2021, title: "Smoke Test Paper One", doi: "10.5555/smoke.one", notes: [] }],
  };
  const { page, errors } = await openPage({ viewport, hasTouch: true, isMobile: true });
  page.setDefaultTimeout(8000);
  await page.addInitScript(() => {
    Element.prototype.requestFullscreen = () => Promise.reject(new Error("No full screen in this test"));
    localStorage.setItem("lit_project_nav_v1", JSON.stringify({ project: "smoke-project", view: "read", entry: "smoke-entry", sideClosed: true }));
  });
  const answer = (pattern, f) =>
    page.route(pattern, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(f(new URL(route.request().url()).searchParams)) }));
  await answer("**/api/graph**", (q) => (q.get("tier") === "candidates" ? CANDIDATE_PAYLOAD : payload));
  await answer("**/api/projects?**", (q) => (q.has("index") ? { ok: true, configured: true, projects: [project] } : q.has("seed") ? seed : { ok: true, configured: true, rows: [] }));
  await answer("**/api/focus-reading**", (q) =>
    q.get("paper_id")
      ? { ok: true, text: { format_version: 1, sha256: "x", chars: body.length, pages: 1, body }, highlights }
      : { ok: true, papers: [{ paper_id: "smoke-paper-one", chars: body.length, pages: 1, kept: 1, coverage: 0.2 }] }
  );
  await page.route("**/api/zotero-pdf**", (route) => route.fulfill({ status: 200, contentType: "application/pdf", body: textPdf(lines, 4) }));
  await page.goto(`${BASE}/?tab=reading`);
  await page.locator(".proj-texttab", { hasText: "Full text" }).click();
  await wholeText(page);
  return { page, errors };
}

async function wholeText(page) {
  const whole = page.getByRole("button", { name: "Whole text" });
  await page.locator(".learn-text .learn-key").first().waitFor();
  if ((await whole.getAttribute("aria-pressed")) !== "true") await whole.click();
  // The last page's text is in.
  await page.locator('.learn-text [data-page="4"]').first().waitFor();
}

async function openFocus(page) {
  await page.getByText("Focus", { exact: true }).first().click();
  await page.getByRole("dialog", { name: /^Focus mode/ }).waitFor();
  await page.keyboard.press("f");
  await wholeText(page);
}

for (const [device, viewport] of [
  ["narrow phone", { width: 360, height: 740 }],
  ["phone", { width: 393, height: 852 }],
  ["tablet held upright", { width: 820, height: 1180 }],
])
  test(`on a ${device} the full text has one scroll, up and down, in the Read view and in focus mode`, async () => {
    const { page, errors } = await openFullText(viewport);
    const check = async (where) => {
      const shot = (name) => process.env.SMOKE_SHOTS && page.screenshot({ path: `${process.env.SMOKE_SHOTS}/scroll-${viewport.width}-${where}-${name}.png` });
      await shot("top");
      const found = await scrollers(page);
      assert.equal(found.length, 1, `${where}: ${found.join(", ")}`);
      assert.match(found[0], /up and down$/);
      assert.deepEqual(await zoomingFields(page), [], `${where}: fields that zoom the page`);

      // Only the passages, with their +/- buttons in the margin.
      const whole = page.getByRole("button", { name: "Whole text" });
      await whole.click();
      await page.locator(".learn-text.is-condensed .learn-more").first().waitFor();
      assert.deepEqual((await scrollers(page)).filter((s) => s.endsWith("sideways")), [], `${where}, only the passages`);
      await wholeText(page);

      // The pop-up of a passage at the right of its line stays on the screen.
      const [right] = await page.locator(".learn-text .learn-key").evaluateAll((els) => els.map((el, i) => {
        // The span has no box of its own (learn.css): measure its words.
        const words = document.createRange();
        words.selectNodeContents(el);
        return [words.getClientRects()[0].left, i];
      }).sort((a, b) => b[0] - a[0]).map((x) => x[1]));
      await page.locator(".learn-text .learn-key").nth(right).click();
      await page.locator(".learn-passage-pop").waitFor();
      assert.deepEqual((await scrollers(page)).filter((s) => s.endsWith("sideways")), [], `${where}, a passage's pop-up`);
      await page.keyboard.press("Escape");

      // Scrolled into the paper, the heading and the switches are gone and the page number is not.
      const number = page.locator(".learn-pdf-page", { has: page.getByRole("status").filter({ hasText: /^[1-4] \/ 4$/ }) });
      await scrollToText(page, /^p\. 3/);
      await page.locator(".learn-pdf-page", { hasText: "3 / 4" }).waitFor();
      const pane = await page.locator(where === "focus" ? ".proj-focus-paper" : ".proj-paper").boundingBox();
      const at = await number.boundingBox();
      assert.ok(Math.abs(at.y - pane.y) < 3, `${where}: page number at ${at.y}, pane at ${pane.y}`);
      const switches = await page.locator(".fpr-toolbar").boundingBox();
      assert.ok(switches.y + switches.height <= pane.y, `${where}: the switches are still on screen`);

      // Words selected: the colours dock over the page, and most of the rest of it is still the paper.
      await page.locator('.learn-text [data-page="3"]', { hasText: "Readers often" }).first().evaluate((el) => {
        const words = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        while (!words.nextNode().data.includes("Readers often"));
        const range = document.createRange();
        range.setStart(words.currentNode, 0);
        range.setEnd(words.currentNode, 13);
        getSelection().removeAllRanges();
        getSelection().addRange(range);
      });
      const sheet = page.locator(".ah-sheet");
      await sheet.waitFor();
      await shot("colours");
      assert.deepEqual((await scrollers(page)).filter((s) => s.endsWith("sideways")), [], `${where}, colours open`);
      const over = await sheet.boundingBox();
      assert.ok(over.x >= 0 && over.x + over.width <= viewport.width, `${where}: the colours fit the screen`);
      if (viewport.width < 700) {
        const from = Math.max(at.y + at.height, over.y < 10 ? over.y + over.height : 0);
        const to = Math.min(pane.y + pane.height, over.y < 10 ? Infinity : over.y);
        assert.ok(to - from > viewport.height * 0.4, `${where}: ${Math.round(to - from)}px of ${viewport.height} left to read in`);
      }
      await page.evaluate(() => getSelection().removeAllRanges());
      await sheet.waitFor({ state: "detached" });
    };
    await check("read");
    await openFocus(page);
    await check("focus");
    // At the top, the heading and the switches leave most of a phone's screen to the paper.
    if (viewport.width < 700) {
      const top = await page.evaluate(() => {
        document.querySelector(".proj-focus-paper").scrollTop = 0;
        return document.querySelector(".fpr-toolbar").getBoundingClientRect().bottom;
      });
      assert.ok(top < viewport.height * 0.3, `the text starts below ${Math.round(top)}px`);
    }
    assert.deepEqual(errors, []);
    await page.close();
  });

for (const [device, upright] of [["phone", { width: 393, height: 852 }], ["tablet", { width: 820, height: 1180 }]])
  test(`turning a ${device} keeps the place in the full text`, async () => {
    const { page, errors } = await openFullText(upright);
    // Safari does not hold the place by itself when the text is set again.
    await page.addStyleTag({ content: "* { overflow-anchor: none !important; }" });
    const turned = { width: upright.height, height: upright.width };
    for (const where of ["read", "focus"]) {
      if (where === "focus") await openFocus(page);
      await scrollToText(page, /^p\. 3/);
      const number = page.locator(".learn-pdf-page", { hasText: "3 / 4" });
      await number.waitFor();
      /** How far the top of page 3 is from the top of the box that scrolls it. */
      const off = () =>
        page.locator('.learn-text [data-page="3"]').first().evaluate((el) => {
          let box = el;
          while (!/auto|scroll/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
          return Math.abs(el.getBoundingClientRect().top - box.getBoundingClientRect().top);
        });
      for (const size of [turned, upright]) {
        await page.setViewportSize(size);
        await page.waitForTimeout(300);
        assert.equal(await number.count(), 1, `${where}, turned to ${size.width}px: ${await page.locator(".learn-pdf-page").innerText()}`);
        assert.ok((await off()) < 30, `${where}, turned to ${size.width}px: ${await off()}px from the place`);
        const found = await scrollers(page);
        assert.deepEqual(found.filter((s) => s.endsWith("sideways")), [], `${where}, turned to ${size.width}px`);
        if (where === "focus") assert.equal(found.length, 1, `focus, turned to ${size.width}px: ${found.join(", ")}`);
      }
    }
    assert.deepEqual(errors, []);
    await page.close();
  });

test("the first scroll after opening the sidebar on a tablet is not undone", async () => {
  const { page, errors } = await openFullText({ width: 1000, height: 800 });
  await scrollToText(page, /^p\. 3/);
  await page.locator(".learn-pdf-page", { hasText: "3 / 4" }).waitFor();
  const pane = page.locator(".proj-paper");
  const wide = await pane.evaluate((el) => el.clientWidth);
  await page.getByRole("button", { name: "Open the sidebar" }).click();
  await page.waitForTimeout(300);
  assert.ok((await pane.evaluate((el) => el.clientWidth)) < wide, "the sidebar takes room from the paper");
  const from = await pane.evaluate((el) => el.scrollTop);
  await pane.evaluate((el) => (el.scrollTop += 300));
  await page.waitForTimeout(300);
  const moved = (await pane.evaluate((el) => el.scrollTop)) - from;
  assert.ok(Math.abs(moved - 300) < 5, `moved ${moved}px of 300`);
  assert.deepEqual(errors, []);
  await page.close();
});

test("the Evidence Table shows configured facets, filters by value and exports", async () => {
  const { page, errors } = await openPage();
  await page.goto(`${BASE}/?tab=evidence`);
  const table = page.getByTestId("evidence-table");
  await table.getByRole("columnheader", { name: "Study design" }).waitFor();
  await table.getByText("Smoke Test Paper One").waitFor();
  await table.getByText("Smoke Test Paper Two").waitFor();
  assert.equal(await table.locator("tbody tr").count(), 2);
  assert.match(await table.locator("tbody tr").first().innerText(), /agent draft/);

  await table.locator("fieldset", { hasText: "Study design" }).getByRole("button", { name: /^survey/ }).click();
  await page.waitForFunction(() => document.querySelectorAll("[data-testid=evidence-table] tbody tr").length === 1);
  assert.match(await table.locator("tbody tr").first().innerText(), /Smoke Test Paper Two/);

  const download = page.waitForEvent("download");
  await table.getByRole("button", { name: "Export CSV" }).click();
  const file = await download;
  assert.match(file.suggestedFilename(), /^evidence-table-\d{4}-\d{2}-\d{2}\.csv$/);

  await table.getByLabel(/Include sealed extractions \(1\)/).check();
  await table.getByText(/1 extraction outside the library/).waitFor();

  assert.deepEqual(errors, []);
  await page.close();
});

test("the Learn tab lists three lessons, and a lesson takes notes that survive a reload without a database or Zotero", async () => {
  const { page, errors } = await openPage();
  await page.goto(`${BASE}/?tab=learn`);
  await page.locator(".learn-home").waitFor();
  assert.equal(await page.locator(".learn-card").count(), 3);

  await page.locator(".learn-card").first().locator(".learn-primary").click();
  await page.locator(".learn-step").waitFor();
  assert.match(page.url(), /tab=learn&lesson=dangol-2026/);
  // No Zotero in the smoke test: the lesson says so and links to the paper instead of failing.
  await page.locator(".learn-pdf-missing a[href^='https://doi.org/']").waitFor();

  const note = page.locator(".learn-write .ProseMirror, .learn-write textarea").first();
  await note.click();
  await page.keyboard.type("An interview study of 22 teachers.");
  await page.waitForTimeout(1500);
  await page.reload();
  await page.locator(".learn-step").waitFor();
  await page.getByText("An interview study of 22 teachers.").first().waitFor();

  assert.deepEqual(errors, []);
  await page.close();
});

test("focus mode speed reads an abstract one word at a time, then shows it whole again", async () => {
  const { page, errors } = await openPage();
  const abstract = "Readers offload memory to tools. This changes what they monitor while reading.";
  const payload = { ...CORE_PAYLOAD, nodes: CORE_PAYLOAD.nodes.map((n) => (n.id === "smoke-paper-one" ? { ...n, abstract } : n)) };
  await page.route("**/api/graph**", (route) => {
    const tier = new URL(route.request().url()).searchParams.get("tier");
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(tier === "candidates" ? CANDIDATE_PAYLOAD : payload) });
  });
  await page.addInitScript(() => localStorage.setItem("lw.speedRead", JSON.stringify({ wpm: 1200, periphery: "line" })));
  const items = [{ item_id: "smoke-paper-one", added_at: "2026-01-01", position: 1, status: "to_read", projects: [] }];
  await page.route("**/api/reading-list", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, items }) })
  );
  await page.goto(`${BASE}/?tab=reading`);
  await page.locator('[data-reading-row="smoke-paper-one"] [data-reading-title]').click();
  await page.getByRole("dialog", { name: "Focus mode: Smoke Test Paper One" }).waitFor();

  await page.getByRole("button", { name: "Speed read" }).click();
  const reader = page.getByRole("region", { name: "Speed reading" });
  await reader.waitFor();
  // Paused, the arrow keys step a word and the focus letter is split out of it.
  await page.keyboard.press("Space");
  const word = () => reader.locator(".sr-word").innerText();
  const first = await word();
  await page.keyboard.press("ArrowRight");
  assert.notEqual(await word(), first);
  assert.equal(await reader.locator(".sr-focus").count(), 1);
  // The current line shows faintly; Word only hides it.
  assert.equal(await reader.locator(".sr-periph").isVisible(), true);
  await reader.getByRole("button", { name: "Word only" }).click();
  assert.equal(await reader.locator(".sr-periph").isVisible(), false);
  // Playing to the end brings the whole abstract back.
  await reader.getByRole("button", { name: "Play" }).click();
  await reader.waitFor({ state: "hidden", timeout: 10000 });
  await page.getByText(abstract).waitFor();
  assert.deepEqual(errors, []);
  await page.close();
});

test("a number key highlights text selected with the mouse inside a focusable pane", async () => {
  // Chrome moves focus to the nearest focusable ancestor of a drag (the project Read view's pane has
  // tabindex -1), so the key lands there rather than on the body; it must still pick the colour.
  // Focus mode's abstract stands in for that pane here, given the same tabindex.
  const { page, errors } = await openPage();
  const abstract = "Readers offload memory to tools. This changes what they monitor while reading.";
  const payload = { ...CORE_PAYLOAD, nodes: CORE_PAYLOAD.nodes.map((n) => (n.id === "smoke-paper-one" ? { ...n, abstract } : n)) };
  await page.route("**/api/graph**", (route) => {
    const tier = new URL(route.request().url()).searchParams.get("tier");
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(tier === "candidates" ? CANDIDATE_PAYLOAD : payload) });
  });
  const items = [{ item_id: "smoke-paper-one", added_at: "2026-01-01", position: 1, status: "to_read", projects: [] }];
  await page.route("**/api/reading-list", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, items }) })
  );
  // No highlights database: they are kept in the browser.
  await page.route("**/api/abstract-highlights**", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, configured: false }) })
  );
  await page.goto(`${BASE}/?tab=reading`);
  await page.locator('[data-reading-row="smoke-paper-one"] [data-reading-title]').click();
  const dialog = page.getByRole("dialog", { name: "Focus mode: Smoke Test Paper One" });
  await dialog.waitFor();
  const text = dialog.locator(".ah-text").filter({ hasText: "Readers offload" }).first();
  await text.evaluate((el) => el.parentElement.setAttribute("tabindex", "-1"));
  const box = await text.boundingBox();
  await page.mouse.move(box.x + 2, box.y + 8);
  await page.mouse.down();
  await page.mouse.move(box.x + 120, box.y + 8, { steps: 5 });
  await page.mouse.up();
  await page.locator(".ah-toolbar").first().waitFor();
  assert.equal(await text.evaluate((el) => document.activeElement === el.parentElement), true);
  await page.keyboard.press("1");
  await dialog.locator(".ah-mark.ah-yellow").first().waitFor({ timeout: 3000 });
  assert.deepEqual(errors, []);
  await page.close();
});

test("on an iPad, focus mode stays open when Safari's full screen ends, and can go full screen again", async () => {
  const items = [{ item_id: "smoke-paper-one", added_at: "2026-01-01", position: 1, status: "to_read", projects: [] }];
  // An iPad in Safari's desktop mode: a Mac user agent with touch points.
  const { page, errors } = await openPage({
    viewport: { width: 1180, height: 820 },
    hasTouch: true,
    isMobile: true,
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
  });
  // Full screen as Safari does it, driven by the test: a swipe ends it without the page asking.
  await page.addInitScript(() => {
    let el = null;
    window.__fsAsks = 0;
    Object.defineProperty(Document.prototype, "fullscreenEnabled", { get: () => true, configurable: true });
    Object.defineProperty(Document.prototype, "fullscreenElement", { get: () => el, configurable: true });
    const set = (v) => {
      el = v;
      document.dispatchEvent(new Event("fullscreenchange"));
    };
    Element.prototype.requestFullscreen = function () {
      window.__fsAsks++;
      set(this);
      return Promise.resolve();
    };
    Document.prototype.exitFullscreen = function () {
      set(null);
      return Promise.resolve();
    };
    window.__swipeOutOfFullScreen = () => set(null);
  });
  await page.route("**/api/reading-list", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, items }) })
  );
  await page.goto(`${BASE}/?tab=reading`);
  const row = page.locator('[data-reading-row="smoke-paper-one"]');
  await row.waitFor();
  await row.locator("[data-reading-title]").click();
  const focus = page.getByRole("dialog", { name: /^Focus mode/ });
  await focus.waitFor();
  assert.equal(await page.evaluate(() => window.__fsAsks), 1, "full screen asked for on opening");
  const again = page.getByRole("button", { name: /Full screen/ });
  assert.equal(await again.count(), 0, "no Full screen button while in full screen");
  // Safari leaving full screen (a swipe, or the keyboard coming up for the notes) keeps focus mode open.
  await page.evaluate(() => window.__swipeOutOfFullScreen());
  await page.waitForTimeout(100);
  assert.equal(await focus.count(), 1, "focus mode still open");
  await again.tap();
  assert.equal(await page.evaluate(() => window.__fsAsks), 2, "Full screen asks again");
  await again.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Leave focus mode" }).tap();
  await focus.waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => document.fullscreenElement), null, "full screen left with focus mode");
  assert.deepEqual(errors, []);
  await page.close();
});

test("on an iPad, focus mode keeps the notes beside or under the paper, with finger-sized buttons", async () => {
  const items = [{ item_id: "smoke-paper-one", added_at: "2026-01-01", position: 1, status: "to_read", projects: [] }];
  // Portrait, landscape, and a Split View half (which keeps the phone's one column).
  const sizes = [
    { name: "portrait", width: 820, height: 1180, layout: "stacked" },
    { name: "landscape", width: 1180, height: 820, layout: "side by side" },
    { name: "split view", width: 507, height: 820, layout: "phone" },
  ];
  for (const size of sizes) {
    const { page, errors } = await openPage({ viewport: { width: size.width, height: size.height }, hasTouch: true, isMobile: true });
    await page.route("**/api/reading-list", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, items }) })
    );
    await page.goto(`${BASE}/?tab=reading`);
    const row = page.locator('[data-reading-row="smoke-paper-one"]');
    await row.waitFor();
    await row.locator("[data-reading-title]").click();
    await page.getByRole("dialog", { name: /^Focus mode/ }).waitFor();
    assert.equal(await page.evaluate(() => matchMedia("(pointer: coarse)").matches), true, "touch emulated");
    // Let the layout settle (the touch media queries and the fonts) before measuring.
    await page
      .waitForFunction(
        (layout) => {
          const p = document.querySelector(".proj-focus-paper")?.getBoundingClientRect();
          const n = document.querySelector(".proj-focus-notes")?.getBoundingClientRect();
          if (!p || !n) return false;
          return layout === "side by side" ? n.left >= p.right : n.top >= p.bottom - 1;
        },
        size.layout,
        { timeout: 5000 }
      )
      .catch(() => {});
    // Both at once: measured one after the other, the layout could change in between.
    const [paper, notes] = await page.evaluate(() =>
      [".proj-focus-paper", ".proj-focus-notes"].map((s) => {
        const { x, y, width, height } = document.querySelector(s).getBoundingClientRect();
        return { x, y, width, height };
      })
    );
    if (size.layout === "side by side") {
      assert.ok(notes.x >= paper.x + paper.width, `${size.name}: notes beside the paper`);
    } else {
      assert.ok(notes.y >= paper.y + paper.height - 1, `${size.name}: notes under the paper`);
    }
    if (size.layout === "stacked") {
      // A writing pane, not the phone's four lines: about two fifths of the body.
      assert.ok(notes.height > 250, `${size.name}: notes pane is ${notes.height}px tall`);
    }
    const exit = await page.getByRole("button", { name: "Leave focus mode" }).boundingBox();
    assert.ok(exit.height >= 40 && exit.width >= 40, `${size.name}: exit button ${exit.width}x${exit.height}`);
    if (process.env.SMOKE_SHOTS) await page.screenshot({ path: `${process.env.SMOKE_SHOTS}/focus-${size.name.replace(" ", "-")}.png` });
    assert.deepEqual(errors, []);
    await page.close();
  }
});

test("on an iPad held upright no page is wider than the screen", async () => {
  const items = [{ item_id: "smoke-paper-one", added_at: "2026-01-01", position: 1, status: "to_read", projects: [] }];
  const width = 820;
  for (const [tab, ready] of [
    ["reading", '[data-reading-row="smoke-paper-one"]'],
    ["library", "text=Smoke Test Paper One"],
    ["screen", "text=Smoke Candidate One"],
    ["prisma", ".discover-table-wrap tbody tr"],
    ["evidence", "text=Smoke Test Paper One"],
    ["paper&paper=smoke-paper-one", "text=Smoke Test Paper One"],
  ]) {
    const { page } = await openPage({ viewport: { width, height: 1180 }, hasTouch: true, isMobile: true });
    page.setDefaultTimeout(8000);
    await page.route("**/api/reading-list", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, items }) })
    );
    await page.goto(`${BASE}/?tab=${tab}`);
    await page.locator(ready).first().waitFor();
    // Safari makes the page as wide as what sticks out of it, and shrinks or shifts everything to fit.
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, tab);
    await page.close();
  }
});

// Memory (docs/specs/memory.md). /api/memory has no database here, so the prompts live in the browser alone.

/** Two due prompts, the first the more overdue. */
const TWO_DUE = [memoryPrompt("smoke-prompt-a", "What does it claim about notes?"), memoryPrompt("smoke-prompt-b", "Why do readers monitor less?", { due_on: "2026-01-03" })];
const seedMemory = (page, prompts) => page.addInitScript((v) => localStorage.setItem("lit_memory_v1", v), JSON.stringify({ prompts, ops: [] }));

test("Memory: a first prompt is written from a highlight, tried at once and kept", async () => {
  const { page, errors } = await openPage();
  await page.route(/\/api\/memory\?highlights=1/, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, configured: true, highlights: MEMORY_HIGHLIGHTS }) })
  );
  await page.goto(`${BASE}/`);
  await page.locator(".read-switch-pills button", { hasText: "Memory" }).first().click();
  await page.getByRole("heading", { name: "Remember what you read" }).waitFor();

  const paper = page.locator(".mm-paper-card", { hasText: "Smoke Test Paper One" });
  await paper.getByRole("button", { name: "Write a prompt" }).click();
  const composer = page.getByRole("dialog", { name: "New prompt" });
  await composer.getByText(MEMORY_HIGHLIGHTS[0].quote).waitFor();
  await composer.getByText("Your comment: The main claim").waitFor();
  const [question, answer] = [composer.getByLabel("Question", { exact: true }), composer.getByLabel("Answer", { exact: true })];
  assert.deepEqual([await question.inputValue(), await answer.inputValue()], ["", ""], "the viewer fills in nothing");
  assert.equal(await question.evaluate((el) => el === document.activeElement), true);

  // The hint for a yes or no question; a starter puts its words where the cursor is.
  await question.fill("Does a tool help?");
  await composer.getByText("A yes or no question can be answered without remembering.").waitFor();
  await question.fill("");
  await composer.getByRole("button", { name: "What does ... claim" }).click();
  await page.keyboard.type("tools?");
  assert.equal(await question.inputValue(), "What does Example and Sample 2021 claim about tools?");

  // Escape with words typed asks first, and a second Escape goes back to writing.
  await page.keyboard.press("Escape");
  await composer.getByText("Discard this prompt?").waitFor();
  await page.keyboard.press("Escape");
  await answer.fill("People watch their own work less");
  await composer.getByRole("button", { name: "Save", exact: true }).click();
  await composer.waitFor({ state: "hidden" });

  await page.getByText("1 prompt written today.").waitFor();
  await page.getByRole("button", { name: "Try it now" }).click();
  assert.match(page.url(), /tab=memory.*review=1/);
  await page.getByRole("button", { name: "Show answer" }).click();
  await page.getByText("People watch their own work less").waitFor();
  await page.getByRole("button", { name: "Remembered" }).click();
  await page.getByText("Too soon to count. Still due tomorrow.").waitFor();
  await page.getByRole("heading", { name: "Done." }).waitFor();
  await page.getByText("1 reviewed: 1 remembered, 0 forgotten.").waitFor();
  await page.getByRole("button", { name: "Back to Memory" }).click();

  await page.reload();
  await page.getByText("1 prompt written today.").waitFor();
  assert.deepEqual(errors, []);
  await page.close();
});

test("Memory: due prompts call from the Read page and are reviewed by keyboard", async () => {
  const { page, errors } = await openPage();
  await seedMemory(page, TWO_DUE);
  await page.goto(`${BASE}/`);
  const bar = page.locator(".mm-due");
  await bar.getByText("2 prompts to review").waitFor();
  await bar.getByRole("button", { name: "Review" }).click();
  const card = page.locator(".mm-card");
  const asks = (n) => card.locator(".mm-question", { hasText: TWO_DUE[n].question }).waitFor();
  const status = (text) => page.locator(".mm-last", { hasText: text }).waitFor();
  await asks(0);

  // A grade key does nothing before the answer is shown, and a second Space does not grade.
  await page.keyboard.press("1");
  await page.keyboard.press("Space");
  await card.getByText("The answer to smoke-prompt-a.").waitFor();
  await page.keyboard.press("Space");
  await asks(0);
  await page.keyboard.press("1");
  await status("Forgotten. It comes round again in a moment, then tomorrow.");
  await asks(1);

  // Undo goes back to the card with its answer shown, and takes the repeat away with the grade.
  await page.keyboard.press("z");
  await asks(0);
  await card.getByText("The answer to smoke-prompt-a.").waitFor();
  await page.getByText("1 of 2").waitFor();
  await page.keyboard.press("1");
  await asks(1);
  await page.keyboard.press("Enter");
  await page.keyboard.press("2");
  await status("Remembered. Next in 5 days.");
  // The forgotten one comes round again.
  await asks(0);
  await page.keyboard.press("Space");
  await page.keyboard.press("2");
  await page.getByText("2 reviewed: 1 remembered, 1 forgotten.").waitFor();
  const end = page.locator(".mm-end");
  await end.getByText(TWO_DUE[0].question).waitFor();
  assert.equal(await end.getByText(TWO_DUE[1].question).count(), 0);

  // Reading the passage again and coming back finds the session where it was left.
  await end.getByRole("button", { name: "Read the passage again" }).click();
  await page.getByText("An abstract for Smoke Test Paper One.").first().waitFor();
  await page.goBack();
  await page.getByText("2 reviewed: 1 remembered, 1 forgotten.").waitFor();
  await page.keyboard.press("Escape");
  await page.getByText("Nothing to review today.").waitFor();
  assert.deepEqual(errors, []);
  await page.close();
});

test("Memory: a card can be edited, paused and deleted in the session", async () => {
  const { page, errors } = await openPage();
  await seedMemory(page, [...TWO_DUE, memoryPrompt("smoke-prompt-c", "What follows from it?", { due_on: "2026-01-04" })]);
  await page.goto(`${BASE}/?tab=memory&review=1`);
  const asks = (text) => page.locator(".mm-question", { hasText: text }).waitFor();
  await asks(TWO_DUE[0].question);

  // The session's keys are off while the composer is open: Escape closes only the composer.
  await page.keyboard.press("e");
  const composer = page.getByRole("dialog", { name: "Edit prompt" });
  await composer.waitFor();
  await page.keyboard.press("Escape");
  await composer.waitFor({ state: "hidden" });
  await page.keyboard.press("e");
  await composer.getByLabel("Question", { exact: true }).fill("What does it say about notes?");
  await page.keyboard.press("Control+Enter");
  await composer.waitFor({ state: "hidden" });
  await asks("What does it say about notes?");

  const menu = async (name) => {
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.locator(".mm-menu").getByRole("button", { name }).click();
  };
  await menu("Pause");
  await asks(TWO_DUE[1].question);
  await page.getByText("1 of 2").waitFor();
  await page.getByRole("button", { name: "Undo" }).click();
  await asks("What does it say about notes?");
  await page.getByText("1 of 3").waitFor();

  await menu("Delete");
  await page.getByText("Delete this prompt for good?").waitFor();
  await page.keyboard.press("Escape");
  await asks("What does it say about notes?");
  await menu("Delete");
  await page.locator(".mm-ask").getByRole("button", { name: "Delete" }).click();
  await asks(TWO_DUE[1].question);

  // Another tab deletes the current card: the session goes on with the next.
  await page.evaluate(() => {
    const v = JSON.parse(localStorage.getItem("lit_memory_v1"));
    v.ops.push({ op: "remove", id: "smoke-prompt-b" });
    localStorage.setItem("lit_memory_v1", JSON.stringify(v));
    window.dispatchEvent(new StorageEvent("storage", { key: "lit_memory_v1" }));
  });
  await asks("What follows from it?");
  await page.getByText("1 of 1").waitFor();
  assert.deepEqual(errors, []);
  await page.close();
});

test("Memory: on a phone the grades are under the thumb and nothing scrolls sideways", async () => {
  const { page, errors } = await openPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const long = "A long passage about readers, tools and what they monitor while they work. ".repeat(12);
  await seedMemory(page, [memoryPrompt("smoke-prompt-a", TWO_DUE[0].question, { quote: long }), TWO_DUE[1]]);
  const fits = async (where) => assert.equal(await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.querySelector(".mm-page").scrollWidth)) <= 390, true, `${where} has no sideways scroll`);
  await page.goto(`${BASE}/?tab=memory`);
  await page.getByText("2 to review").waitFor();
  await fits("the page");
  await page.getByRole("button", { name: "Review", exact: true }).tap();
  await page.getByRole("button", { name: "Show answer" }).tap();
  for (const name of ["Forgotten", "Remembered"]) {
    const box = await page.getByRole("button", { name, exact: true }).boundingBox();
    assert.ok(box.height >= 44, `${name} is ${box.height}px high`);
    assert.ok(box.x >= 0 && box.x + box.width <= 390 && box.y >= 0 && box.y + box.height <= 844, `${name} is on the screen`);
  }
  await fits("the session");

  // The composer is a sheet at the bottom edge, with finger-sized buttons and no zoom on focus.
  await page.getByRole("button", { name: "More", exact: true }).tap();
  await page.locator(".mm-menu").getByRole("button", { name: "Edit" }).tap();
  const sheet = page.getByRole("dialog", { name: "Edit prompt" });
  const box = await sheet.boundingBox();
  assert.ok(box.x === 0 && Math.round(box.width) === 390 && Math.round(box.y + box.height) === 844, "a full width sheet at the bottom");
  assert.equal(await sheet.locator("textarea").first().evaluate((el) => getComputedStyle(el).fontSize), "16px");
  assert.ok((await sheet.getByRole("button", { name: "Save", exact: true }).boundingBox()).height >= 44);
  await sheet.getByRole("button", { name: "Cancel" }).tap();
  await page.getByRole("button", { name: "Remembered", exact: true }).tap();
  await page.locator(".mm-question", { hasText: TWO_DUE[1].question }).waitFor();
  assert.deepEqual(errors, []);
  await page.close();
});

test("Memory: words selected in an abstract become a prompt with P", async () => {
  const { page, errors } = await openPage();
  await page.route("**/api/abstract-highlights**", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, configured: false }) })
  );
  await page.goto(`${BASE}/?tab=paper&paper=smoke-paper-one`);
  const text = page.locator(".ah-text", { hasText: "An abstract for Smoke Test Paper One." }).first();
  await text.waitFor();
  await page.getByRole("button", { name: "Write a prompt about this paper" }).waitFor();
  const box = await text.boundingBox();
  await page.mouse.move(box.x + 1, box.y + 8);
  await page.mouse.down();
  await page.mouse.move(box.x + 120, box.y + 8, { steps: 5 });
  await page.mouse.up();
  await page.locator(".ah-toolbar").waitFor();
  const words = (await page.evaluate(() => window.getSelection().toString())).trim();
  assert.ok(words.length > 3);
  await page.keyboard.press("p");
  const composer = page.getByRole("dialog", { name: "New prompt" });
  await composer.waitFor();
  assert.equal((await composer.locator(".mm-quote").innerText()).trim(), words);
  assert.equal(await composer.getByLabel("Question", { exact: true }).inputValue(), "", "the key is not typed into the question");
  await composer.getByLabel("Question", { exact: true }).fill("What is this paper about?");
  await composer.getByLabel("Answer", { exact: true }).fill("Nothing at all, it is invented");
  await page.keyboard.press("Control+Enter");
  await composer.waitFor({ state: "hidden" });
  const list = page.locator("details.mm-paper");
  assert.match(await list.locator("summary").innerText(), /Prompts from this paper\s*1/);
  assert.equal(await list.evaluate((el) => el.open), false, "closed until asked for");
  assert.deepEqual(errors, []);
  await page.close();
});
