// The section rows at the top of the full text, in the built app with every /api route answered from
// made-up data: they say which section and subsection is being read, follow the scrolling, and open an
// outline that folds and jumps.
//
//   npm run build && npm -w apps/web run test:e2e
//
// Its own file and port, so that it can run beside the other browser tests.
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test, before, after } from "node:test";
import { chromium } from "playwright";
import { CANDIDATE_PAYLOAD, CORE_PAYLOAD } from "./fixtures.mjs";

const PORT = Number(process.env.SECTIONS_PORT || 4347);
const BASE = `http://localhost:${PORT}`;
const webDir = fileURLToPath(new URL("..", import.meta.url));
const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
const DESK = { viewport: { width: 1280, height: 900 } };

let server;
let browser;

before(async () => {
  const up = () => fetch(BASE).then((r) => r.ok, () => false);
  if (await up()) throw new Error(`Port ${PORT} is already in use; stop that server or set SECTIONS_PORT.`);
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

const TITLE = "A Made-up Paper About Widgets";
/** The made-up paper: each heading, and a word its lines are told apart by. */
const PARTS = [
  ["1 Introduction", "opening"],
  ["2 Background", "earlier"],
  ["2.1 Widgets at Work", "office"],
  ["2.2 Widgets at Home", "kitchen"],
  ["3 Method", "procedure"],
  ["3.1 Participants", "people"],
  ["4 Findings", "result"],
  ["References", "source"],
];
const LINES_EACH = 22;
const line = (word, i) => `Sentence ${i} of the ${word} part says a little more about widgets and how they are used.`;
const QUOTE = (word) => `Sentence 3 of the ${word} part says a little more`;

/** A PDF of Helvetica lines, 40 to a page; a line that is [text, size] is set in that size, with space around it. */
function paperPdf(lines) {
  const esc = (s) => s.replace(/[\\()]/g, "\\$&");
  const pages = [];
  for (let i = 0; i < lines.length; i += 40) pages.push(lines.slice(i, i + 40));
  const streams = pages.map(
    (page) => `BT /F1 11 Tf 60 740 Td 14 TL\n${page.map((l) => (Array.isArray(l) ? `T* /F1 ${l[1]} Tf (${esc(l[0])}) Tj T* /F1 11 Tf` : `(${esc(l)}) Tj T*`)).join("\n")}\nET`
  );
  const n = pages.length;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(" ")}] /Count ${n} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ...streams.flatMap((s, i) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
      `<< /Length ${s.length} >>\nstream\n${s}\nendstream`,
    ]),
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

