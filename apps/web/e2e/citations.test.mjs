// Tapping a citation in the full text, in the built app with every /api route answered from made-up data:
// the overlay with the cited paper opens, is easy to close, and leaves the passage pop-ups working.
//
//   npm run build && npm -w apps/web run test:e2e
//
// Its own file and port, so that it can run beside smoke.test.mjs.
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test, before, after } from "node:test";
import { chromium } from "playwright";
import { CANDIDATE_PAYLOAD, CORE_PAYLOAD } from "./fixtures.mjs";

const PORT = Number(process.env.CITATIONS_PORT || 4327);
const BASE = `http://localhost:${PORT}`;
const webDir = fileURLToPath(new URL("..", import.meta.url));
const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
const DESK = { viewport: { width: 1280, height: 900 } };

let server;
let browser;

before(async () => {
  const up = () => fetch(BASE).then((r) => r.ok, () => false);
  if (await up()) throw new Error(`Port ${PORT} is already in use; stop that server or set CITATIONS_PORT.`);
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

const BEFORE = "Some of them copy whole sentences and others write a few words in the margin instead.";
const QUOTE = "Offloading memory to a tool [1] changes what a reader monitors [2, 3] during the task itself";
const PARAGRAPH = [BEFORE, "Offloading memory to a tool [1] changes what a reader monitors [2, 3] during the", "task itself, and that change can be measured in the days after the reading was done."];
const ENTRIES = [
  "[1] Ada Example. 2019. Readers and their notes. Journal of Synthetic Studies 1, 2.",
  "[2] Ben Sample. 2020. Gadgets in the library. Journal of Synthetic Studies 2, 3.",
  "[3] Cy Placeholder. 2021. A paper nobody indexed. Journal of Synthetic Studies 3, 4.",
];
const DETAILS = {
  title: "Readers and their notes",
  authors: ["Ada Example", "Dee Mock"],
  year: 2019,
  date: "2019-05-11",
  venue: "Journal of Synthetic Studies",
  doi: "10.1234/notes.1",
  url: "https://doi.org/10.1234/notes.1",
  abstract: "Readers who keep notes remember where things are. ".repeat(40).trim(),
  source: "crossref",
  library_id: null,
  zotero_item_key: null,
  highlight_id: "scr-doi:10.1234:notes.1",
};

const CITED_TEXT = [
  ...["Introduction", "", ""],
  "The cited paper has words of its own, and it builds on gadgets [1] in the same way.",
  ...["", "", "References", "", "", "[1] Ben Sample. 2020. Gadgets in the library. Journal of Synthetic Studies 2, 3.", "", "", ENTRIES[1], "", "", ENTRIES[2]],
];

/** A one page PDF of Helvetica lines; an empty string leaves a gap, which ends a paragraph. */
function textPdf(lines) {
  const esc = (s) => s.replace(/[\\()]/g, "\\$&");
  const content = `BT /F1 11 Tf 60 720 Td 14 TL\n${lines.map((l) => `(${esc(l)}) Tj T*`).join("\n")}\nET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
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

/** The reader open on the made-up paper: from its PDF in focus mode, or its stored Markdown on its own page. */
async function openReader(options, kind, marks = [], details = {}) {
  /** What the made-up database holds: highlights on abstracts, and the requests to add a paper. */
  const db = { highlights: [], adds: [], started: true, movedTo: null, pdfs: {}, lookups: [], notes: {}, noteFails: false, listed: [] };
  const page = await browser.newPage(options);
  const errors = [];
  const asked = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.addInitScript(() => {
    Element.prototype.requestFullscreen = () => Promise.reject(new Error("No full screen in this test"));
  });
  const markdown = `# A Made-up Paper\n\n${PARAGRAPH.join(" ")}\n\n## References\n\n${ENTRIES.map((e) => `- ${e}`).join("\n\n")}\n`;
  const start = markdown.indexOf(QUOTE);
  const pdf = kind === "pdf";
  const payload = { ...CORE_PAYLOAD, nodes: CORE_PAYLOAD.nodes.map((n) => (n.id === "smoke-paper-one" && pdf ? { ...n, zotero_pdf_key: "SMOKEPDF" } : n)) };
  const highlights = { model: "a test model", coverage: 0.2, stale: false, items: [{ seq: 0, start, end: start + QUOTE.length, colour: "blue", quote: QUOTE, why: "Cites earlier work.", page: 1 }] };
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const q = url.searchParams;
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    switch (url.pathname) {
      case "/api/graph":
        return json(q.get("tier") === "candidates" ? CANDIDATE_PAYLOAD : payload);
      case "/api/reading-list":
        return json({ ok: true, items: [{ item_id: "smoke-paper-one", added_at: "2026-01-01", position: 1, status: "to_read", projects: [] }, ...db.listed] });
      case "/api/focus-reading":
        return q.get("paper_id")
          ? json({ ok: true, text: { format_version: 1, sha256: `cite-${kind}`, chars: markdown.length, pages: 1, body: markdown }, highlights })
          : json({ ok: true, papers: [{ paper_id: "smoke-paper-one", chars: markdown.length, pages: 1, kept: 1, coverage: 0.2 }] });
      case "/api/annotations":
        return json({ ok: true, configured: true, migrated: true, annotations: [], truncated: [] });
      case "/api/paper-marks":
        return json({ ok: true, configured: true, migrated: true, marks });
      case "/api/zotero-pdf":
        // Where a cited paper's PDF is, by its DOI, and that PDF: one that cites a paper itself.
        if (!q.get("key")) {
          db.lookups.push(Object.fromEntries(q));
          if (db.zoteroDown) return json({ ok: false, error: "Zotero could not be searched (HTTP 503); try again shortly." }, 502);
          const key = db.pdfs[q.get("doi")];
          return json({ ok: true, configured: true, found: !!key, hasPdf: !!key, pdfSyncedToCloud: !!key, zoteroItemKey: key ? "CITEITEM" : null, zoteroPdfKey: key ?? null });
        }
        if (q.get("key") === "CITEDPDF") return route.fulfill({ status: 200, contentType: "application/pdf", body: textPdf(CITED_TEXT) });
        return pdf ? route.fulfill({ status: 200, contentType: "application/pdf", body: textPdf([...PARAGRAPH, "", "", "References", "", "", ...ENTRIES.flatMap((e) => [e, "", ""])]) }) : json({ ok: true, configured: false });
      case "/api/config":
        return json({ ok: true, config: { libraryDiscoveryUrl: "https://discovery.example/search?q={query}" }, libraryDiscoveryUrl: "https://discovery.example/search?q={query}" });
      case "/api/abstract-highlights": {
        if (route.request().method() === "POST") {
          const change = route.request().postDataJSON();
          for (const h of change.upsert ?? []) db.highlights = [...db.highlights.filter((x) => x.id !== h.id), { ...h, zotero: { state: "pending" }, updated_at: h.created_at }];
          // The paper has come into the library: its highlights are given back under its own id.
          if (db.movedTo) db.highlights = db.highlights.map((h) => ({ ...h, paper_id: db.movedTo }));
          for (const id of change.delete ?? []) db.highlights = db.highlights.filter((x) => x.id !== id);
        }
        return json({ ok: true, configured: true, passcodeRequired: false, rows: db.highlights });
      }
      case "/api/paper-notes": {
        const post = route.request().method() === "POST" ? route.request().postDataJSON() : null;
        if (post && db.holdNote) await db.holdNote;
        if (db.noteFails) return json({ ok: false, error: "The database is away" }, 500);
        if (q.get("all")) return json({ ok: true, configured: true, notes: Object.entries(db.notes).map(([id, note]) => ({ id, note, title: id === "smoke-paper-one" ? "Smoke" : "Readers and their notes", printed: id === "smoke-paper-one" ? null : ENTRIES[0].slice(4), doi: null })) });
        const id = post?.id ?? q.get("id");
        const ids = [id, ...(post?.was ?? (q.get("was") ?? "").split(","))];
        const had = ids.map((x) => db.notes[x]).find(Boolean) ?? "";
        if (!post) return json({ ok: true, configured: true, note: had });
        if (had !== post.base && had !== post.note) return json({ ok: false, conflict: true, note: had }, 409);
        for (const x of ids) delete db.notes[x];
        if (post.note) db.notes[id] = post.note;
        return json({ ok: true, note: post.note });
      }
      case "/api/cited-paper": {
        if (route.request().method() === "POST") {
          db.adds.push(route.request().postDataJSON());
          return json({ ok: true, adding: true, started: db.started, ...(db.started ? {} : { error: "GitHub is down" }) });
        }
        const ref = q.get("ref");
        asked.push(ref);
        if (ref.startsWith("Ada Example")) return json({ ok: true, found: true, paper: { ...DETAILS, ...details, ...(db.adds.length ? { adding: true } : {}), ...db.now } });
        if (ref.startsWith("Ben Sample")) return json({ ok: true, found: true, paper: { ...DETAILS, title: "Gadgets in the library", authors: ["Ben Sample"], abstract: null, ...db.second } });
        if (db.third && ref.startsWith("Cy Placeholder")) return json({ ok: true, found: true, paper: { ...DETAILS, ...db.third } });
        return json({ ok: true, found: false });
      }
    }
    return json({ ok: false, error: "Not configured in this test." }, 503);
  });
  if (pdf) {
    await page.goto(`${BASE}/?tab=reading`);
    await page.locator('[data-reading-row="smoke-paper-one"] [data-reading-title]').click();
    await page.getByRole("dialog", { name: /^Focus mode/ }).waitFor();
    await page.keyboard.press("f");
    const whole = page.getByRole("button", { name: "Whole text" });
    await page.locator(".learn-text .learn-key").first().waitFor();
    if ((await whole.getAttribute("aria-pressed")) !== "true") await whole.click();
  } else await page.goto(`${BASE}/?tab=paper&paper=smoke-paper-one&reader=1`);
  const cite = (words) => page.locator("[data-cite]", { hasText: words }).first();
  await cite("[1]").waitFor();
  const press = (at, opts) => (options.hasTouch ? at.tap(opts) : at.click(opts));
  return { page, db, errors, asked, cite, press, sheet: page.getByRole("dialog", { name: /Readers and their notes|Gadgets in the library|nobody indexed/ }) };
}

