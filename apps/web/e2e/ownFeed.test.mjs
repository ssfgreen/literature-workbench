// The Feed view's first tab, made of the owner's own highlights and notes, in the built app with every
// /api route answered from made-up data, on a phone and on a desktop: it is what Feed opens on, each card
// is laid out by the length of its words, says why it is there, can be answered and taken back, leads to
// its passage, and is where it was on the way back.
//
//   npm run build && node --test apps/web/e2e/ownFeed.test.mjs
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test, before, after } from "node:test";
import { chromium } from "playwright";
import { CANDIDATE_PAYLOAD, CORE_PAYLOAD, VIEWER_CONFIG } from "./fixtures.mjs";

const PORT = Number(process.env.OWN_FEED_PORT || 4369);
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

const pad = (n) => String(n).padStart(2, "0");
const daysAgo = (n) => {
  const d = new Date(Date.now() - n * 86400000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const GAP = "a gap that nobody has looked at";
const ABSTRACT = `Teachers plan with tools. This abstract names ${GAP}. ${"It goes on about other things for a while. ".repeat(20)}`;
const DEEP = "Paragraph 9 of page 2 says something that fills most";
const ZOTERO = "Every register left out the ringers of that cold winter entirely";
const STORED = [1, 2, 3].map((p) => `<!-- page ${p} -->\n\n${Array.from({ length: 12 }, (_, i) => p === 3 && i === 7 ? `So it was. ${ZOTERO}, or would not.` : `Paragraph ${i} of page ${p} says something that fills most of one line in the paper, and then goes on for another line.`).join("\n\n")}`).join("\n\n");
const LONG = "Sorting invented gadgets by hand took the longest of all the tasks that were set, and nobody who tried it a second time was any quicker than before. ".repeat(4).trim();
const mark = (ref, more) => ({ kind: "text", ref, paper_id: "smoke-paper-one", quote: "", comment: null, colour: "yellow", page: 2, when: daysAgo(3), made: daysAgo(3), ...more });
const HIGHLIGHTS = [
  mark("gap", { kind: "abstract", quote: GAP, colour: "purple", page: null, comment: "Same gap as mine" }),
  mark("mdeep1", { quote: DEEP, colour: "green" }),
  mark("ATT1/KEY1", { kind: "zotero", quote: ZOTERO, page: 3, paper_id: "smoke-paper-two", comment: "From Zotero, with a remark on it" }),
  mark("term", { paper_id: "p3", quote: "Borrowed forgetting", colour: "orange" }),
  mark("plain", { paper_id: "p3", quote: "Those who kept the widget in view did as well as those who did not, which the authors put down to habit and to the time of day alone." }),
  mark("margin", { paper_id: "p4", quote: "Half the group set the lantern aside before the bell, and the other half carried it to the harbour, where it was counted again by someone else.", comment: "Small sample" }),
  mark("thought", { paper_id: "p4", quote: "Compasses drifted", comment: "This is the same drift as in my second study, and I should say so early on, before the reader gets to the table with the results in it.", colour: "red" }),
  mark("long", { paper_id: "p5", quote: LONG }),
  // Seen twice before, long enough ago: back, with the comment to recall.
  mark("back", { paper_id: "p5", quote: "Quartz clocks were read more often than sundials by every group but one", comment: "Use for habit", made: daysAgo(90) }),
];
const NOTE = "## Use to me\n- Compare [their rota](https://example.org/x) with mine\n- Ask about the second term";

async function open(options, { events = [["text:back", "seen", daysAgo(60)], ["text:back", "seen", daysAgo(40)]], highlights = HIGHLIGHTS, post = 200, refuse = null, prompts = [] } = {}) {
  const page = await browser.newPage(options);
  page.setDefaultTimeout(8000);
  const db = { add: [], remove: [] };
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.addInitScript(() => {
    if (!sessionStorage.getItem("began")) localStorage.setItem("lit_project_nav_v1", JSON.stringify({ project: "smoke-project", view: "feed", sideClosed: true }));
    sessionStorage.setItem("began", "1");
  });
  const graph = { ...CORE_PAYLOAD, nodes: CORE_PAYLOAD.nodes.map((n) => ({ ...n, abstract: ABSTRACT, doi: `10.5555/${n.id}` })) };
  const project = { id: "smoke-project", title: "Smoke project", file: "smoke-project.json", reading_list_tag: "smoke", works: 5 };
  const entry = (id, title, more = {}) => ({ id, theme: "t1", priority: "full", order: 1, source_tag: "in_library", citation: title, authors: "Example, A.", year: 2021, title, notes: [], ...more });
  const seed = {
    schema: 1, id: project.id, title: project.title, reading_list_tag: "smoke", source: { title: "A list", pasted: "2026-01-01" },
    brief: "", reading_order: "", tag_legend: "", caveat: "", changes: [], verification: { intro: [], rows: [], truncated: false },
    themes: [{ id: "t1", code: "T1", title: "A theme", summary: "", priority_notes: {} }],
    entries: [
      entry("smoke-entry", "Smoke Test Paper One", { doi: "10.5555/smoke-paper-one", priority: "key" }),
      entry("smoke-entry-two", "Smoke Test Paper Two", { doi: "10.5555/smoke-paper-two", order: 2 }),
      ...[3, 4, 5].map((n) => entry(`p${n}`, `Invented Work ${n}`, { order: n })),
    ],
  };
  await page.route("**/api/**", (route) => {
    const request = route.request();
    const { pathname, searchParams: q } = new URL(request.url());
    const body = request.method() === "POST" ? request.postDataJSON() : null;
    const json = (b, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(b) });
    switch (pathname) {
      case "/api/graph":
        return json(q.get("tier") === "candidates" ? CANDIDATE_PAYLOAD : graph);
      case "/api/config":
        return json({ ok: true, configured: true, config: VIEWER_CONFIG });
      case "/api/projects":
        return json(q.has("index") ? { ok: true, configured: true, projects: [project] } : q.has("seed") ? seed : { ok: true, configured: true, rows: [{ entry_id: "smoke-entry-two", priority: null, status: null, position: null, notes: NOTE, updated_at: `${daysAgo(1)}T10:00:00Z` }] });
      case "/api/reading-list":
        return json({ ok: true, items: [] });
      case "/api/own-feed":
        if (!body) return json({ ok: true, configured: true, highlights, events });
        if (refuse && body.add.some((e) => refuse(e))) return json({ ok: false, error: "Bad event." }, 400);
        if (post === 200) {
          db.add.push(...body.add);
          db.remove.push(...body.remove);
        }
        return json({ ok: post === 200, configured: true }, post);
      case "/api/memory":
        return json({ ok: true, configured: true, passcodeRequired: false, prompts, stats: {} });
      case "/api/abstract-highlights":
        return json({ ok: true, configured: true, passcodeRequired: false, rows: [{ id: "gap", paper_id: "smoke-paper-one", start: ABSTRACT.indexOf(GAP), end: ABSTRACT.indexOf(GAP) + GAP.length, quote: GAP, colour: "purple", comment: "Same gap as mine", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" }] });
      case "/api/paper-marks": {
        const work = body?.work ?? q.get("work");
        return json({ ok: true, configured: true, work, marks: work === "smoke-paper-one" ? [{ id: "mdeep1", page: 2, quote: DEEP, color: "green", comment: "" }] : [] });
      }
      case "/api/focus-reading": {
        const item = { seq: 0, start: STORED.indexOf(DEEP), end: STORED.indexOf(DEEP) + 20, colour: "yellow", quote: DEEP.slice(0, 20), why: "A claim.", page: 2 };
        return json(q.get("paper_id") ? { ok: true, text: { format_version: 1, sha256: "feed", chars: STORED.length, pages: 3, body: STORED }, highlights: { model: "a test model", coverage: 0.1, stale: false, items: [item] } } : { ok: true, papers: ["smoke-paper-one", "smoke-paper-two"].map((paper_id) => ({ paper_id, chars: STORED.length, pages: 3, kept: 1, coverage: 0.1 })) });
      }
    }
    return json({ ok: false, error: "Not configured in this test." }, 503);
  });
  await page.goto(`${BASE}/?tab=reading`);
  await page.locator(".of-card").first().waitFor();
  return { page, db, errors, card: (words) => page.locator(".of-card", { hasText: words }) };
}
const shot = async (page, name) => process.env.SMOKE_SHOTS && page.screenshot({ path: `${process.env.SMOKE_SHOTS}/${name}.png`, fullPage: true });
const until = async (test, what) => {
  for (let i = 0; i < 60; i++) {
    if (await test()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail(`Not in time: ${what}`);
};

for (const [name, options] of [["phone", PHONE], ["desktop", DESK]]) {
  const press = (locator) => (name === "phone" ? locator.tap() : locator.click());

  test(`${name}: Feed opens on the owner's own, laid out by length, each with its type, paper and reason`, async () => {
    const { page, errors } = await open(options);
    await shot(page, `own-feed-${name}`);
    assert.equal(await page.getByRole("button", { name: "My highlights" }).getAttribute("aria-pressed"), "true");
    const cards = await page.locator(".of-card").evaluateAll((all) => all.map((c) => [c.dataset.layout, c.textContent, c.querySelector(".of-why").textContent]));
    assert.equal(cards.length, HIGHLIGHTS.length + 1, "each once, and the note");
    for (const [words, layout, type, paper] of [
      ["a gap that nobody", "term", "Framing", "Smoke Test Paper One"],
      [DEEP, "pull", "Use", "p. 2"],
      ["Borrowed forgetting", "term", "Concept", "Invented Work 3"],
      ["Those who kept", "plain", "Claim", "Example 2021"],
      ["Half the group", "margin", "Claim", "Small sample"],
      ["From Zotero", "reply", "Claim", "p. 3"],
      ["Compasses drifted", "thought", "Doubt", "same drift"],
      ["Sorting invented", "passage", "Claim", "Read it all"],
      ["Quartz clocks", "asking", "Claim", "What did you make of this?"],
      ["Compare their rota", "note", "Your note", "Use to me"],
    ]) {
      const card = cards.find(([, text]) => text.includes(words));
      assert.ok(card, words);
      assert.equal(card[0], layout, words);
      assert.ok(card[1].includes(type) && card[1].includes(paper), card[1]);
      assert.match(card[2], /^(New|Not shown before|Back after)\b.+\./);
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, "nothing runs off the side");
    await press(page.locator(".of-passage").getByRole("button", { name: "Read it all" }));
    assert.ok((await page.locator(".of-passage .of-quote").innerText()).includes(LONG));
    assert.deepEqual(errors, []);
    await page.close();
  });

  test(`${name}: a passage opens from its card, in the abstract, the full text and where Zotero has it, and Back is the same place`, async () => {
    const { page, db, card, errors } = await open(options);
    for (const [words, lit] of [[GAP, () => document.querySelector("mark.ah-mark.mark-arrived")?.getBoundingClientRect()], [DEEP, () => document.querySelector("mark.own-mark.mark-arrived")?.getBoundingClientRect()], [ZOTERO, () => [...(CSS.highlights.get("passage-arrived") ?? [])][0]?.getClientRects()[0]]]) {
      const from = card(words);
      await from.scrollIntoViewIfNeeded();
      await page.waitForTimeout(150);
      const was = (await from.boundingBox()).y;
      await press(from.locator(".of-source"));
      await until(async () => {
        const at = await page.evaluate(`(${lit})()?.top ?? null`);
        return at !== null && at > 40 && at < options.viewport.height - 20;
      }, `the passage "${words}" lit on the screen`);
      await page.goBack();
      await from.waitFor();
      await until(async () => Math.abs((await from.boundingBox()).y - was) < 4, `"${words}" where it was`);
    }
    await until(() => db.add.filter((e) => e.kind === "open").length === 3, "each opening is kept");
    assert.deepEqual(errors, []);
    await page.close();
  });

  test(`${name}: what is seen and answered is kept, and can be taken back`, async () => {
    const { page, db, card, errors } = await open(options);
    await until(() => db.add.some((e) => e.kind === "seen" && e.day === daysAgo(0)), "the first card counts as seen");
    const one = card("Those who kept");
    const act = (name) => one.getByRole("button", { name });
    await press(act("More like this"));
    await press(act("Less like this"));
    assert.deepEqual([await act("More like this").getAttribute("aria-pressed"), await act("Less like this").getAttribute("aria-pressed")], ["false", "true"]);
    await until(() => db.add.some((e) => e.item === "text:plain" && e.kind === "less"), "the answer");

    await press(one.locator(".of-why"));
    assert.match(await one.locator(".of-working").innerText(), /Importance[\s\S]+Timing[\s\S]+Novelty[\s\S]+Score \d+ of 100/);

    const count = await page.locator(".of-card").count();
    await press(act("Hide from the feed"));
    assert.equal(await page.locator(".of-card").count(), count - 1);
    await press(page.locator(".of-hidden").getByRole("button", { name: "Undo" }));
    await one.waitFor();
    await until(() => db.remove.some((e) => e.item === "text:plain" && e.kind === "hide"), "the hiding is taken back");
    assert.deepEqual(errors, []);
    await page.close();
  });

  test(`${name}: a card that is back asks for the comment first, until that is switched off`, async () => {
    const { page, db, card, errors } = await open(options);
    const back = card("Quartz clocks");
    assert.match(await back.locator(".of-why").innerText(), /^Back after 6 weeks, third time\./);
    assert.equal(await back.getByText("Use for habit").count(), 0);
    await press(back.getByRole("button", { name: /What did you make of this/ }));
    await back.getByText("Use for habit").waitFor();
    await press(back.getByRole("button", { name: "Had forgotten" }));
    await until(() => db.add.some((e) => e.item === "text:back" && e.kind === "forgot"), "what was forgotten");

    await press(page.getByRole("button", { name: "How these are chosen" }));
    await press(page.getByRole("checkbox", { name: /Hide my comment/ }));
    await page.reload();
    await card("Use for habit").waitFor();
    assert.deepEqual(errors, []);
    await page.close();
  });
}

test("two papers on one thing share a card; the idea cards are one tap away, and the day ends", async () => {
  const alike = ["p3", "p4"].map((paper_id, i) => mark(`pair${i}`, { paper_id, quote: `Gadgets lowered recall among teachers ${["in autumn", "by spring"][i]}` }));
  const { page, errors } = await open(PHONE, { highlights: [...HIGHLIGHTS.slice(0, 2), ...alike] });
  assert.equal(await page.locator('.of-card[data-layout="pair"] .of-source').count(), 2);
  await page.getByText("That is today's set. You are done unless you want more.").waitFor();
  await page.getByRole("button", { name: "Show 10 more" }).tap();
  await page.getByText("That is everything for today.").waitFor();
  await page.getByRole("button", { name: "Idea cards" }).tap();
  await page.locator(".of-card").first().waitFor({ state: "detached" });
  await page.getByRole("button", { name: "My highlights" }).tap();
  await page.locator(".of-card").first().waitFor();
  assert.deepEqual(errors, []);
  await page.close();
});

test("an answer the database refuses stays in the browser and is sent the next time", async () => {
  const { page, errors } = await open(PHONE, { post: 401 });
  await page.getByText("Enter the sync passcode so the feed remembers").waitFor();
  assert.match(await page.evaluate(() => localStorage.getItem("lit_own_feed_v1")), /"ops":\[\{"op":"add"/);
  assert.deepEqual(errors, []);
  await page.close();
});

test("one answer the database will not take does not hold up the others", async () => {
  const { page, db, card, errors } = await open(PHONE, { refuse: (e) => e.item === "text:plain" && e.kind === "more" });
  await card("Those who kept").getByRole("button", { name: "More like this" }).tap();
  await card("Half the group").getByRole("button", { name: "More like this" }).tap();
  await until(() => db.add.some((e) => e.item === "text:margin" && e.kind === "more"), "the other answer");
  await until(() => page.evaluate(() => JSON.parse(localStorage.getItem("lit_own_feed_v1")).ops.length === 0), "nothing is left over");
  assert.deepEqual(errors, []);
  await page.close();
});

test("a highlight whose Memory prompt is due stays away, until that is switched off", async () => {
  const prompt = { id: "prompt-plain-1", paper_id: "p3", paper_label: "Example 2021", paper_title: "Invented Work 3", question: "What did they put it down to?", answer: "Habit.", source_kind: "text", source_ref: "plain", quote: null, page: 2, at_offset: null, state: "active", origin: "owner", level: 0, due_on: daysAgo(-1), anchor_on: daysAgo(0), reviews: 0, lapses: 0, created_at: `${daysAgo(5)}T08:00:00Z`, updated_at: `${daysAgo(0)}T08:00:00Z` };
  const { page, card, errors } = await open(PHONE, { prompts: [prompt] });
  assert.equal(await card("Those who kept").count(), 0);
  assert.equal(await card("Half the group").count(), 1);
  await page.getByRole("button", { name: "How these are chosen" }).tap();
  await page.getByRole("checkbox", { name: /before its Memory prompt is due/ }).tap();
  await card("Those who kept").waitFor();
  assert.deepEqual(errors, []);
  await page.close();
});