/** The reader open on the made-up paper: from its PDF in focus mode ("pdf") or in a project's Read view ("read"), or its stored Markdown on its own page, or in the Read view ("read-stored"). `abstract`: one of its own. */
async function openReader(options, kind, abstract) {
  const page = await browser.newPage(options);
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.addInitScript(() => {
    Element.prototype.requestFullscreen = () => Promise.reject(new Error("No full screen in this test"));
  });
  const body = (word) => Array.from({ length: LINES_EACH }, (_, i) => line(word, i));
  const markdown = `# ${TITLE}\n\n${PARTS.map(([head, word]) => `## ${head}\n\n${body(word).join(" ")}\n`).join("\n")}`;
  const pdf = kind === "pdf" || kind === "read";
  const inRead = kind.startsWith("read");
  const payload = { ...CORE_PAYLOAD, nodes: CORE_PAYLOAD.nodes.map((n) => (n.id === "smoke-paper-one" ? { ...n, ...(abstract ? { abstract } : {}), ...(pdf || inRead ? { doi: "10.5555/smoke.one" } : {}), ...(pdf ? { zotero_pdf_key: "SMOKEPDF" } : {}) } : n)) };
  // A project of one work, for the Read view.
  const project = { id: "smoke-project", title: "Smoke project", file: "smoke-project.json", reading_list_tag: "smoke", works: 1 };
  const seed = {
    schema: 1, id: project.id, title: project.title, reading_list_tag: "smoke", source: { title: "A list", pasted: "2026-01-01" },
    brief: "", reading_order: "", tag_legend: "", caveat: "", changes: [], verification: { intro: [], rows: [], truncated: false },
    themes: [{ id: "t1", code: "T1", title: "A theme", summary: "", priority_notes: {} }],
    entries: [{ id: "smoke-entry", theme: "t1", priority: "full", order: 1, source_tag: "in_library", citation: "Example 2021", authors: "Ada Example", year: 2021, title: "Smoke Test Paper One", doi: "10.5555/smoke.one", notes: [] }],
  };
  if (inRead)
    await page.addInitScript(() => localStorage.setItem("lit_project_nav_v1", JSON.stringify({ project: "smoke-project", view: "read", entry: "smoke-entry", sideClosed: true })));
  // A passage in each part, and a second in "2.2": the outline counts them.
  const items = [...PARTS.map(([, word]) => QUOTE(word)), "Sentence 9 of the kitchen part says a little more"].map((quote, seq) => {
    const start = markdown.indexOf(quote);
    return { seq, start, end: start + quote.length, colour: "yellow", quote, why: "Why an agent picked this passage.", page: 1 };
  });
  const highlights = { model: "a test model", coverage: 0.1, stale: false, items };
  await page.route("**/api/**", (route) => {
    const url = new URL(route.request().url());
    const q = url.searchParams;
    const json = (data, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(data) });
    switch (url.pathname) {
      case "/api/graph":
        return json(q.get("tier") === "candidates" ? CANDIDATE_PAYLOAD : payload);
      case "/api/projects":
        if (!inRead) break;
        return json(q.has("index") ? { ok: true, configured: true, projects: [project] } : q.has("seed") ? seed : { ok: true, configured: true, rows: [] });
      case "/api/reading-list":
        return json({ ok: true, items: [{ item_id: "smoke-paper-one", added_at: "2026-01-01", position: 1, status: "to_read", projects: [] }] });
      case "/api/focus-reading":
        return q.get("paper_id")
          ? json({ ok: true, text: { format_version: 1, sha256: `sections-${kind}`, chars: markdown.length, pages: 1, body: markdown }, highlights })
          : json({ ok: true, papers: [{ paper_id: "smoke-paper-one", chars: markdown.length, pages: 1, kept: items.length, coverage: 0.1 }] });
      case "/api/zotero-pdf":
        return pdf
          ? route.fulfill({ status: 200, contentType: "application/pdf", body: paperPdf([[TITLE, 20], ...PARTS.flatMap(([head, word]) => [[head, 14], ...body(word)])]) })
          : json({ ok: true, configured: false });
    }
    return json({ ok: false, error: "Not configured in this test." }, 503);
  });
  if (pdf) {
    await page.goto(`${BASE}/?tab=reading`);
    if (kind === "read") await page.locator(".proj-texttab", { hasText: "Full text" }).click();
    else {
      await page.locator('[data-reading-row="smoke-paper-one"] [data-reading-title]').click();
      await page.getByRole("dialog", { name: /^Focus mode/ }).waitFor();
      await page.keyboard.press("f");
    }
    const whole = page.getByRole("button", { name: "Whole text" });
    await page.locator(".learn-text .learn-key").first().waitFor();
    if ((await whole.getAttribute("aria-pressed")) !== "true") await whole.click();
    await page.locator(".learn-text-h", { hasText: "References" }).waitFor();
  } else if (inRead) {
    await page.goto(`${BASE}/?tab=reading`);
    await page.locator(".proj-texttab", { hasText: "Full text" }).click();
    await page.locator(".fr-h", { hasText: "References" }).waitFor();
  } else {
    await page.goto(`${BASE}/?tab=paper&paper=smoke-paper-one&reader=1`);
    await page.locator(".fr-h", { hasText: "References" }).waitFor();
  }
  const heading = (name) => page.locator(pdf ? ".learn-text-h" : ".fr-h", { hasText: name }).first();
  /** Scrolls whatever box holds the text until the heading is `above` px above the top of that box. */
  const scrollPast = (name, above) =>
    heading(name).evaluate((el, by) => {
      let box = el;
      while (!/auto|scroll/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
      box.scrollTop += el.getBoundingClientRect().top - box.getBoundingClientRect().top + by;
    }, above);
  const press = (at) => (options.hasTouch ? at.tap() : at.click());
  return { page, errors, heading, scrollPast, press, bar: page.locator(".st-bar"), outline: page.getByRole("dialog", { name: "Sections of this paper" }) };
}