for (const [where, options] of [["a phone", PHONE], ["a desktop", DESK]])
  for (const kind of ["pdf", "markdown"]) {
    const passagePop = kind === "pdf" ? ".learn-passage-pop" : ".fr-pop";

    test(`on ${where}, a citation in the ${kind} text opens the cited paper, not the passage it is in`, async () => {
      const { page, errors, asked, cite, press, sheet } = await openReader(options, kind);
      await press(cite("[1]"));
      await sheet.getByRole("heading", { name: "Readers and their notes", exact: true }).waitFor();
      const words = await sheet.innerText();
      for (const part of ["Reference 1", "Ada Example, Dee Mock", "Journal of Synthetic Studies, 11 May 2019", "remember where things are", "As printed in this paper"]) assert.ok(words.includes(part), `shows "${part}"`);
      assert.equal(await sheet.getByRole("link", { name: "Open by DOI" }).getAttribute("href"), "https://doi.org/10.1234/notes.1");
      assert.equal(await page.locator(passagePop).count(), 0, "the passage's own pop-up stays shut");
      assert.match(asked[0], /^Ada Example\. 2019\. Readers and their notes/);

      // It fits the screen, its Close is big enough for a finger, and a long abstract scrolls inside it.
      const box = await sheet.boundingBox();
      const { width, height } = options.viewport;
      assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= width + 1 && box.y + box.height <= height + 1, `inside the screen: ${JSON.stringify(box)}`);
      const close = await sheet.getByRole("button", { name: "Close" }).boundingBox();
      assert.ok(close.height >= 44 && close.width >= 44 && close.y >= 0, "a finger-sized Close, in view");
      if (process.env.SMOKE_SHOTS) await page.screenshot({ path: `${process.env.SMOKE_SHOTS}/cited-${kind}-${width}.png` });

      await press(sheet.getByRole("button", { name: "Close" }));
      await sheet.waitFor({ state: "detached" });
      assert.equal(await page.locator(passagePop).count(), 0, "closing it opens nothing else");

      // The words around the citation still open the passage's pop-up.
      const at = await page.evaluate((scope) => {
        // Measured as text: the spans around it need not have boxes of their own.
        const walk = document.createTreeWalker(document.querySelector(scope), NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) {
          const from = n.data.indexOf("Offloading");
          if (from < 0) continue;
          const range = document.createRange();
          range.setStart(n, from);
          range.setEnd(n, from + "Offloading".length);
          const r = range.getClientRects()[0];
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }
      }, kind === "pdf" ? ".learn-text" : ".fr-text");
      if (options.hasTouch) await page.touchscreen.tap(at.x, at.y);
      else await page.mouse.click(at.x, at.y);
      await page.locator(passagePop).getByText("Cites earlier work.").waitFor();
      assert.deepEqual(errors, []);
      await page.close();
    });

    test(`on ${where}, the overlay over the ${kind} text closes by a tap beside it and by Escape, which goes no further`, async () => {
      const { page, errors, cite, press, sheet } = await openReader(options, kind);
      await press(cite("[1]"));
      await sheet.waitFor();
      if (options.hasTouch) await page.touchscreen.tap(40, 30);
      else await page.mouse.click(40, 30);
      await sheet.waitFor({ state: "detached" });
      await press(cite("[1]"));
      await sheet.waitFor();
      await page.keyboard.press("Escape");
      await sheet.waitFor({ state: "detached" });
      assert.ok(await cite("[1]").isVisible(), "the reader is still open behind it");
      // From the keyboard too, and back to where it was opened.
      await cite("[1]").focus();
      await page.keyboard.press("Enter");
      await sheet.waitFor();
      await page.keyboard.press("Escape");
      await sheet.waitFor({ state: "detached" });
      assert.equal(await page.evaluate(() => document.activeElement?.textContent), "[1]");
      assert.deepEqual(errors, []);
      await page.close();
    });
  }

