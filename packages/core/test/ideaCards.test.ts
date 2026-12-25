import { test } from "node:test";
import assert from "node:assert/strict";
import {
  IDEA_CARD_LIMITS,
  IDEA_CARD_SCHEMA_VERSION,
  IDEA_WEIGHTS,
  anchorIdeaCards,
  mergeSeqHigh,
  effectiveRing,
  parseIdeaCardsFile,
  parseIdeaCardsInput,
  reanchorIdeaCards,
  type IdeaCardInput,
  type IdeaCardsFile,
} from "../src/ideaCards.ts";

// Invented text throughout: no real paper.

const TEXT = `<!-- page 1 -->

# Remembering With Gadgets

People often keep reminders on small gadgets instead of in their heads. We define gadget reliance as the share of reminders stored outside memory.
Our first result is that gadget reliance grows when the list is long.

<!-- figure p.1 | table | PDF text layer -->
**[Figure content, p. 1 (table, PDF text layer)]**

Group A stored nine of ten reminders on the gadget in every session.

<!-- page 2 -->

Checking a stored reminder took longer than recalling it, so relying on the gad-
get was not always the faster choice. Forty volunteers took part in two sessions.
`;
const ABSTRACT = "We study how people use small gadgets to remember. Reliance on the gadget grows with the length of the list.";
const texts = { gadgets2024: { text: TEXT, sha256: "sha-one" } };
const abstracts = { gadgets2024: ABSTRACT, absonly2023: "An invented abstract about lists and how long they take to check." };

const VOCAB = [
  { id: "reliance", label: "gadget reliance" },
  { id: "checking-cost", label: "checking cost" },
];
const card = (quote: string, extra: Partial<IdeaCardInput> = {}): IdeaCardInput => ({
  paper_id: "gadgets2024",
  quote,
  idea: "Says what the passage says.",
  keywords: ["reliance"],
  weight: "support",
  ...extra,
});
const input = (cards: unknown[], extra: Record<string, unknown> = {}) => ({ schema_version: 1, vocabulary: VOCAB, cards, ...extra });

test("constants", () => {
  assert.equal(IDEA_CARD_SCHEMA_VERSION, 1);
  assert.deepEqual([...IDEA_WEIGHTS], ["key", "support", "background"]);
  assert.equal(IDEA_CARD_LIMITS.maxCardsPerPaper, 8);
  assert.equal(IDEA_CARD_LIMITS.maxVocabulary, 60);
});

test("parseIdeaCardsInput accepts a well formed input and ignores computed fields", () => {
  const r = parseIdeaCardsInput(
    input([{ ...card("x".repeat(30), { entry_id: "entry-1", source: "abstract" }), id: "gadgets2024.1", seq: 1, start: 3 }], { project_id: "example", model: "m" })
  );
  assert.ok(r.ok);
  assert.deepEqual(r.input.cards[0], { paper_id: "gadgets2024", entry_id: "entry-1", source: "abstract", quote: "x".repeat(30), idea: "Says what the passage says.", keywords: ["reliance"], weight: "support" });
  assert.equal(r.input.project_id, "example");
  assert.equal(r.input.model, "m");
});

test("parseIdeaCardsInput refuses bad shapes, limits, unknown keywords and repeated vocabulary ids", () => {
  const bad = (raw: unknown, re: RegExp) => {
    const r = parseIdeaCardsInput(raw);
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.error, re);
  };
  bad([], /JSON object/);
  bad({ schema_version: 2, vocabulary: [], cards: [] }, /schema_version/);
  bad(input([], { provenance: "human" }), /agent_draft/);
  bad({ schema_version: 1, vocabulary: [...VOCAB, VOCAB[0]], cards: [] }, /appears twice/);
  bad({ schema_version: 1, vocabulary: [{ id: "Bad Id", label: "x" }], cards: [] }, /vocabulary\[0\]\.id/);
  bad({ schema_version: 1, vocabulary: [{ id: "ok", label: "x".repeat(41) }], cards: [] }, /label/);
  bad({ schema_version: 1, vocabulary: Array.from({ length: 61 }, (_, i) => ({ id: `t${i}`, label: `t${i}` })), cards: [] }, /61 vocabulary terms/);
  bad(input([card("q", { keywords: ["nowhere"] })]), /"nowhere" is not in the vocabulary/);
  bad(input([card("q", { keywords: [] })]), /1 to 3/);
  bad(input([card("q", { idea: "x".repeat(161) })]), /idea must be 1 to 160/);
  bad(input([card("q", { idea: "  " })]), /idea/);
  bad(input([{ ...card("q"), weight: "vital" }]), /weight/);
  bad(input([{ ...card("q"), source: "notes" }]), /source/);
  bad(input([card("q", { paper_id: "Has Capitals" })]), /paper_id/);
  bad(input(Array.from({ length: 2001 }, () => card("q"))), /2001 cards/);
});