const rows = (bar) => bar.locator(".st-row").evaluateAll((els) => els.map((el) => el.innerText.replace(/\s+/g, " ").replace(/ [▾▴]$/, "").trim()));

for (const [where, options] of [["a phone", PHONE], ["a desktop", DESK]])
  for (const kind of ["pdf", "read", "markdown"]) {
    test(`on ${where}, the ${kind === "read" ? "Read view's" : kind} text says which section is being read, and its outline folds and jumps`, async () => {
      const { page, errors, heading, scrollPast, press, bar, outline } = await openReader(options, kind);
      const shot = (name) => process.env.SMOKE_SHOTS && page.screenshot({ path: `${process.env.SMOKE_SHOTS}/sections-${kind}-${options.viewport.width}-${name}.png` });

      // At the top of the paper there are no rows: nothing is over the text yet.
      assert.equal(await bar.count(), 0, "no rows above the first section");

      // In a section's opening, one row; in a subsection, two.
      await scrollPast("2 Background", 40);
      await bar.waitFor();
      await page.waitForFunction(() => document.querySelector(".st-bar .st-t")?.textContent === "Background");
      assert.deepEqual(await rows(bar), ["2 Background"]);
      await scrollPast("2.2 Widgets at Home", 200);
      await page.waitForFunction(() => document.querySelectorAll(".st-bar .st-row").length === 2);
      assert.deepEqual(await rows(bar), ["2 Background", "2.2 Widgets at Home"]);
      await shot("reading");

      // The rows are at the top of the text's pane, as wide as it is, and leave most of the screen to the paper.
      const at = await bar.boundingBox();
      const { width, height } = options.viewport;
      assert.ok(at.x >= 0 && at.x + at.width <= width + 1, `the rows fit the screen: ${JSON.stringify(at)}`);
      assert.ok(at.height <= 64, `two rows are ${at.height}px tall`);
      if (options.isMobile) assert.ok(at.y + at.height < height * 0.25, `the rows end at ${at.y + at.height}px`);
      // No sideways scroll because of them.
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "nothing slides sideways");

      // The outline: every section, the one being read open to its subsections, the others folded.
      await press(bar);
      await outline.waitFor();
      const titles = () => outline.locator(".st-go .st-t").allInnerTexts();
      assert.deepEqual(await titles(), ["Introduction", "Background", "Widgets at Work", "Widgets at Home", "Method", "Findings", "References"]);
      assert.equal(await outline.locator('[aria-current="location"] .st-t').innerText(), "Widgets at Home");
      // Key passages: two in "2.2", and the section counts its own and its subsections' (1 + 1 + 2).
      const count = (name) => outline.locator(".st-go", { hasText: name }).first().locator(".st-count").innerText();
      assert.match(await count("Widgets at Home"), /^● 2/);
      assert.match(await count("Background"), /^● 4/);
      const box = await outline.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width + 1 && box.y + box.height <= height + 1, `the outline is inside the screen: ${JSON.stringify(box)}`);
      const go = await outline.locator(".st-go").first().boundingBox();
      assert.ok(go.height >= 38, "a finger-sized row");
      await shot("outline");

      // Folding and unfolding.
      await press(outline.getByRole("button", { name: "Fold 2 Background" }));
      assert.deepEqual(await titles(), ["Introduction", "Background", "Method", "Findings", "References"]);
      await press(outline.getByRole("button", { name: "Unfold all" }));
      assert.deepEqual(await titles(), ["Introduction", "Background", "Widgets at Work", "Widgets at Home", "Method", "Participants", "Findings", "References"]);
      await press(outline.getByRole("button", { name: "Fold all" }));
      assert.deepEqual(await titles(), ["Introduction", "Background", "Method", "Findings", "References"]);
      await shot("folded");

      // A jump: the outline closes, the heading is just under the rows, and the rows name it.
      await press(outline.getByRole("button", { name: "Unfold 3 Method" }));
      await press(outline.locator(".st-go", { hasText: "Participants" }));
      await outline.waitFor({ state: "detached" });
      await page.waitForFunction(() => [...document.querySelectorAll(".st-bar .st-t")].map((t) => t.textContent).join("|") === "Method|Participants");
      await page.waitForFunction(
        (sel) => {
          const h = [...document.querySelectorAll(sel)].find((el) => el.textContent.includes("3.1 Participants")).getBoundingClientRect();
          const b = document.querySelector(".st-bar").getBoundingClientRect();
          return h.top >= b.bottom - 1 && h.top < b.bottom + 40;
        },
        kind === "markdown" ? ".fr-h" : ".learn-text-h"
      );
      assert.ok(await heading("3.1 Participants").isVisible());

      // The last part cannot come up to the rows: a jump to it still names it, until the reader scrolls.
      await press(bar);
      await press(outline.locator(".st-go", { hasText: "References" }));
      await page.waitForFunction(() => [...document.querySelectorAll(".st-bar .st-t")].map((t) => t.textContent).join("|") === "References");

      // Escape closes the outline and nothing else (focus mode stays), and so does a press outside it.
      await press(bar);
      await outline.waitFor();
      await page.keyboard.press("Escape");
      await outline.waitFor({ state: "detached" });
      if (kind === "pdf") assert.ok(await page.getByRole("dialog", { name: /^Focus mode/ }).isVisible(), "focus mode is still open");
      await press(bar);
      await outline.waitFor();
      const text = await page.locator(kind === "markdown" ? ".fr-text" : ".learn-text").boundingBox();
      await (options.hasTouch ? page.touchscreen.tap(text.x + text.width / 2, height - 200) : page.mouse.click(text.x + text.width / 2, height - 200));
      await outline.waitFor({ state: "detached" });
      assert.deepEqual(errors, []);
      await page.close();
    });
  }