test("a bracket with several references opens the one tapped, and the others are a tap away", async () => {
  const { page, errors, cite, press, sheet } = await openReader(PHONE, "pdf");
  await press(cite("3]"));
  // Nothing is known of this one: the entry as printed, and a way to look for it.
  await sheet.getByText("No matching record was found").waitFor();
  assert.ok((await sheet.innerText()).includes("Cy Placeholder. 2021. A paper nobody indexed."));
  assert.match(await sheet.getByRole("link", { name: "Search Google Scholar" }).getAttribute("href"), /^https:\/\/scholar\.google\.com\//);
  await press(sheet.getByRole("button", { name: "Reference 2" }));
  await sheet.getByRole("heading", { name: "Gadgets in the library", exact: true }).waitFor();
  await sheet.getByText("No abstract was found for this work.").waitFor();
  assert.deepEqual(errors, []);
  await page.close();
});

test("words selected across a citation stay selected: the click that ends it opens nothing", async () => {
  const { page, cite, sheet } = await openReader(DESK, "pdf");
  const box = await cite("[1]").boundingBox();
  await page.mouse.move(box.x - 60, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 6 });
  await page.mouse.up();
  assert.match(await page.evaluate(() => String(window.getSelection())), /\[1/);
  assert.equal(await sheet.count(), 0);
  await page.close();
});

for (const kind of ["pdf", "markdown"])
  test(`your own highlight on the ${kind} text: on a citation alone a tap opens the highlight, in a longer one the citation`, async () => {
    const mark = (id, quote) => ({ id, page: 1, quote, color: "#ffd400", comment: "" });
    const { page, errors, cite, press, sheet } = await openReader(PHONE, kind, [mark("m-only", "[1]"), mark("m-long", "monitors [2, 3] during")]);
    await page.locator('[data-mark="m-only"]').first().waitFor();
    await press(page.locator('[data-mark="m-only"]').first());
    await page.locator(".ah-pop").waitFor();
    assert.equal(await sheet.count(), 0);
    await page.keyboard.press("Escape");
    await page.locator(".ah-pop").waitFor({ state: "detached" });
    await press(cite("[2,"));
    await sheet.waitFor();
    assert.deepEqual(errors, []);
    await page.close();
  });

/** Selects words of the abstract in the overlay: by dragging with a mouse, or as a long press leaves them on a phone. */
async function selectInAbstract(page, options, words) {
  const box = await page.evaluate((words) => {
    const walk = document.createTreeWalker(document.querySelector(".cite-abstract"), NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const from = n.data.indexOf(words);
      if (from < 0) continue;
      const range = document.createRange();
      range.setStart(n, from);
      range.setEnd(n, from + words.length);
      const r = range.getBoundingClientRect();
      return { left: r.left, right: r.right, y: r.top + r.height / 2 };
    }
  }, words);
  if (!options.hasTouch) {
    await page.mouse.move(box.left + 1, box.y);
    await page.mouse.down();
    await page.mouse.move(box.right - 1, box.y, { steps: 5 });
    await page.mouse.up();
    return;
  }
  await page.evaluate((words) => {
    const walk = document.createTreeWalker(document.querySelector(".cite-abstract"), NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const from = n.data.indexOf(words);
      if (from >= 0) return getSelection().setBaseAndExtent(n, from, n, from + words.length);
    }
  }, words);
}

for (const [where, options] of [["a phone", PHONE], ["a desktop", DESK]]) {
  test(`on ${where}, the cited paper's abstract takes highlights as any other, over the overlay`, async () => {
    const { page, db, errors, cite, press, sheet } = await openReader(options, "pdf");
    await press(cite("[1]"));
    await sheet.getByRole("heading", { name: "Abstract" }).waitFor();
    await selectInAbstract(page, options, "keep notes");
    const colours = page.getByRole("dialog", { name: "Highlight the selection" });
    await colours.waitFor();
    if (process.env.SMOKE_SHOTS) await page.screenshot({ path: `${process.env.SMOKE_SHOTS}/cited-colours-${options.viewport.width}.png` });
    // A press Playwright makes only when nothing covers the button.
    await press(colours.locator("button.ah-colour").first());
    const mark = sheet.locator("mark.ah-mark");
    await mark.waitFor();
    assert.equal(await mark.innerText(), "keep notes");
    for (let i = 0; i < 50 && !db.highlights.length; i++) await page.waitForTimeout(50);
    const [saved] = db.highlights;
    assert.deepEqual([saved.paper_id, saved.quote, saved.paper_title], ["scr-doi:10.1234:notes.1", "keep notes", "Readers and their notes"]);

    // It opens to be changed; Escape puts that away first, and the overlay only after it.
    await press(mark);
    const editor = page.locator(".ah-pop");
    await editor.getByText("once the paper is in your library").waitFor();
    await editor.locator("textarea").fill("Worth citing");
    await page.keyboard.press("Escape");
    await editor.waitFor({ state: "detached" });
    assert.ok(await sheet.isVisible(), "the overlay stays");
    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "detached" });
    for (let i = 0; i < 50 && !db.highlights[0].comment; i++) await page.waitForTimeout(50);
    assert.equal(db.highlights[0].comment, "Worth citing");

    // And it is there the next time.
    await press(cite("[1]"));
    await mark.waitFor();
    assert.deepEqual(errors, []);
    await page.close();
  });

  test(`on ${where}, a cited paper can be added to the library, and the grey Zotero button leads to where to find it`, async () => {
    const { page, db, errors, cite, press, sheet } = await openReader(options, "pdf");
    await press(cite("[1]"));
    const zotero = sheet.getByRole("button", { name: "Not in Zotero" });
    await zotero.waitFor();
    const find = sheet.getByRole("group", { name: "Find this paper" });
    assert.equal(await find.isVisible(), false);
    await press(zotero);
    await find.waitFor();
    const to = (name) => find.getByRole("link", { name }).getAttribute("href");
    assert.match(await to(/discovery/i), /^https:\/\/discovery\.example\/search\?q=Readers/);
    assert.equal(await to(/DOI/), "https://doi.org/10.1234/notes.1");
    assert.match(await to(/Google/), /^https:\/\/(www|scholar)\.google\.com\//);
    if (process.env.SMOKE_SHOTS) await page.screenshot({ path: `${process.env.SMOKE_SHOTS}/cited-find-${options.viewport.width}.png` });

    await press(sheet.getByRole("button", { name: "Add to library" }));
    await sheet.getByText("Being added to your library").waitFor();
    assert.equal(db.adds.length, 1);
    assert.match(db.adds[0].ref, /^Ada Example\. 2019\./);
    assert.equal(db.adds[0].paper.doi, "10.1234/notes.1");
    // Said again when it is opened again, and not offered twice.
    await press(sheet.getByRole("button", { name: "Close" }));
    await press(cite("[1]"));
    await sheet.getByText("Being added to your library").waitFor();
    assert.equal(await sheet.getByRole("button", { name: "Add to library" }).count(), 0);
    assert.deepEqual(errors, []);
    await page.close();
  });
}