test("anchorIdeaCards stores exact slices, numbers a paper's cards in document order and puts abstract cards last", () => {
  const r = anchorIdeaCards(
    input([
      card("reliance on the gadget grows with the length of the list", { source: "abstract" }),
      card("so relying on the gadget was not always the faster choice", { keywords: ["checking-cost"], weight: "key" }),
      card("we define gadget reliance as the share of reminders stored outside memory.", { entry_id: "entry-7" }),
    ]) as never,
    texts,
    abstracts
  );
  assert.deepEqual(r.dropped, []);
  assert.deepEqual(r.cards.map((c) => [c.id, c.seq, c.source, c.page]), [
    ["gadgets2024.1", 1, "text", 1],
    ["gadgets2024.2", 2, "text", 2],
    ["gadgets2024.3", 3, "abstract", null],
  ]);
  const [a, b, c] = r.cards;
  assert.equal(a.quote, "We define gadget reliance as the share of reminders stored outside memory.");
  assert.equal(TEXT.slice(a.start!, a.end!), a.quote);
  assert.equal(a.entry_id, "entry-7");
  assert.equal(a.text_sha256, "sha-one");
  // The hyphenated line break is in the stored slice, because the slice is the source, not the model's quote.
  assert.equal(b.quote, "so relying on the gad-\nget was not always the faster choice");
  assert.equal(b.weight, "key");
  assert.equal(b.entry_id, null);
  assert.equal(c.quote, "Reliance on the gadget grows with the length of the list");
  assert.deepEqual([c.start, c.end, c.page, c.text_sha256], [null, null, null, null]);
});

test("anchorIdeaCards drops what it cannot verify, with a reason for each", () => {
  const long = `${"word ".repeat(260)}end of the long invented passage.`;
  const r = anchorIdeaCards(
    input([
      card("Our first result is that gadget reliance grows when the list is long."),
      card("A sentence the model made up and that is nowhere in the paper."),
      card("too short"),
      card("Group A stored nine of ten reminders on the gadget in every session."),
      card("OUR FIRST RESULT is that gadget reliance grows when the list is long."),
      card("first result is that gadget reliance grows"),
      card("An invented abstract about lists and how long they take to check.", { paper_id: "absonly2023" }),
      card("An invented abstract about lists and how long they take to check.", { paper_id: "absonly2023", source: "abstract" }),
      card("Reliance on the gadget grows with the length of the list.", { paper_id: "unknown2020", source: "abstract" }),
      card(long, { paper_id: "long2022" }),
    ]) as never,
    { ...texts, long2022: { text: `Opening line.\n\n${long}\n`, sha256: "sha-long" } },
    abstracts
  );
  assert.deepEqual(r.cards.map((c) => c.id), ["gadgets2024.1", "absonly2023.1"]);
  assert.deepEqual(r.dropped.map((d) => [d.index, d.paper_id, d.reason]), [
    [1, "gadgets2024", "not_found"],
    [2, "gadgets2024", "too_short"],
    [3, "gadgets2024", "in_figure"],
    [4, "gadgets2024", "duplicate"],
    [5, "gadgets2024", "duplicate"],
    [6, "absonly2023", "no_text"],
    [8, "unknown2020", "no_text"],
    [9, "long2022", "too_long"],
  ]);
  assert.ok(r.dropped.every((d) => d.quote.length <= 80));
});

test("anchorIdeaCards keeps at most eight cards for one paper", () => {
  const sentences = Array.from({ length: 10 }, (_, i) => `Invented finding number ${i} is stated here in full.`);
  const r = anchorIdeaCards(input(sentences.map((s) => card(s, { paper_id: "many2021" }))) as never, { many2021: { text: sentences.join("\n\n"), sha256: "s" } }, {});
  assert.equal(r.cards.length, 8);
  assert.deepEqual(r.dropped.map((d) => [d.index, d.reason]), [[8, "too_many"], [9, "too_many"]]);
  assert.deepEqual(r.cards.map((c) => c.seq), [1, 2, 3, 4, 5, 6, 7, 8]);
});