// The abstract, the full text and the figures stay a tap away however far the reading has gone, in the row
// that is pinned already, and the text is where it was left on coming back.
const TABLET = { viewport: { width: 820, height: 1180 }, hasTouch: true, isMobile: true };
const LONG_ABSTRACT = Array.from({ length: 60 }, (_, i) => `Claim ${i} of a long abstract about widgets.`).join(" ");
for (const [where, options] of [["a phone", PHONE], ["a tablet", TABLET], ["a desktop", DESK]])
  for (const kind of ["read", "pdf", "read-stored"]) {
    test(`on ${where}, deep in the ${kind} text the abstract and the figures are in reach, and going back keeps the place`, async () => {
      const { page, errors, heading, scrollPast, press, bar } = await openReader(options, kind, LONG_ABSTRACT);
      const shot = (name) => process.env.SMOKE_SHOTS && page.screenshot({ path: `${process.env.SMOKE_SHOTS}/hops-${kind}-${options.viewport.width}-${name}.png` });
      const { width, height } = options.viewport;
      /** The one way in view to a view of the work: its tab, or its copy in the pinned row. */
      const way = async (name) => {
        const all = page.locator(".proj-texttab, .proj-texthop").and(page.getByRole("button", { name, exact: true }));
        const seen = [];
        for (const b of await all.all()) {
          const box = await b.boundingBox();
          const top = box && (await b.evaluate((el) => {
            const r = el.getBoundingClientRect();
            return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
          }));
          if (top && box.x >= 0 && box.x + box.width <= width) seen.push(b);
        }
        assert.equal(seen.length, 1, `${name} is in view once, not ${seen.length} times`);
        return seen[0];
      };
      const settled = () => page.waitForTimeout(150);
      const topOf = () => heading("3 Method").evaluate((el) => el.getBoundingClientRect().top);

      await scrollPast("3 Method", 60);
      await bar.waitFor();
      await settled();
      await shot("text");
      const before = await topOf();
      assert.ok(before < height / 2);
      // No row of their own: with one section being read, one row is pinned (and a toolbar, where there is one).
      const rowBox = await bar.boundingBox();
      assert.ok(rowBox.height <= 34, `${rowBox.height}px`);
      if (kind === "read" && options.hasTouch) {
        const hop = await (await way("Abstract")).boundingBox();
        assert.ok(hop.y >= rowBox.y - 1 && hop.y + hop.height <= rowBox.y + rowBox.height + 1, "in the section's row");
        const title = await bar.locator(".st-t").first().evaluate((el) => {
          const r = document.createRange();
          r.selectNodeContents(el);
          return Math.min(r.getBoundingClientRect().right, el.getBoundingClientRect().right);
        });
        assert.ok(title < hop.x, "and not over its title");
      }

      await press(await way("Abstract"));
      const abstract = page.locator(".proj-abstract, .proj-focus-abstract").filter({ visible: true });
      await abstract.waitFor();
      await settled();
      await shot("abstract");
      const at = await abstract.boundingBox();
      assert.ok(at.y > 0 && at.y < height / 2, `the abstract is shown from its start: ${at.y}`);
      // At the end of a long abstract too.
      await abstract.evaluate((el) => el.scrollIntoView({ block: "end" }));
      await settled();
      await shot("abstract-end");
      await press(await way("Full text"));
      await heading("3 Method").waitFor();
      await settled();
      assert.ok(Math.abs((await topOf()) - before) < 3, `back from the abstract: from ${before} to ${await topOf()}`);

      if (kind !== "read-stored") {
        await press(await way("Figures and tables"));
        await page.getByText("No figures or tables were found").waitFor();
        await settled();
        await press(await way("Abstract"));
        await abstract.waitFor();
        await press(await way("Full text"));
        await heading("3 Method").waitFor();
        await settled();
        assert.ok(Math.abs((await topOf()) - before) < 40, `back from the figures: from ${before} to ${await topOf()}`);
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "nothing slides sideways");
      assert.deepEqual(errors, []);
      await page.close();
    });
  }

