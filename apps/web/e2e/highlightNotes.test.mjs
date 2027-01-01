// The Highlights section of a paper's note, in the built app with every /api route answered from made-up
// data: highlights with a comment are listed by type under the note, follow what is done to them, leave
// what the owner typed alone, and lead back to their passage, on a desktop and on a phone.
//
//   npm run build && node --test apps/web/e2e/highlightNotes.test.mjs
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test, before, after } from "node:test";
import { chromium } from "playwright";
import { CANDIDATE_PAYLOAD, CORE_PAYLOAD, VIEWER_CONFIG } from "./fixtures.mjs";

const PORT = Number(process.env.HIGHLIGHT_NOTES_PORT || 4367);
const BASE = `http://localhost:${PORT}`;
const PHONE = { viewport: { width: 393, height: 852 }, hasTouch: true, isMobile: true };
const DESK = { viewport: { width: 1280, height: 900 } };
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

/** A PDF with a page of text lines per entry; an empty line leaves a gap, which ends the paragraph. */
function textPdf(pages) {
  const font = 3 + pages.length * 2;
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Kids [${pages.map((_, i) => `${3 + i * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`];
  pages.forEach((lines, i) => {
    const stream = `BT /F1 10 Tf 12 TL 72 750 Td\n${lines.map((l) => `(${l}) Tj T*`).join("\n")}\nET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${4 + i * 2} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`, `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  let out = "%PDF-1.4\n";
  const offsets = objects.map((o, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  return `${out}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

const ABSTRACT = "Teachers plan with tools. This abstract names a gap that nobody has looked at. It ends with a promise.";
const GAP = "a gap that nobody has looked at";
const PROMISE = "It ends with a promise.";
const PAGES = [1, 2, 3, 4, 5].map((p) => Array.from({ length: 12 }, (_, i) => [`Paragraph ${i} of page ${p} says something that fills most of one line in the paper,`, `and then goes on for another line before paragraph ${i} of page ${p} ends here.`, "", ""]).flat());
// The paper's own copy of its abstract, which the reader leaves out for the one it shows.
PAGES[3].push(`${PROMISE} So says a later page as well.`);
PAGES[0].unshift("Abstract", "", "", ...ABSTRACT.split(/(?<=tools\.) /), "", "");
const BODY = PAGES.map((lines, i) => `<!-- page ${i + 1} -->\n\n${lines.join("\n").split(/\n{2,}/).map((t) => t.replace(/\n/g, " ").trim()).filter(Boolean).join("\n\n")}`).join("\n\n");
const STORED = BODY.replace("\n\nAbstract\n", "\n\n## Abstract\n");
const DEEP = "Paragraph 9 of page 2 says something";
const NOTE = "My own words, typed by hand.";
const ABOUT_GAP = { id: "abs-gap-0001", paper_id: "smoke-paper-one", start: ABSTRACT.indexOf(GAP), end: ABSTRACT.indexOf(GAP) + GAP.length, quote: GAP, colour: "purple", comment: "Same gap as mine", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" };
const DEEP_MARK = { id: "mdeep1", page: 2, quote: DEEP, color: "yellow", comment: "Strong finding" };
const ENTRY = "smoke-entry";
/** The same words are on every page: this one is about those on the fifth. */
const REPEATED = { id: "mrepeat", page: 5, quote: "says something that fills most", color: "red", comment: "On page five" };

async function open(options, { pdf = false, marks = {}, highlights = [ABOUT_GAP], note = NOTE } = {}) {
  const page = await browser.newPage(options);
  page.setDefaultTimeout(8000);
  const db = { marks: structuredClone(marks), noteWrites: [] };
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.addInitScript((entry) => {
    Element.prototype.requestFullscreen = () => Promise.reject(new Error("No full screen in this test"));
    if (!location.search.includes("plain=1")) localStorage.setItem("lit_project_nav_v1", JSON.stringify({ project: "smoke-project", view: "read", entry, sideClosed: true }));
  }, ENTRY);
  const graph = { ...CORE_PAYLOAD, nodes: CORE_PAYLOAD.nodes.map((n) => (n.id === "smoke-paper-one" ? { ...n, abstract: ABSTRACT, doi: "10.5555/smoke.one", ...(pdf ? { zotero_pdf_key: "SMOKEPDF" } : {}) } : n)) };
  const project = { id: "smoke-project", title: "Smoke project", file: "smoke-project.json", reading_list_tag: "smoke", works: 1 };
  const seed = {
    schema: 1, id: project.id, title: project.title, reading_list_tag: "smoke", source: { title: "A list", pasted: "2026-01-01" },
    brief: "", reading_order: "", tag_legend: "", caveat: "", changes: [], verification: { intro: [], rows: [], truncated: false },
    themes: [{ id: "t1", code: "T1", title: "A theme", summary: "", priority_notes: {} }],
    entries: [{ id: ENTRY, theme: "t1", priority: "full", order: 1, source_tag: "in_library", citation: "Example 2021", authors: "Ada Example", year: 2021, title: "Smoke Test Paper One", doi: "10.5555/smoke.one", notes: [] }],
  };
  // One AI passage, so that the PDF's text starts out showing only that and not the highlight.
  const passage = "Paragraph 1 of page 1 says something";
  const items = [{ seq: 0, start: STORED.indexOf(passage), end: STORED.indexOf(passage) + passage.length, colour: "yellow", quote: passage, why: "A claim.", page: 1 }];
  await page.route("**/api/**", (route) => {
    const request = route.request();
    const { pathname, searchParams: q } = new URL(request.url());
    const post = request.method() === "POST" ? request.postDataJSON() : null;
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    switch (pathname) {
      case "/api/graph":
        return json(q.get("tier") === "candidates" ? CANDIDATE_PAYLOAD : graph);
      case "/api/config":
        return json({ ok: true, configured: true, config: VIEWER_CONFIG });
      case "/api/projects":
        return json(q.has("index") ? { ok: true, configured: true, projects: [project] } : q.has("seed") ? seed : { ok: true, configured: true, rows: [] });
      case "/api/reading-list":
        if (post) db.noteWrites.push(post);
        return json({ ok: true, items: [{ item_id: "smoke-paper-one", added_at: "2026-01-01", position: 1, status: "reading", projects: [], note }] });
      case "/api/abstract-highlights":
        return json({ ok: true, configured: true, passcodeRequired: false, rows: highlights });
      case "/api/paper-marks": {
        const work = post?.work ?? q.get("work");
        const kept = (db.marks[work] ??= []);
        if (post) db.marks[work] = [...kept.filter((m) => !post.remove?.includes(m.id) && !post.save?.some((s) => s.id === m.id)), ...(post.save ?? [])];
        return json({ ok: true, configured: true, work, marks: db.marks[work] });
      }
      case "/api/focus-reading":
        return json(
          q.get("paper_id")
            ? { ok: true, text: { format_version: 1, sha256: "notes", chars: STORED.length, pages: 5, body: STORED }, highlights: { model: "a test model", coverage: 0.1, stale: false, items } }
            : { ok: true, papers: [{ paper_id: "smoke-paper-one", chars: STORED.length, pages: 5, kept: 1, coverage: 0.1 }] }
        );
      case "/api/zotero-pdf":
        if (pdf) return route.fulfill({ status: 200, contentType: "application/pdf", body: textPdf(PAGES) });
    }
    return json({ ok: false, error: "Not configured in this test." }, 503);
  });
  return { page, db, errors };
}

/** Waits until a highlight is lit and well inside the screen, and not under anything. */
const arrived = (page, selector, words) =>
  page.waitForFunction(
    ({ selector, words }) => {
      const el = [...document.querySelectorAll(selector)].find((m) => m.getClientRects().length && m.textContent.includes(words));
      if (!el || !el.classList.contains("mark-arrived")) return false;
      const r = el.getClientRects()[0];
      return r.top > 40 && r.bottom < innerHeight - 20 && el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    },
    { selector, words }
  );
const outline = (page) => page.locator(".hn").first().evaluate((el) => [...el.querySelectorAll("h3, h4, blockquote a, li")].map((n) => `${n.tagName} ${n.textContent}`));
const shot = async (page, name) => process.env.SMOKE_SHOTS && page.screenshot({ path: `${process.env.SMOKE_SHOTS}/${name}.png` });

for (const pdf of [false, true])
  test(`on the paper page, a commented highlight is in the note by type and leads to its passage in the ${pdf ? "PDF's" : "stored"} text`, async () => {
    const { page, db, errors } = await open(DESK, { pdf, marks: { "smoke-paper-one": [DEEP_MARK, { ...DEEP_MARK, id: "mbare", quote: "Paragraph 3 of page 1", comment: "" }] } });
    await page.goto(`${BASE}/?tab=paper&paper=smoke-paper-one&plain=1`);
    await page.locator(".hn a", { hasText: DEEP }).waitFor();
    assert.deepEqual(await outline(page), ["H3 Highlights", "H4 Framing", `A ${GAP} Abstract`, "LI Same gap as mine", "H4 Claim", `A ${DEEP} p. 2`, "LI Strong finding"]);
    assert.equal((await page.locator(".reading-note .proj-rich").innerText()).trim(), NOTE, "what was typed is as it was");
    await shot(page, `notes-page-${pdf}`);

    await page.locator(".hn a", { hasText: GAP }).click();
    await arrived(page, "mark.ah-mark", GAP);
    await page.locator(".hn a", { hasText: DEEP }).click();
    await arrived(page, "mark.own-mark", DEEP);
    assert.match(page.url(), /reader=1&mark=mdeep1/);
    await shot(page, `notes-arrived-${pdf}`);
    // The link works on its own, and Back is the note again.
    await page.reload();
    await arrived(page, "mark.own-mark", DEEP);
    await page.goBack();
    await page.locator(".hn a", { hasText: DEEP }).waitFor();
    assert.deepEqual(db.noteWrites, [], "the note itself is never written to");
    assert.deepEqual(errors, []);
    await page.close();
  });

test("in a project, a comment shows in the notes as it is written and goes with its highlight; the paper page has it too", async () => {
  const { page, db, errors } = await open(DESK, { highlights: [] });
  await page.goto(`${BASE}/?tab=reading`);
  await page.locator(".proj-texttab", { hasText: "Full text" }).click();
  await page.locator(".fr-text").getByText(DEEP).waitFor();
  assert.equal(await page.locator(".hn").count(), 0, "nothing is added to a note without comments");
  await page.evaluate((words) => {
    const walk = document.createTreeWalker(document.querySelector(".fr-text"), NodeFilter.SHOW_TEXT);
    while (walk.nextNode() && !walk.currentNode.data.includes(words));
    const range = document.createRange();
    range.setStart(walk.currentNode, walk.currentNode.data.indexOf(words));
    range.setEnd(walk.currentNode, walk.currentNode.data.indexOf(words) + words.length);
    walk.currentNode.parentElement.scrollIntoView({ block: "center" });
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  }, DEEP);
  await page.getByRole("dialog", { name: "Highlight the selection" }).getByRole("button", { name: "Claim" }).click();
  const mark = page.locator(".fr-text mark.own-mark", { hasText: DEEP });
  await mark.click();
  const editor = page.getByRole("dialog", { name: "Claim highlight" });
  await editor.locator("textarea").fill("Strong finding");
  await editor.getByRole("button", { name: "Done" }).click();
  await page.locator(".hn li", { hasText: "Strong finding" }).waitFor();
  assert.deepEqual(await outline(page), ["H3 Highlights", "H4 Claim", `A ${DEEP} p. 2`, "LI Strong finding"]);

  // From the abstract, its entry brings the text back at the passage, beside the notes.
  await page.locator(".proj-texttab", { hasText: "Abstract" }).click();
  await mark.waitFor({ state: "hidden" });
  await page.locator(".hn a", { hasText: DEEP }).click();
  await arrived(page, "mark.own-mark", DEEP);
  await shot(page, "notes-project");
  assert.ok(await page.locator(".hn").isVisible());

  // It is kept under the project's own id of the work, and the paper's page lists and draws it all the same.
  assert.deepEqual(Object.keys(db.marks).filter((w) => db.marks[w].length), [ENTRY]);
  await page.goto(`${BASE}/?tab=paper&paper=smoke-paper-one`);
  await page.locator(".hn a", { hasText: DEEP }).click();
  await arrived(page, "mark.own-mark", DEEP);
  await mark.click();
  await page.getByRole("dialog", { name: "Claim highlight" }).getByRole("button", { name: /Remove/ }).click();
  await mark.waitFor({ state: "detached" });
  await page.goBack();
  await page.locator(".reading-note").waitFor();
  await page.locator(".hn").waitFor({ state: "detached" });
  assert.deepEqual(db.marks[ENTRY], []);
  assert.deepEqual(errors, []);
  await page.close();
});

for (const pdf of [false, true])
  test(`a highlight on the ${pdf ? "PDF's" : "stored text's"} own abstract leads to the abstract shown in its place`, async () => {
    const own = { id: "mown", page: 1, quote: PROMISE, color: "red", comment: "Does it?" };
    const { page, errors } = await open(DESK, { pdf, marks: { "smoke-paper-one": [own] } });
    await page.goto(`${BASE}/?tab=paper&paper=smoke-paper-one&reader=1&mark=mown&plain=1`);
    await arrived(page, "[data-marks]", own.quote);
    assert.equal(await page.locator("mark.own-mark").count(), 0);
    assert.deepEqual(errors, []);
    await page.close();
  });

test("a highlight on words the PDF has on every page leads to its own page", async () => {
  const { page, errors } = await open(DESK, { pdf: true, marks: { "smoke-paper-one": [REPEATED] } });
  await page.goto(`${BASE}/?tab=paper&paper=smoke-paper-one&reader=1&mark=mrepeat&plain=1`);
  await arrived(page, "mark.own-mark", REPEATED.quote);
  assert.equal(await page.locator("mark.own-mark").first().evaluate((m) => m.closest("[data-page]").dataset.page), "5");
  assert.deepEqual(errors, []);
  await page.close();
});

test("marks are read again when the full text opens; going on to another work ends the search for a passage", async () => {
  const { page, db, errors } = await open(DESK, { marks: {} });
  await page.goto(`${BASE}/?tab=reading`);
  await page.locator(".hn a", { hasText: GAP }).waitFor();
  // Made on another device meanwhile, one of them on words the text does not have.
  db.marks[ENTRY] = [DEEP_MARK, { ...DEEP_MARK, id: "mgone", quote: "words that are nowhere", comment: "Lost" }];
  await page.locator(".proj-texttab", { hasText: "Full text" }).click();
  await page.locator(".hn li", { hasText: "Strong finding" }).waitFor();
  await page.locator(".hn a", { hasText: "nowhere" }).click();
  await page.locator(".reveal-status", { hasText: "Finding the passage" }).waitFor();
  // To its page, without loading the app again.
  await page.locator(".proj-links").getByRole("button", { name: "Paper page" }).click();
  await page.locator(".pp-main").waitFor();
  await page.waitForTimeout(1000);
  assert.equal(await page.locator(".reveal-status").textContent(), "");
  await page.goto(`${BASE}/?tab=paper&paper=smoke-paper-two&plain=1`);
  await page.getByRole("heading", { name: "Smoke Test Paper Two" }).first().waitFor();
  assert.equal(await page.locator(".hn, .hn-alone").count(), 0, "no empty box on a page without comments");
  assert.deepEqual(errors, []);
  await page.close();
});

test("on a phone in focus mode, the highlights open from one line under the note and a tap goes to the passage", async () => {
  const { page, errors } = await open(PHONE, { pdf: true, marks: { "smoke-paper-one": [DEEP_MARK] } });
  await page.goto(`${BASE}/?tab=reading&plain=1`);
  await page.locator('[data-reading-row="smoke-paper-one"] [data-reading-title]').tap();
  await page.getByRole("dialog", { name: /^Focus mode/ }).waitFor();
  const line = page.locator(".hn summary");
  await line.waitFor();
  assert.equal(await page.locator(".hn a").first().isVisible(), false, "closed to begin with: the screen is for the paper");
  await shot(page, "notes-phone-closed");
  await line.tap();
  const entry = page.locator(".hn a", { hasText: DEEP });
  await entry.scrollIntoViewIfNeeded();
  await shot(page, "notes-phone-open");
  await entry.tap();
  await arrived(page, ".learn-text mark.own-mark", DEEP);
  await shot(page, "notes-phone-arrived");
  assert.equal(await entry.isVisible(), false, "out of the way again");
  assert.ok((await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 0, "no sideways scroll");
  // And back up to the abstract.
  await line.tap();
  await page.locator(".hn a", { hasText: GAP }).tap();
  await arrived(page, "mark.ah-mark", GAP);
  assert.deepEqual(errors, []);
  await page.close();
});

test("on a phone in a project's Read view, a tap in the notes brings the paper forward at the passage", async () => {
  const { page, errors } = await open(PHONE, { marks: { [ENTRY]: [DEEP_MARK] } });
  await page.goto(`${BASE}/?tab=reading`);
  await page.locator(".proj-bottombar").getByRole("button", { name: /^Notes/ }).tap();
  await shot(page, "notes-phone-project");
  await page.locator(".hn a", { hasText: DEEP }).tap();
  await arrived(page, "mark.own-mark", DEEP);
  assert.deepEqual(errors, []);
  await page.close();
});