test("anchorIdeaCards accepts Maps, and a repeated sentence anchors at its second place", () => {
  const text = "The same invented sentence stands here twice.\n\nBetween them.\n\nThe same invented sentence stands here twice.\n";
  const q = "The same invented sentence stands here twice.";
  const r = anchorIdeaCards(input([card(q, { paper_id: "twice2020" }), card(q, { paper_id: "twice2020" })]) as never, new Map([["twice2020", { text, sha256: "s" }]]), new Map());
  assert.deepEqual(r.cards.map((c) => c.start), [0, text.lastIndexOf(q)]);
  assert.deepEqual(r.dropped, []);
});

test("with prior cards, a card on the same passage keeps its id and a new card never takes a used one", () => {
  const first = anchorIdeaCards(
    input([card("Forty volunteers took part in two sessions."), card("Our first result is that gadget reliance grows when the list is long.")]) as never,
    texts,
    abstracts
  );
  assert.deepEqual(first.cards.map((c) => [c.id, c.quote.slice(0, 5)]), [["gadgets2024.1", "Our f"], ["gadgets2024.2", "Forty"]]);
  // The replacement leaves out card 1 and adds an earlier passage: "Forty volunteers" stays card 2.
  const second = anchorIdeaCards(
    input([card("People often keep reminders on small gadgets instead of in their heads."), card("forty volunteers took part in two sessions.")]) as never,
    texts,
    abstracts,
    first.cards
  );
  assert.deepEqual(second.cards.map((c) => [c.id, c.quote.slice(0, 5)]), [["gadgets2024.3", "Peopl"], ["gadgets2024.2", "Forty"]]);
});

test("reanchorIdeaCards keeps verified cards, moves cards on a changed text, drops lost quotes and lists what it cannot check", () => {
  const stored = anchorIdeaCards(
    input([
      card("Our first result is that gadget reliance grows when the list is long."),
      card("Forty volunteers took part in two sessions."),
      card("Reliance on the gadget grows with the length of the list.", { source: "abstract" }),
      card("An invented abstract about lists and how long they take to check.", { paper_id: "absonly2023", source: "abstract" }),
    ]) as never,
    texts,
    abstracts
  ).cards;

  const same = reanchorIdeaCards(stored, texts, abstracts);
  assert.deepEqual(same.cards, stored);
  assert.deepEqual([same.changed, same.dropped.length, same.unverified.length], [0, 0, 0]);

  const changedText = TEXT.replace("# Remembering With Gadgets", "# Remembering With Gadgets\n\nAn added opening line.").replace("Our first result is", "Our main result is");
  const moved = reanchorIdeaCards(stored, { gadgets2024: { text: changedText, sha256: "sha-two" } }, { gadgets2024: ABSTRACT });
  assert.deepEqual(moved.dropped.map((d) => [d.index, d.reason]), [[0, "not_found"]]);
  assert.deepEqual(moved.cards.map((c) => c.id), ["gadgets2024.2", "gadgets2024.3", "absonly2023.1"]);
  const forty = moved.cards[0];
  assert.equal(changedText.slice(forty.start!, forty.end!), forty.quote);
  assert.equal(forty.text_sha256, "sha-two");
  assert.notEqual(forty.start, stored[1].start);
  assert.equal(moved.changed, 1);
  // absonly2023 has no abstract in this call: kept as stored, and reported.
  assert.deepEqual(moved.unverified, ["absonly2023.1"]);

  // A hand-edited offset no longer slices back to the quote, so the card is anchored again.
  const edited = stored.map((c, i) => (i === 1 ? { ...c, start: c.start! + 2 } : c));
  const fixed = reanchorIdeaCards(edited, texts, abstracts);
  assert.deepEqual(fixed.cards, stored);
  assert.equal(fixed.changed, 1);

  const gone = reanchorIdeaCards(stored, {}, {});
  assert.deepEqual(gone.cards, stored);
  assert.equal(gone.unverified.length, 4);
});