test("a cited paper that is in Zotero says so though no record of it has the link, and is never 'Not in Zotero' while Zotero cannot be asked", async () => {
  // The records know no Zotero item for it (zotero_item_key: null): the card asks Zotero itself.
  const { page, db, errors, cite, press, sheet } = await openReader(DESK, "markdown");
  db.zoteroDown = true;
  await press(cite("[1]"));
  const unchecked = sheet.getByRole("button", { name: "Zotero not checked" });
  await unchecked.waitFor();
  assert.equal(await sheet.getByRole("button", { name: "Not in Zotero" }).count(), 0, "a failed check is not an answer");
  assert.equal(await sheet.getByRole("link", { name: "Open in Zotero" }).count(), 0);
  // Where to find it is in reach meanwhile.
  assert.equal(await sheet.getByRole("group", { name: "Find this paper" }).getByRole("link", { name: /DOI/ }).getAttribute("href"), "https://doi.org/10.1234/notes.1");
  // Zotero answers again, and has it: pressing the button asks again.
  db.zoteroDown = false;
  db.pdfs[DETAILS.doi] = "CITEDPDF";
  await press(unchecked);
  const open = sheet.getByRole("link", { name: "Open in Zotero" });
  await open.waitFor();
  assert.equal(await open.getAttribute("href"), "zotero://select/library/items/CITEITEM");
  assert.equal(await sheet.getByRole("button", { name: /Not in Zotero|Zotero not checked/ }).count(), 0);
  assert.equal(await sheet.getByRole("group", { name: "Find this paper" }).count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "Open in Zotero", "the focus stays in the card, on what took the button's place");
  const asked = db.lookups.at(-1);
  assert.deepEqual({ doi: asked.doi, title: asked.title, author: asked.author, year: asked.year }, { doi: DETAILS.doi, title: DETAILS.title, author: "Ada Example", year: "2019" }, "asked by DOI, title, first author and year");
  // In the library or not is a separate matter: it is still offered for the library.
  assert.equal(await sheet.getByRole("button", { name: "Add to library" }).count(), 1);
  assert.deepEqual(errors, []);
  await page.close();
});

test("a cited paper in the library and in Zotero opens in both, and its highlights are the paper's own", async () => {
  const { page, db, cite, press, sheet } = await openReader(DESK, "markdown", [], { library_id: "smoke-paper-two", highlight_id: "smoke-paper-two", zotero_item_key: "SMOKEKEY" });
  await press(cite("[1]"));
  assert.match(await sheet.getByRole("link", { name: "Open in your library" }).getAttribute("href"), /paper=smoke-paper-two/);
  assert.equal(await sheet.getByRole("link", { name: "Open in Zotero" }).getAttribute("href"), "zotero://select/library/items/SMOKEKEY");
  assert.equal(await sheet.getByRole("button", { name: /Add to library|Not in Zotero/ }).count(), 0);
  await selectInAbstract(page, DESK, "keep notes");
  await page.getByRole("dialog", { name: "Highlight the selection" }).waitFor();
  await page.keyboard.press("1");
  await sheet.locator("mark.ah-mark").waitFor();
  for (let i = 0; i < 50 && !db.highlights.length; i++) await page.waitForTimeout(50);
  assert.equal(db.highlights[0].paper_id, "smoke-paper-two");
  await page.close();
});