test("the way to the abstract and the figures is never over the section's title, on the first page too", async () => {
  const { page, scrollPast, bar } = await openReader(PHONE, "read", LONG_ABSTRACT);
  await scrollPast("1 Introduction", 60);
  await bar.waitFor();
  await page.locator(".proj-texthop", { hasText: "Figures" }).waitFor();
  await page.waitForTimeout(150);
  assert.match(await page.locator(".learn-pdf-page").innerText(), /1 \/ \d/);
  const chevron = await bar.locator(".st-chev").boundingBox();
  const hop = await page.locator(".proj-texthop", { hasText: "Abstract" }).boundingBox();
  assert.ok(chevron.x + chevron.width <= hop.x, `the arrow ends at ${chevron.x + chevron.width}, the links start at ${hop.x}`);
  await page.close();
});

test("turning a tablet while the abstract is shown keeps the place in the text behind it", async () => {
  const { page, heading, scrollPast, press } = await openReader(TABLET, "read", LONG_ABSTRACT);
  await scrollPast("3 Method", 60);
  const number = page.locator(".learn-pdf-page [role=status]");
  await page.waitForTimeout(150);
  const before = await number.innerText();
  await press(page.locator(".proj-texthop", { hasText: "Abstract" }));
  await page.locator(".proj-abstract").filter({ visible: true }).waitFor();
  await page.setViewportSize({ width: 1180, height: 820 });
  await page.waitForTimeout(200);
  await press(page.locator(".proj-texttab", { hasText: "Full text" }));
  await heading("3 Method").waitFor();
  await page.waitForTimeout(300);
  assert.equal(await number.innerText(), before);
  const { y } = await heading("3 Method").boundingBox();
  assert.ok(y > -200 && y < 600, `the heading is at ${y}`);
  await page.close();
});