test("parseIdeaCardsFile checks ids and anchor fields of a stored file", () => {
  const cards = anchorIdeaCards(
    input([card("Forty volunteers took part in two sessions."), card("Reliance on the gadget grows with the length of the list.", { source: "abstract" })]) as never,
    texts,
    abstracts
  ).cards;
  const file: IdeaCardsFile = { schema_version: 1, project_id: "example", provenance: "agent_draft", model: null, created_at: "2027-01-05T10:00:00.000Z", proposed: 3, vocabulary: VOCAB, cards };
  const ok = parseIdeaCardsFile(JSON.parse(JSON.stringify(file)));
  assert.ok(ok.ok);
  assert.deepEqual(ok.file, { ...file, seq_high: { gadgets2024: 2 } });
  const bad = (change: (f: any) => void, re: RegExp) => {
    const copy = JSON.parse(JSON.stringify(file));
    change(copy);
    const r = parseIdeaCardsFile(copy);
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.error, re);
  };
  bad((f) => (f.cards[1].id = f.cards[0].id), /must be "gadgets2024\.2"/);
  bad((f) => delete f.cards[0].start, /start and end/);
  bad((f) => delete f.cards[0].text_sha256, /text_sha256/);
  bad((f) => delete f.project_id, /project_id/);
  bad((f) => (f.cards[0].keywords = ["other"]), /not in the vocabulary/);
});

test("effectiveRing: the solid ring is the owner's, an agent's key weight is only a suggestion", () => {
  assert.equal(effectiveRing("key", "key"), "owner");
  assert.equal(effectiveRing("background", "key"), "owner");
  assert.equal(effectiveRing("key", "none"), "none");
  assert.equal(effectiveRing("key", null), "suggested");
  assert.equal(effectiveRing("key", undefined), "suggested");
  assert.equal(effectiveRing("support", null), "none");
  assert.equal(effectiveRing("background", undefined), "none");
});

test("anchorIdeaCards: a quote without the source's emphasis marks, citation numbers or line-break hyphen is still found", () => {
  const text =
    "# An invented paper\n\nWe call this _slow planning_ [12, 13]: a habit of selfchecking that teachers keep when a draft arrives ready made. " +
    "Nothing else in this paragraph matters for the test.\n";
  const quote = "We call this slow planning: a habit of self-checking that teachers keep when a draft arrives ready made.";
  const r = anchorIdeaCards(
    { cards: [{ paper_id: "invented2020slow", quote, idea: "Names a habit of checking.", keywords: [], weight: "support" }] },
    { invented2020slow: { text, sha256: "x" } },
    {}
  );
  assert.equal(r.dropped.length, 0);
  assert.equal(r.cards.length, 1);
  assert.ok(text.slice(r.cards[0].start ?? 0, r.cards[0].end ?? 0).startsWith("We call this _slow planning_"));
  // A paraphrase is still refused.
  const p = anchorIdeaCards(
    { cards: [{ paper_id: "invented2020slow", quote: "We call this slow planning, a habit of checking that teachers keep.", idea: "x", keywords: [], weight: "support" }] },
    { invented2020slow: { text, sha256: "x" } },
    {}
  );
  assert.equal(p.cards.length, 0);
});

test("anchorIdeaCards: a new card never takes the number of a card that was removed earlier", () => {
  const text = "# Invented\n\nThe first invented sentence stands here for the test. The second invented sentence stands here as well. The third invented sentence closes the paragraph.\n";
  const texts = { inv2020: { text, sha256: "x" } };
  const card = (quote: string) => ({ paper_id: "inv2020", quote, idea: "An idea.", keywords: [], weight: "support" as const });
  const a = card("The first invented sentence stands here for the test.");
  const b = card("The second invented sentence stands here as well.");
  const c = card("The third invented sentence closes the paragraph.");
  const one = anchorIdeaCards({ cards: [a, b] }, texts, {});
  let high = mergeSeqHigh({}, one.cards);
  const two = anchorIdeaCards({ cards: [a] }, texts, {}, one.cards, high);
  high = mergeSeqHigh(high, two.cards);
  const three = anchorIdeaCards({ cards: [a, c] }, texts, {}, two.cards, high);
  assert.deepEqual(three.cards.map((x) => x.id), ["inv2020.1", "inv2020.3"]);
});

test("anchorIdeaCards: the looser search keeps its offsets after a dotted capital I", () => {
  const text = "\u0130stanbul \u0130zmir. We call this _slow planning_: a habit that teachers keep when a draft arrives ready made.";
  const r = anchorIdeaCards(
    { cards: [{ paper_id: "inv2021", quote: "We call this slow planning: a habit that teachers keep when a draft arrives ready made.", idea: "x", keywords: [], weight: "support" }] },
    { inv2021: { text, sha256: "x" } },
    {}
  );
  assert.equal(r.cards.length, 1);
  assert.ok(r.cards[0].quote.startsWith("We call this"));
  assert.match(r.cards[0].quote, /ready made\.?$/);
});