test("a drag over the abstract that ends beside the overlay leaves it open, with the colours up", async () => {
  const { page, cite, press, sheet } = await openReader(DESK, "pdf");
  await press(cite("[1]"));
  const abstract = await sheet.locator(".cite-abstract").boundingBox();
  await page.mouse.move(abstract.x + 40, abstract.y + 12);
  await page.mouse.down();
  await page.mouse.move(20, abstract.y + 60, { steps: 6 });
  await page.mouse.up();
  await page.getByRole("dialog", { name: "Highlight the selection" }).waitFor();
  assert.ok(await sheet.isVisible());
  // The first press beside it puts the colours away; the next closes it.
  await page.mouse.click(20, 20);
  await page.locator(".ah-pop").waitFor({ state: "detached" });
  assert.ok(await sheet.isVisible());
  await page.mouse.click(20, 20);
  await sheet.waitFor({ state: "detached" });
  await page.close();
});

test("a highlight made just as the paper joins the library stays on the abstract", async () => {
  const { page, db, errors, cite, press, sheet } = await openReader(PHONE, "pdf");
  await press(cite("[1]"));
  await sheet.getByRole("heading", { name: "Abstract" }).waitFor();
  db.movedTo = "example2019readers";
  await selectInAbstract(page, PHONE, "keep notes");
  const saved = page.waitForResponse((r) => r.url().includes("/api/abstract-highlights") && r.request().method() === "POST");
  await page.locator(".ah-pop button.ah-colour").first().tap();
  await saved;
  await page.waitForTimeout(200);
  assert.equal(await sheet.locator("mark.ah-mark").innerText(), "keep notes");
  assert.equal(db.highlights[0].paper_id, "example2019readers");
  assert.deepEqual(errors, []);
  await page.close();
});

test("when the step that adds a paper does not start, it says so and can be tried again", async () => {
  const { page, db, cite, press, sheet } = await openReader(PHONE, "pdf");
  db.started = false;
  await press(cite("[1]"));
  await press(sheet.getByRole("button", { name: "Add to library" }));
  await sheet.getByText("Saved, but not in your library yet").waitFor();
  await sheet.getByText("GitHub is down").waitFor();
  db.started = true;
  await press(sheet.getByRole("button", { name: "Try again" }));
  await sheet.getByText("Being added to your library").waitFor();
  assert.equal(db.adds.length, 2);
  await page.close();
});

test("the Tab key goes round everything in the overlay, highlights included", async () => {
  const { page, cite, press, sheet } = await openReader(DESK, "pdf");
  await press(cite("[1]"));
  await sheet.getByRole("heading", { name: "Abstract" }).waitFor();
  await selectInAbstract(page, DESK, "keep notes");
  await page.locator(".ah-pop button.ah-colour").first().click();
  await sheet.locator("mark.ah-mark").waitFor();
  const reached = [];
  for (let i = 0; i < 9; i++) {
    await page.keyboard.press("Tab");
    reached.push(await page.evaluate(() => document.activeElement.getAttribute("aria-label")?.replace(/ on .*/, "") ?? document.activeElement.textContent.trim()));
  }
  assert.deepEqual([...new Set(reached)].sort(), ["Aa", "Add to library", "Close", "Not in Zotero", "Open by DOI", "Open paper", "Your note", "keep notes"].sort());
  await page.close();
});

for (const [where, options] of [["a phone", PHONE], ["a desktop", DESK]])
  for (const kind of ["pdf", "markdown"])
    test(`on ${where}, a cited paper that is not in the library opens in full over the ${kind} text, and Back returns to it`, async () => {
      const { page, db, errors, cite, press, sheet } = await openReader(options, kind, [], { zotero_item_key: "CITEITEM" });
      db.pdfs[DETAILS.doi] = "CITEDPDF";
      const url = page.url();
      const before = await cite("[1]").boundingBox();
      const open = async () => {
        await press(cite("[1]"));
        await press(sheet.getByRole("button", { name: "Open paper" }));
        await page.locator(".cite-read").waitFor();
      };
      await open();
      const paper = page.locator(".cite-read");
      await paper.getByText("The cited paper has words of its own").waitFor();
      // (Focus mode asks Zotero about the paper being read, which the records do not link: that is another lookup.)
      assert.deepEqual(db.lookups.filter((l) => l.doi === DETAILS.doi), [{ doi: DETAILS.doi, title: DETAILS.title, author: "Ada Example", year: "2019", item: "CITEITEM" }]);
      const words = await paper.innerText();
      for (const part of ["Readers and their notes", "Ada Example, Dee Mock", "Journal of Synthetic Studies, 11 May 2019", "remember where things are"]) assert.ok(words.includes(part), `shows "${part}"`);
      assert.equal(await page.locator(".cite-panel").count(), 0, "the card is put away");
      const box = await paper.boundingBox();
      assert.deepEqual([box.x, box.y, box.width, box.height], [0, 0, options.viewport.width, options.viewport.height]);
      assert.equal(await paper.locator(".pp-shell").evaluate((el) => el.scrollWidth > el.clientWidth), false, "nothing hangs over the side");
      if (process.env.SMOKE_SHOTS) await page.screenshot({ path: `${process.env.SMOKE_SHOTS}/cited-open-${kind}-${options.viewport.width}.png` });

      // A paper cited in it opens the same way, and each step back is one paper.
      await press(paper.locator("[data-cite]", { hasText: "[1]" }).first());
      await sheet.getByRole("heading", { name: "Gadgets in the library" }).waitFor();
      await press(sheet.getByRole("button", { name: "Open paper" }));
      await page.waitForFunction(() => document.querySelectorAll(".cite-read").length === 2);
      await page.goBack();
      await page.waitForFunction(() => document.querySelectorAll(".cite-read").length === 1);
      assert.ok(await paper.getByText("The cited paper has words of its own").isVisible());

      // Back by its button, by the phone's own gesture, and by Escape: the same place each time.
      await press(paper.getByRole("button", { name: "Back" }));
      await paper.waitFor({ state: "detached" });
      await open();
      await page.goBack();
      await paper.waitFor({ state: "detached" });
      await open();
      await page.keyboard.press("Escape");
      await paper.waitFor({ state: "detached" });
      assert.equal(page.url(), url);
      assert.deepEqual(await cite("[1]").boundingBox(), before);
      assert.equal(await page.locator(".learn-passage-pop, .fr-pop").count(), 0);
      assert.equal(db.adds.length, 0, "opening it adds nothing");
      assert.deepEqual(errors, []);
      await page.close();
    });