test("what is open over the text closes on going to the abstract", async () => {
  // The colours for selected words, on a phone.
  const phone = await openReader(PHONE, "read", LONG_ABSTRACT);
  await phone.scrollPast("3 Method", 60);
  await phone.heading("3.1 Participants").evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el.previousElementSibling);
    getSelection().addRange(range);
  });
  const colours = phone.page.getByRole("dialog", { name: "Highlight the selection" });
  await colours.waitFor();
  await phone.press(phone.page.locator(".proj-texthop", { hasText: "Abstract" }));
  await colours.waitFor({ state: "detached" });
  await phone.page.close();
  // A passage's pop-up, in focus mode, where f goes to the abstract and Escape then leaves.
  for (const kind of ["pdf", "read-stored"]) {
    const { page, press } = await openReader(DESK, kind, LONG_ABSTRACT);
    const focus = page.getByRole("dialog", { name: /^Focus mode/ });
    if (kind === "read-stored") {
      await page.keyboard.press("f");
      await focus.waitFor();
      await page.keyboard.press("f");
    }
    await press(focus.locator(kind === "pdf" ? ".learn-text .learn-key" : ".fr-text mark.fr-hl").first());
    const pop = page.locator(".learn-passage-pop, .fr-pop");
    await pop.waitFor();
    await page.keyboard.press("f");
    await focus.locator(".proj-focus-abstract").filter({ visible: true }).waitFor();
    await pop.waitFor({ state: "detached" });
    await page.keyboard.press("Escape");
    await focus.waitFor({ state: "detached" });
    await page.close();
  }
});

// The scrub handle: it comes up at the right edge while the text scrolls, fades when that stops, and
// dragged takes the text with it, naming the sections and the one it is at.

/** A finger (real touches, so that the page would scroll if the handle let it) or the mouse, by the options. */
async function pointer(page, options) {
  // The handle moves in the frame after the pointer does, and what follows the scrolling in the ones after that.
  const drawn = () => page.evaluate(() => new Promise((done) => {
    let n = 4;
    const next = () => (n-- ? requestAnimationFrame(next) : done());
    next();
  }));
  if (!options.hasTouch) return { down: async (x, y) => (await page.mouse.move(x, y), page.mouse.down()), move: async (x, y) => (await page.mouse.move(x, y, { steps: 6 }), drawn()), up: () => page.mouse.up() };
  const cdp = await page.context().newCDPSession(page);
  const send = (type, touchPoints) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
  let at;
  return {
    down: (x, y) => send("touchStart", [(at = { x, y })]),
    move: async (x, y) => {
      const from = at;
      for (let i = 1; i <= 6; i++) await send("touchMove", [(at = { x: from.x + ((x - from.x) * i) / 6, y: from.y + ((y - from.y) * i) / 6 })]);
      await drawn();
    },
    up: () => send("touchEnd", []),
  };
}
const middle = (b) => [b.x + b.width / 2, b.y + b.height / 2];
const handleShown = (page) => page.waitForFunction(() => {
  const el = document.querySelector(".sh.is-on");
  return !!el && getComputedStyle(el).opacity === "1";
});
const handleGone = (page) => page.waitForFunction(() => getComputedStyle(document.querySelector(".sh")).visibility === "hidden");
const handleHit = (page) => page.evaluate(() => {
  const r = document.querySelector(".sh-grip").getBoundingClientRect();
  return !!document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest(".sh");
});

