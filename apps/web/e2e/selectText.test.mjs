// Selecting words to highlight them in a paper's full text, on a phone: in the faded text and in the
// passages, with "Dim the rest" on and off, at the top of a long paragraph and deep inside it.
//
//   npm run build && node --test apps/web/e2e/selectText.test.mjs
//
// A browser driven by a test cannot long-press as a finger does, so words are selected from a script,
// as the phone's own long press leaves them. That alone would miss what an iPhone adds: Safari there
// drops a selection when it thinks the words are out of view (`safariShows` below), so that is checked too.
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test, before, after } from "node:test";
import { chromium } from "playwright";
import { CANDIDATE_PAYLOAD, CORE_PAYLOAD, VIEWER_CONFIG } from "./fixtures.mjs";

const PORT = Number(process.env.SELECT_PORT || 4337);
const BASE = `http://localhost:${PORT}`;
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

/** A one-page PDF with a line of text per entry; an empty one leaves a gap, which ends the paragraph. */
function textPdf(lines) {
  const stream = `BT /F1 10 Tf 12 TL 72 750 Td\n${lines.map((l) => `(${l}) Tj T*`).join("\n")}\nET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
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
  out += `xref\n0 6\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  return `${out}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

// One long paragraph with two passages in it: faded text before, between and after them.
const LINES = Array.from({ length: 44 }, (_, i) => `Sentence ${i} of one long paragraph that fills several screens of a phone when read.`);
LINES[24] = "Sentence 24 of one long paragraph builds on earlier work [2] and then goes on for a while.";
const REFERENCES = ["Ada Example. 2019. Readers and their notes.", "Ben Sample. 2020. Gadgets in the library.", "Cy Placeholder. 2021. A paper nobody indexed."].map((e, i) => `[${i + 1}] ${e} Journal of Synthetic Studies ${i + 1}, 2.`);
const BODY = LINES.join(" ");
const PASSAGES = [LINES[20], LINES[22]];

/** The full text of a made-up paper, open in a project's Read view on a phone: from its PDF, or from the stored text without one. */
async function openFullText({ pdf }) {
  const page = await browser.newPage({ viewport: { width: 393, height: 852 }, hasTouch: true, isMobile: true });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const paper = { doi: "10.5555/smoke.one", ...(pdf ? { zotero_pdf_key: "SMOKEPDF" } : {}) };
  const graph = { ...CORE_PAYLOAD, nodes: CORE_PAYLOAD.nodes.map((n) => (n.id === "smoke-paper-one" ? { ...n, ...paper } : n)) };
  const project = { id: "smoke-project", title: "Smoke project", file: "smoke-project.json", reading_list_tag: "smoke", works: 1 };
  const seed = {
    schema: 1, id: project.id, title: project.title, reading_list_tag: "smoke", source: { title: "A list", pasted: "2026-01-01" },
    brief: "", reading_order: "", tag_legend: "", caveat: "", changes: [], verification: { intro: [], rows: [], truncated: false },
    themes: [{ id: "t1", code: "T1", title: "A theme", summary: "", priority_notes: {} }],
    entries: [{ id: "smoke-entry", theme: "t1", priority: "full", order: 1, source_tag: "in_library", citation: "Example 2021", authors: "Ada Example", year: 2021, title: "Smoke Test Paper One", doi: paper.doi, notes: [] }],
  };
  const items = PASSAGES.map((quote, seq) => ({ seq, start: BODY.indexOf(quote), end: BODY.indexOf(quote) + quote.length, colour: "yellow", quote, why: "A claim.", page: 1 }));
  await page.addInitScript(() =>
    localStorage.setItem("lit_project_nav_v1", JSON.stringify({ project: "smoke-project", view: "read", entry: "smoke-entry", sideClosed: true }))
  );
  await page.route("**/api/**", (route) => {
    const { pathname, searchParams: q } = new URL(route.request().url());
    const json = (body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    switch (pathname) {
      case "/api/graph":
        return json(q.get("tier") === "candidates" ? CANDIDATE_PAYLOAD : graph);
      case "/api/config":
        return json({ ok: true, configured: true, config: VIEWER_CONFIG });
      case "/api/projects":
        return json(q.has("index") ? { ok: true, configured: true, projects: [project] } : q.has("seed") ? seed : { ok: true, configured: true, rows: [] });
      case "/api/focus-reading":
        return json(
          q.get("paper_id")
            ? { ok: true, text: { format_version: 1, sha256: "x", chars: BODY.length, pages: 1, body: BODY }, highlights: { model: "a test model", coverage: 0.1, stale: false, items } }
            : { ok: true, papers: [{ paper_id: "smoke-paper-one", chars: BODY.length, pages: 1, kept: 2, coverage: 0.1 }] }
        );
      case "/api/zotero-pdf":
        if (pdf) return route.fulfill({ status: 200, contentType: "application/pdf", body: textPdf([...LINES, "", "", "References", "", "", ...REFERENCES.flatMap((e) => [e, "", ""])]) });
    }
    return json({ ok: false, error: "Not configured in this test." }, 503);
  });
  await page.goto(`${BASE}/?tab=reading`);
  await page.locator(".proj-texttab", { hasText: "Full text" }).click();
  return { page, errors };
}

/**
 * Brings `words` to the middle of the screen and selects them. Returns what was under the finger, and
 * whether an iPhone would show the selection: its Safari takes the nearest element with a box around the
 * words and, when that is an inline one, measures a box of its size placed at the top left of the block
 * it is in (WebKit: RenderInline::borderBoundingBox in RenderObject::hasEmptyVisibleRectRespectingParentFrames).
 * If that is scrolled out of view the selection is dropped, though the words themselves are in view.
 */
const INHERITED = ["color", "cursor", "font-family", "font-size", "font-style", "font-weight", "letter-spacing", "line-height", "pointer-events", "text-align", "user-select", "visibility", "white-space", "word-spacing", "--learn-hl", "--learn-fade", "--fr", "--ah"];
const select = (page, words) =>
  page.evaluate(async ({ words, INHERITED }) => {
    const root = document.querySelector(".learn-text, .fr-text");
    // The pieces of text the words start and end in: another one each side of a citation.
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walk.nextNode()) nodes.push(walk.currentNode);
    const from = nodes.map((n) => n.data).join("").indexOf(words);
    if (from < 0) throw new Error(`"${words}" is not in the text`);
    const at = (offset) => {
      for (const node of nodes) {
        if (offset <= node.length) return [node, offset];
        offset -= node.length;
      }
    };
    const [first, a] = at(from + 1);
    const [last, b] = at(from + words.length);
    const range = document.createRange();
    range.setStart(first, a - 1);
    range.setEnd(last, b);
    const scrolls = [];
    for (let el = root; el; el = el.parentElement) if (/auto|scroll/.test(getComputedStyle(el).overflowY)) scrolls.push(el);
    for (const box of scrolls) {
      const b = box.getBoundingClientRect();
      box.scrollTop += range.getBoundingClientRect().top - (b.top + b.height / 2);
    }
    const r = range.getClientRects()[0];
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);

    // Safari (26 at least) puts an inline box of its own around words in a display: contents element that
    // inherits anything but what the box around it has (createInheritedDisplayContentsStyleIfNeeded).
    const given = (el) => INHERITED.map((p) => getComputedStyle(el).getPropertyValue(p)).join("|");
    const thoughtInView = (node) => {
      let box = node.parentElement;
      while (getComputedStyle(box).display === "contents") box = box.parentElement;
      const wrapped = given(node.parentElement) !== given(box);
      let { left, top, width, height } = wrapped ? range.getBoundingClientRect() : box.getBoundingClientRect();
      if (wrapped || getComputedStyle(box).display === "inline") {
        let block = wrapped ? box : box.parentElement;
        while (/^(inline|contents)$/.test(getComputedStyle(block).display)) block = block.parentElement;
        ({ left, top } = block.getBoundingClientRect());
      }
      return scrolls.every((s) => {
        const c = s.getBoundingClientRect();
        return left < c.right && left + width > c.left && top < c.bottom && top + height > c.top;
      });
    };
    // It drops the selection when it thinks both its ends are out of view.
    const safariShows = thoughtInView(first) || thoughtInView(last);

    const selectable = getComputedStyle(first.parentElement).userSelect !== "none";
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    return { underFinger: !!hit && hit.contains(first), selectable, safariShows };
  }, { words, INHERITED });

const switchTo = async (page, name, on) => {
  const button = page.getByRole("button", { name });
  if ((await button.getAttribute("aria-pressed")) !== String(on)) await button.click();
};

const PLACES = [
  ["faded text at the top of the paragraph", "Sentence 2 of one long"],
  ["a passage deep in the paragraph", "Sentence 20 of one long"],
  ["faded text between two passages", "Sentence 21 of one long"],
  ["faded text around a citation", "earlier work [2] and then"],
  ["faded text after the passages", "Sentence 40 of one long"],
];

test("on a phone, words in the full text can be selected and highlighted, faded or not", async () => {
  const { page, errors } = await openFullText({ pdf: true });
  await page.locator(".learn-text [data-hl]").first().waitFor();
  await switchTo(page, "Whole text", true);
  await page.locator(".learn-text", { hasText: "Sentence 40" }).waitFor();
  const bar = page.getByRole("dialog", { name: "Highlight the selection" });
  for (const dim of [true, false]) {
    await switchTo(page, "Dim the rest", dim);
    for (const [place, words] of PLACES) {
      const where = `${place}, dimming ${dim ? "on" : "off"}`;
      assert.deepEqual(await select(page, words), { underFinger: true, selectable: true, safariShows: true }, where);
      // The colours come up, the selection is still there, and it goes when the selection does.
      await bar.waitFor();
      assert.equal(await page.evaluate(() => String(getSelection())), words, where);
      await page.evaluate(() => getSelection().removeAllRanges());
      await bar.waitFor({ state: "detached" });
    }
  }
  assert.equal(await page.locator(".learn-text [data-cite]").count(), 1);
  // Picking a colour makes the highlight, in the faded text, and it is still there after a reload.
  await switchTo(page, "Dim the rest", true);
  const words = PLACES[2][1];
  await select(page, words);
  await bar.locator(".ah-colour").first().tap();
  await page.locator(".learn-text mark.own-mark", { hasText: words }).waitFor();
  await page.reload();
  await page.locator(".proj-texttab", { hasText: "Full text" }).click();
  await page.locator(".learn-text mark.own-mark", { hasText: words }).waitFor();
  assert.deepEqual(errors, []);
  await page.close();
});

test("on a phone, dimming fades the text around the passages and not the passages", async () => {
  const { page, errors } = await openFullText({ pdf: true });
  await page.locator(".learn-text [data-hl]").first().waitFor();
  await switchTo(page, "Whole text", true);
  // How dark the darkest pixel of some words is on the screen, from 0 (black) to 255: what the eye sees.
  const darkest = async (words) => {
    await select(page, words);
    const box = await page.evaluate(() => {
      const { x, y, width, height } = getSelection().getRangeAt(0).getClientRects()[0];
      getSelection().removeAllRanges();
      return { x, y, width, height };
    });
    await page.getByRole("dialog", { name: "Highlight the selection" }).waitFor({ state: "detached" });
    const png = (await page.screenshot({ clip: box })).toString("base64");
    return page.evaluate(async (png) => {
      const img = new Image();
      img.src = `data:image/png;base64,${png}`;
      await img.decode();
      const c = Object.assign(document.createElement("canvas"), { width: img.width, height: img.height }).getContext("2d");
      c.drawImage(img, 0, 0);
      const { data } = c.getImageData(0, 0, img.width, img.height);
      let least = 255;
      for (let i = 0; i < data.length; i += 4) least = Math.min(least, data[i]);
      return least;
    }, png);
  };
  // Safari does not fade words beside a block of the same paragraph (learn.css, .learn-text-page).
  const beside = await page.evaluate(() =>
    [...document.querySelectorAll(".learn-text [data-block] > *")].map((el) => [el.className, getComputedStyle(el)]).filter(([, s]) => s.display === "block" && !/absolute|fixed/.test(s.position)).map(([name]) => name)
  );
  assert.deepEqual(beside, []);
  const [, [, passage], [, faded]] = PLACES;
  await switchTo(page, "Dim the rest", true);
  const dimmed = await darkest(faded);
  assert.ok(dimmed > 130 && dimmed < 205, `faded with dimming on, but still readable: ${dimmed}`);
  assert.ok((await darkest(passage)) < 80, "a passage is not faded");
  await switchTo(page, "Dim the rest", false);
  assert.ok((await darkest(faded)) < 80, "nothing is faded with dimming off");
  await switchTo(page, "Dim the rest", true);
  // A tap on a passage still says why it was picked, beside the passage.
  const at = await page.evaluate(() => {
    const el = document.querySelector(".learn-text [data-hl]:not(.learn-text-dot)");
    const r = document.createRange();
    r.selectNodeContents(el);
    el.closest("[data-block]").scrollIntoView();
    for (let box = el; box; box = box.parentElement)
      if (/auto|scroll/.test(getComputedStyle(box).overflowY)) box.scrollTop += r.getBoundingClientRect().top - 420;
    const { left, top, bottom } = r.getClientRects()[0];
    return { x: left + 40, y: (top + bottom) / 2, bottom: r.getBoundingClientRect().bottom };
  });
  await page.touchscreen.tap(at.x, at.y);
  const pop = page.getByRole("dialog", { name: "About this passage" });
  await pop.waitFor();
  const top = (await pop.boundingBox()).y;
  assert.ok(Math.abs(top - at.bottom) < 20, `pop-up at ${top}, passage ends at ${at.bottom}`);
  assert.deepEqual(errors, []);
  await page.close();
});

test("on a phone, faded words in the stored text can be selected when there is no PDF", async () => {
  const { page, errors } = await openFullText({ pdf: false });
  await page.locator(".fr-text mark.fr-hl").first().waitFor();
  await switchTo(page, "Dim the rest", true);
  const bar = page.getByRole("dialog", { name: "Highlight the selection" });
  for (const [place, words] of PLACES.filter(([p]) => p.startsWith("faded"))) {
    assert.deepEqual(await select(page, words), { underFinger: true, selectable: true, safariShows: true }, place);
    await bar.waitFor();
    await page.evaluate(() => getSelection().removeAllRanges());
    await bar.waitFor({ state: "detached" });
  }
  assert.deepEqual(errors, []);
  await page.close();
});