test("highlights made in the card stay on the abstract when the paper comes into the library", async () => {
  const { page, db, errors, cite, press, sheet } = await openReader(PHONE, "pdf");
  await press(cite("[1]"));
  await sheet.getByRole("heading", { name: "Abstract" }).waitFor();
  await selectInAbstract(page, PHONE, "keep notes");
  await page.locator(".ah-pop button.ah-colour").first().tap();
  await sheet.locator("mark.ah-mark").waitFor();
  await press(sheet.getByRole("button", { name: "Add to library" }));
  await sheet.getByText("Being added to your library").waitFor();
  db.now = { adding: undefined, library_id: "smoke-paper-two", highlight_id: "smoke-paper-two" };
  await sheet.getByRole("link", { name: "Open in your library" }).waitFor({ timeout: 15000 });
  assert.equal(await sheet.locator("mark.ah-mark").innerText(), "keep notes");
  assert.deepEqual(errors, []);
  await page.close();
});

test("a swipe back before the paper's text has loaded closes the paper, not the reader", async () => {
  const { page, cite, press, sheet } = await openReader(PHONE, "markdown");
  const url = page.url();
  // The text's own code never arrives.
  await page.route("**/FocusPdfReader*.js", () => undefined);
  await press(cite("[1]"));
  await press(sheet.getByRole("button", { name: "Open paper" }));
  await page.locator(".cite-read").getByRole("heading", { name: "Readers and their notes" }).waitFor();
  await page.goBack();
  await page.locator(".cite-read").waitFor({ state: "detached" });
  assert.equal(page.url(), url);
  assert.ok(await cite("[1]").isVisible());
  await page.close();
});

test("Escape that the browser takes to leave full screen closes the cited paper, not focus mode", async () => {
  const { page, cite, press, sheet } = await openReader(DESK, "pdf");
  const full = (on) =>
    page.evaluate((on) => {
      Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => (on ? document.documentElement : null) });
      document.dispatchEvent(new Event("fullscreenchange"));
    }, on);
  await full(true);
  await press(cite("[1]"));
  await press(sheet.getByRole("button", { name: "Open paper" }));
  await page.locator(".cite-read").waitFor();
  await full(false);
  await page.locator(".cite-read").waitFor({ state: "detached" });
  assert.ok(await cite("[1]").isVisible());
  await page.close();
});

test("a paper being added opens all the same, and both the card and the open paper say so once it is in the library", async () => {
  const { page, db, errors, cite, press, sheet } = await openReader(PHONE, "pdf", [], { adding: true, zotero_item_key: "CITEITEM" });
  db.pdfs[DETAILS.doi] = "CITEDPDF";
  await press(cite("[1]"));
  await sheet.getByText("Being added to your library").waitFor();
  await press(sheet.getByRole("button", { name: "Open paper" }));
  const paper = page.locator(".cite-read");
  await paper.getByText("The cited paper has words of its own").waitFor();
  const lookups = db.lookups.length;
  db.now = { adding: undefined, library_id: "smoke-paper-two", highlight_id: "smoke-paper-two" };
  await paper.getByRole("link", { name: "Open in your library" }).waitFor({ timeout: 15000 });
  assert.equal(db.lookups.length, lookups, "the text is not read again from the top");
  await press(paper.getByRole("button", { name: "Back" }));
  await press(cite("[1]"));
  await sheet.getByRole("link", { name: "Open in your library" }).waitFor();
  assert.deepEqual(errors, []);
  await page.close();
});

test("a cited paper with no PDF opens with its details and abstract, which takes highlights, and can be added from there", async () => {
  const { page, db, errors, cite, press, sheet } = await openReader(PHONE, "pdf");
  await press(cite("[1]"));
  await press(sheet.getByRole("button", { name: "Open paper" }));
  const paper = page.locator(".cite-read");
  await paper.getByText("not in your Zotero library yet").waitFor();
  if (process.env.SMOKE_SHOTS) await page.screenshot({ path: `${process.env.SMOKE_SHOTS}/cited-open-nopdf.png` });
  await page.evaluate(() => {
    const walk = document.createTreeWalker(document.querySelector(".cite-read .fr-abstract-text"), NodeFilter.SHOW_TEXT);
    const n = walk.nextNode();
    const from = n.data.indexOf("keep notes");
    getSelection().setBaseAndExtent(n, from, n, from + "keep notes".length);
  });
  await page.locator(".ah-pop button.ah-colour").first().tap();
  await paper.locator("mark.ah-mark").waitFor();
  for (let i = 0; i < 50 && !db.highlights.length; i++) await page.waitForTimeout(50);
  assert.equal(db.highlights[0].paper_id, DETAILS.highlight_id);
  await press(paper.getByRole("button", { name: "Add to library" }));
  await paper.getByText("Being added to your library").waitFor();
  assert.equal(db.adds.length, 1);
  assert.deepEqual(errors, []);
  await page.close();
});

test("a library paper without a PDF in Zotero opens as its stored text, whose pop-ups close by Escape", async () => {
  const { page, errors, cite, press, sheet } = await openReader(DESK, "pdf", [], { library_id: "smoke-paper-one", highlight_id: "smoke-paper-one" });
  await press(cite("[1]"));
  await press(sheet.getByRole("button", { name: "Open paper" }));
  await page.locator(".cite-read .fr-text").getByText("Some of them copy whole sentences").waitFor();
  const line = await page.locator(".cite-read mark.fr-hl").first().evaluate((el) => {
    el.scrollIntoView({ block: "center" });
    const r = el.getClientRects()[0];
    return { x: r.left + 20, y: r.top + r.height / 2 };
  });
  await page.mouse.click(line.x, line.y);
  await page.locator(".fr-pop").waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".fr-pop").waitFor({ state: "detached" });
  assert.ok(await page.locator(".cite-read").isVisible());
  await page.keyboard.press("Escape");
  await page.locator(".cite-read").waitFor({ state: "detached" });
  assert.deepEqual(errors, []);
  await page.close();
});