for (const [where, options] of [["a phone", PHONE], ["a tablet", TABLET], ["a desktop", DESK]])
  for (const kind of ["read", "pdf", "read-stored", "markdown"]) {
    test(`on ${where}, a handle comes up while the ${kind} text scrolls, and dragging it goes through the paper`, async () => {
      const { page, errors, heading, scrollPast, bar } = await openReader(options, kind);
      const shot = (name) => process.env.SMOKE_SHOTS && page.screenshot({ path: `${process.env.SMOKE_SHOTS}/scrub-${kind}-${options.viewport.width}-${name}.png` });
      const { width, height } = options.viewport;
      const grip = page.locator(".sh-grip");

      await handleGone(page);
      await scrollPast("2 Background", 40);
      await handleShown(page);
      await shot("shown");
      const box = await grip.boundingBox();
      assert.ok(box.width >= 40 && box.height >= 44, "finger-sized");
      // At the right of the pane that scrolls (the notes may be beside it or under it), clear of its scroll bar.
      const pane = await heading("2 Background").evaluate((el) => {
        let p = el;
        while (!/auto|scroll/.test(getComputedStyle(p).overflowY)) p = p.parentElement;
        const r = p.getBoundingClientRect();
        return { right: r.left + p.clientLeft + p.clientWidth, bottom: r.top + p.clientTop + p.clientHeight };
      });
      const clear = pane.right - (box.x + box.width);
      assert.ok(clear >= 8 && clear <= 16 && box.x + box.width <= width - 8, `at the right, clear of the edge: ${clear}`);
      const row = await bar.boundingBox();
      assert.ok(box.y >= row.y + row.height, "under the section's row");
      // Left alone it fades, and is then in the way of nothing.
      await handleGone(page);
      assert.equal(await handleHit(page), false, "nothing to touch once it has faded");

      await scrollPast("2 Background", 60);
      await handleShown(page);
      const hand = await pointer(page, options);
      const [x, y] = middle(await grip.boundingBox());
      await hand.down(x, y);
      await hand.move(x, y + 30);
      const bubble = page.locator(".sh-bubble");
      await bubble.waitFor();
      const names = page.locator(".sh-name");
      assert.deepEqual(await names.allInnerTexts(), ["1 Introduction", "2 Background", "3 Method", "4 Findings", "References"]);
      const tops = await names.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().top));
      assert.ok(tops.every((t, i) => !i || t - tops[i - 1] >= 24), `no name is over another: ${tops}`);

      // To the name of a section: the handle is where the finger is, and the text, the bubble and the row are at that section.
      const method = names.filter({ hasText: "3 Method" });
      const to = middle(await method.boundingBox())[1] + 3;
      await hand.move(x, to);
      await page.waitForFunction(() => document.querySelector(".sh-bubble b")?.textContent === "3 Method");
      assert.ok(Math.abs(middle(await grip.boundingBox())[1] - to) < 3, "the handle stays under the finger");
      if (kind !== "markdown" && kind !== "read-stored") assert.match(await bubble.locator("em").innerText(), /^Page \d+ of \d+$/);
      assert.equal(await bar.locator(".st-t").first().innerText(), "Method");
      const at = await heading("3 Method").boundingBox();
      assert.ok(at.y > 0 && at.y < height / 2, `the section is at the top of the text: ${at.y}`);
      const said = await bubble.boundingBox();
      assert.ok(said.x >= 0 && said.x + said.width <= x - 20, "what it says is beside the finger, on the screen");
      await shot("dragging");

      // Past the end of its track it is at the paper's last part, and past the top at its start.
      await hand.move(x, height - 2);
      await page.waitForFunction(() => document.querySelector(".sh-bubble b")?.textContent === "References");
      await shot("end");
      const end = await page.locator(kind === "pdf" || kind === "read" ? ".learn-text" : ".fr-text").evaluate((el) => el.getBoundingClientRect().bottom);
      assert.ok(Math.abs(end - pane.bottom) < 60, `the text's end is at the bottom of its pane: ${end}, ${pane.bottom}`);
      await hand.move(x, 2);
      await page.waitForFunction(() => document.querySelector(".sh-bubble b")?.textContent === "Start");
      assert.ok(await heading("1 Introduction").isVisible());
      await hand.move(x, to);
      await page.waitForFunction(() => document.querySelector(".sh-bubble b")?.textContent === "3 Method");

      // Let go: the place stays, the names go, and then the handle.
      await hand.up();
      await bubble.waitFor({ state: "detached" });
      const left = (await heading("3 Method").boundingBox()).y;
      await handleGone(page);
      assert.ok(Math.abs((await heading("3 Method").boundingBox()).y - left) < 2, "the text stays where it was let go");
      assert.equal(await page.evaluate(() => String(getSelection())), "", "no words were selected");
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "nothing slides sideways");
      assert.deepEqual(errors, []);
      await page.close();
    });
  }