const until = async (ok, what) => {
  for (let i = 0; !ok(); i++) {
    if (i > 60) assert.fail(what);
    await new Promise((r) => setTimeout(r, 100));
  }
};
const NOTE = "Big textbook, worth following up";

for (const [where, options] of [["a phone", PHONE], ["a desktop", DESK]])
  test(`on ${where}, a note is written on a cited work without an abstract, and is there again in the opened paper`, async () => {
    const { page, db, errors, cite, press, sheet } = await openReader(options, "pdf");
    await press(cite("[2"));
    await sheet.getByRole("heading", { name: "Gadgets in the library" }).waitFor();
    await sheet.getByRole("button", { name: "Open paper" }).waitFor();
    const note = sheet.getByRole("textbox", { name: /^Your note on/ });
    await press(note);
    // j and k move on and f is full screen in the reader behind: here they are letters.
    await page.keyboard.type(`${NOTE} jkf`);
    await page.keyboard.press("Enter");
    await page.keyboard.type("Second line");
    await sheet.getByText("Saved", { exact: true }).waitFor();
    assert.deepEqual(Object.values(db.notes), [`${NOTE} jkf\n\nSecond line`]);
    if (process.env.SMOKE_SHOTS) await page.screenshot({ path: `${process.env.SMOKE_SHOTS}/note-${options.viewport.width}.png` });
    // Escape leaves the note, and the next one the card.
    await page.keyboard.press("Escape");
    assert.ok(await sheet.isVisible());
    await press(sheet.getByRole("button", { name: "Open paper" }));
    const reader = page.locator(".cite-read");
    await reader.getByText(`${NOTE} jkf`).waitFor();
    if (process.env.SMOKE_SHOTS) await page.screenshot({ path: `${process.env.SMOKE_SHOTS}/note-open-${options.viewport.width}.png` });
    await press(reader.getByRole("textbox", { name: /^Your note on/ }));
    await page.keyboard.press("End");
    await page.keyboard.type("!");
    await page.keyboard.press("Escape");
    assert.ok(await reader.isVisible());
    await until(() => Object.values(db.notes)[0]?.includes("!"), "the change made in the opened paper is saved");
    await page.keyboard.press("Escape");
    await reader.waitFor({ state: "detached" });
    assert.ok(await cite("[1]").isVisible());
    assert.deepEqual(errors, []);
    await page.close();
  });

test("a note closed at once is saved, and one that could not be saved is kept and sent later", async () => {
  const { page, db, errors, cite, sheet } = await openReader(DESK, "pdf");
  const note = sheet.getByRole("textbox", { name: /^Your note on/ });
  // A reference no index knows takes a note as well.
  await cite("[2").click();
  await sheet.getByRole("button", { name: "Reference 3" }).click();
  await sheet.getByText("No matching record was found").waitFor();
  assert.equal(await sheet.locator(".cite-places").count(), 0, "the other paper's buttons are gone with it");
  await note.click();
  await page.keyboard.type(NOTE);
  await sheet.getByRole("button", { name: "Close" }).click();
  await until(() => Object.values(db.notes)[0] === NOTE, "saved on closing");
  assert.match(Object.keys(db.notes)[0], /^scr-cited:/);

  await cite("[1]").click();
  await note.click();
  db.noteFails = true;
  await page.keyboard.type("Kept");
  await sheet.getByText(/Not saved/).waitFor();
  await sheet.getByRole("button", { name: "Close" }).click();
  db.noteFails = false;
  await page.reload();
  await until(() => db.notes["scr-doi:10.1234:notes.1"] === "Kept", "sent at the next visit");
  assert.deepEqual(errors, []);
  await page.close();
});

test("a note changed on another device meanwhile is not overwritten", async () => {
  const { page, db, errors, cite, sheet } = await openReader(DESK, "pdf");
  const id = "scr-doi:10.1234:notes.1";
  db.notes[id] = "First";
  await cite("[1]").click();
  await sheet.getByText("First", { exact: true }).waitFor();
  db.notes[id] = "From the phone";
  await sheet.getByRole("textbox", { name: /^Your note on/ }).click();
  await page.keyboard.press("End");
  await page.keyboard.type(" and mine");
  await sheet.getByText("This note was changed somewhere else").waitFor();
  assert.equal(db.notes[id], "From the phone");
  await sheet.getByRole("button", { name: "Keep mine" }).click();
  await until(() => db.notes[id] === "First and mine", "mine is kept when it is chosen");
  assert.deepEqual(errors, []);
  await page.close();
});

test("the card of a paper on the reading list shows its reading note, and a library paper's page the note from its card", async () => {
  const { page, db, errors, cite, sheet } = await openReader(DESK, "markdown", [], { library_id: "smoke-paper-one", highlight_id: "smoke-paper-one" });
  await cite("[1]").click();
  await sheet.locator(".reading-note").waitFor();
  assert.equal(await sheet.getByRole("textbox", { name: /note on/ }).count(), 1);
  db.notes["smoke-paper-one"] = NOTE;
  await page.goto(`${BASE}/?tab=paper&paper=smoke-paper-one`);
  await page.locator("#pp-cited-note").getByText(NOTE).waitFor();
  assert.deepEqual(errors, []);
  await page.close();
});

test("a paper opened while its note is being saved goes on with that note, without a conflict", async () => {
  const { page, db, errors, cite, sheet } = await openReader(DESK, "pdf");
  const id = "scr-doi:10.1234:notes.1";
  let release;
  db.holdNote = new Promise((go) => (release = go));
  await cite("[1]").click();
  await sheet.getByRole("button", { name: "Open paper" }).waitFor();
  await sheet.getByRole("textbox", { name: /^Your note on/ }).click();
  const sent = page.waitForRequest((r) => r.url().includes("/api/paper-notes") && r.method() === "POST");
  await page.keyboard.type("one");
  await sent;
  await page.keyboard.type(" two");
  await sheet.getByRole("button", { name: "Open paper" }).click();
  const reader = page.locator(".cite-read");
  await reader.getByText("one two").waitFor();
  db.holdNote = null;
  release();
  await until(() => db.notes[id] === "one two", "what was typed before it was opened is saved");
  const field = reader.getByRole("textbox", { name: /^Your note on/ });
  await reader.locator(".proj-rich[contenteditable='true']").waitFor();
  await field.click();
  await page.keyboard.press("End");
  await page.keyboard.type(" three");
  await until(() => db.notes[id] === "one two three", "and what is typed after");
  assert.equal(await page.getByText("changed somewhere else").count(), 0);
  assert.equal(await page.evaluate(() => localStorage.getItem("lit_paper_notes_waiting_v1")), null);
  assert.deepEqual(errors, []);
  await page.close();
});

test("closing a note left alone keeps what another tab could not save, and a note that cannot be read says so", async () => {
  const { page, db, errors, cite, sheet } = await openReader(DESK, "pdf");
  const id = "scr-doi:10.1234:notes.1";
  await cite("[1]").click();
  await sheet.locator(".paper-note .proj-rich[contenteditable='true']").waitFor();
  await page.evaluate((id) => localStorage.setItem("lit_paper_notes_waiting_v1", JSON.stringify({ [id]: { id, was: [], title: "t", note: "Other tab", base: "" } })), id);
  await sheet.getByRole("button", { name: "Close" }).click();
  assert.match(await page.evaluate(() => localStorage.getItem("lit_paper_notes_waiting_v1")), /Other tab/);
  await cite("[1]").click();
  await until(() => db.notes[id] === "Other tab", "sent when its card is opened");
  db.noteFails = true;
  await page.goto(`${BASE}/?tab=paper&paper=smoke-paper-one`);
  await page.locator("#pp-cited-note").getByText("Your note could not be loaded").waitFor();
  assert.deepEqual(errors, []);
  await page.close();
});

test("going to and fro between the papers of a bracket, each has its own note", async () => {
  const { page, db, errors, cite, sheet } = await openReader(DESK, "pdf");
  const [two, three] = ["scr-doi:10.1234:two.2", "scr-doi:10.1234:three.3"];
  db.second = { highlight_id: two, doi: "10.1234/two.2" };
  db.third = { title: "A paper nobody indexed", highlight_id: three, doi: "10.1234/three.3" };
  db.notes = { [two]: "On the second", [three]: "On the third" };
  await cite("[2").click();
  const note = sheet.getByRole("textbox", { name: /^Your note on/ });
  for (const [n, says] of [[2, "On the second"], [3, "On the third"], [2, "On the second"], [3, "On the third"]]) {
    await sheet.getByRole("button", { name: `Reference ${n}` }).click();
    await sheet.getByText(says, { exact: true }).waitFor();
    assert.equal(await note.count(), 1);
    assert.equal(await sheet.locator(".cite-places").count(), 1);
  }
  await note.click();
  await page.keyboard.press("End");
  await page.keyboard.type("!");
  await until(() => db.notes[three] === "On the third!", "saved to the paper it is on");
  assert.equal(db.notes[two], "On the second");
  assert.deepEqual(errors, []);
  await page.close();
});

test("a note cleared while an earlier try is being sent again stays cleared", async () => {
  const { page, db, errors, cite, sheet } = await openReader(DESK, "pdf");
  const id = "scr-doi:10.1234:notes.1";
  await cite("[1]").click();
  await sheet.locator(".paper-note .proj-rich[contenteditable='true']").waitFor();
  await sheet.getByRole("textbox", { name: /^Your note on/ }).click();
  db.noteFails = true;
  await page.keyboard.type("draft");
  await sheet.getByText(/Not saved/).waitFor();
  db.noteFails = false;
  let release;
  db.holdNote = new Promise((go) => (release = go));
  const sent = page.waitForRequest((r) => r.url().includes("/api/paper-notes") && r.method() === "POST");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await sent;
  await page.keyboard.press("Control+A");
  await page.keyboard.press("Backspace");
  await page.waitForTimeout(1200);
  release();
  db.holdNote = null;
  await until(() => !(id in db.notes) && !page.isClosed(), "cleared");
  await page.waitForTimeout(500);
  assert.equal(db.notes[id], undefined);
  assert.equal(await sheet.getByText("Saving...").count(), 0);
  assert.deepEqual(errors, []);
  await page.close();
});

for (const [where, options] of [["a phone", PHONE], ["a desktop", DESK]])
  test(`on ${where}, Highlights lists the notes on cited works, and opens the card or the paper`, async () => {
    const { page, db, errors, press, sheet } = await openReader(options, "markdown");
    db.notes = { "scr-doi:10.1234:notes.1": NOTE, "smoke-paper-one": "On one in the library" };
    await page.goto(`${BASE}/?tab=highlights`);
    const list = page.getByRole("region", { name: "Your notes on cited works" });
    await list.getByText(NOTE).waitFor();
    assert.match(await list.innerText(), /Not in library[\s\S]*In library/);
    if (process.env.SMOKE_SHOTS) await page.screenshot({ path: `${process.env.SMOKE_SHOTS}/note-list-${options.viewport.width}.png` });
    await press(list.getByRole("button", { name: "Readers and their notes" }));
    await press(sheet.getByRole("textbox", { name: /^Your note on/ }));
    await page.keyboard.press("End");
    await page.keyboard.type("!");
    await press(sheet.getByRole("button", { name: "Close" }));
    await list.getByText(`${NOTE}!`).waitFor();
    await press(list.getByRole("button", { name: "Smoke Test Paper One" }));
    await page.locator("#pp-cited-note").getByText("On one in the library").waitFor();
    assert.deepEqual(errors, []);
    await page.close();
  });

test("a listed note whose work is not found opens with the note, and stays one", async () => {
  const { page, db, errors, sheet } = await openReader(DESK, "markdown");
  const id = "scr-cited:readers-and-their-notes-2019-abc";
  db.notes = { [id]: NOTE };
  await page.route("**/api/cited-paper?**", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, found: false }) }));
  await page.goto(`${BASE}/?tab=highlights`);
  await page.getByRole("button", { name: "Readers and their notes" }).click();
  await sheet.getByText(NOTE).waitFor();
  await sheet.getByRole("textbox", { name: /^Your note on/ }).click();
  await page.keyboard.press("End");
  await page.keyboard.type("!");
  await until(() => Object.values(db.notes).join() === `${NOTE}!`, "one note, changed");
  assert.deepEqual(errors, []);
  await page.close();
});