test("the scrub handle keeps out of the way of selected words, a tap and the open outline", async () => {
  const { page, heading, scrollPast, press, bar, outline } = await openReader(PHONE, "read");
  const grip = page.locator(".sh-grip");
  // A tap on it, which was meant for the words under it, sends it away and moves nothing.
  await scrollPast("3 Method", 60);
  await handleShown(page);
  const before = (await heading("3 Method").boundingBox()).y;
  await page.touchscreen.tap(...middle(await grip.boundingBox()));
  await page.waitForFunction(() => !document.querySelector(".sh.is-on"));
  await handleGone(page);
  assert.equal(await handleHit(page), false);
  assert.ok(Math.abs((await heading("3 Method").boundingBox()).y - before) < 1);
  // The outline is over the text: the handle is not over the outline.
  await scrollPast("3 Method", 70);
  await handleShown(page);
  await press(bar);
  await outline.waitFor();
  await handleGone(page);
  await page.keyboard.press("Escape");
  // While words are selected, moving on through the text does not bring it up over the selection's handles.
  await scrollPast("3 Method", 80);
  await handleShown(page);
  await heading("3.1 Participants").evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el.previousElementSibling);
    getSelection().addRange(range);
  });
  await page.waitForFunction(() => !document.querySelector(".sh.is-on"));
  await scrollPast("3 Method", 120);
  await page.waitForTimeout(150);
  assert.equal(await page.locator(".sh.is-on").count(), 0, "not while words are selected");
  await page.evaluate(() => getSelection().removeAllRanges());
  await scrollPast("3 Method", 160);
  await handleShown(page);
  await page.close();
});

test("dragging the handle with a mouse ends the search for the highlight the text was opened at", async () => {
  const { page, scrollPast } = await openReader(DESK, "markdown");
  await page.goto(`${BASE}/?tab=paper&paper=smoke-paper-one&reader=1&mark=not-drawn-yet`);
  await page.locator(".fr-h", { hasText: "References" }).waitFor();
  const looking = page.locator(".reveal-status", { hasText: "Finding the passage" });
  await looking.waitFor();
  await scrollPast("2 Background", 40);
  await handleShown(page);
  const hand = await pointer(page, DESK);
  const [x, y] = middle(await page.locator(".sh-grip").boundingBox());
  await hand.down(x, y);
  await hand.move(x, y + 120);
  await hand.up();
  // Otherwise it goes on for half a minute, and would take the reader back.
  await looking.waitFor({ state: "detached", timeout: 3000 });
  await page.close();
});
