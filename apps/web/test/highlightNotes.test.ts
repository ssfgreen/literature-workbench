// The Highlights section of a paper's note: what is listed and in which order, its Markdown, the address
// that leads back to a passage, and whose highlights a paper's are when a project knows it by another id.
import { test } from "node:test";
import assert from "node:assert/strict";
import { highlightUrl, notedGroups, notedMarkdown } from "../src/utils/highlightNotes.ts";
import type { AbstractHighlight } from "../src/utils/abstractHighlights.ts";
import { MarkStore, joinMarks, withUnsent, type PaperMark } from "../src/utils/paperMarks.ts";
import { worksOfPaper } from "../src/utils/paperWorks.ts";
import { buildSearchString, parseUrlState } from "../src/utils/urlRouter.ts";
import type { PaperNode } from "../src/types.ts";
import type { ProjectSeed } from "../src/utils/projectTypes.ts";

const onAbstract = (id: string, start: number, colour: string, comment?: string) =>
  ({ id, paper_id: "p", start, end: start + 5, quote: `quote ${id}`, colour, comment, created_at: "", updated_at: "" }) as AbstractHighlight;
const onText = (id: string, page: number, color: string, comment = ""): PaperMark => ({ id, page, quote: `quote ${id}`, color, comment });

test("commented highlights are grouped by type in the palette's order, the abstract's first and then by page", () => {
  const groups = notedGroups(
    [onAbstract("a2", 50, "yellow", "second"), onAbstract("a1", 10, "yellow", "first"), onAbstract("a3", 5, "red")],
    [onText("t2", 7, "yellow", "late"), onText("t1", 2, "yellow", "early"), onText("t3", 1, "purple", "gap"), onText("t4", 1, "green", "  "), onText("t5", 1, "mauve", "odd")]
  );
  assert.deepEqual(
    groups.map((g) => [g.label, g.items.map((i) => i.id)]),
    [["Framing", ["t3"]], ["Claim", ["a1", "a2", "t1", "t2"]], ["Methods", ["t5"]]],
    "no heading for a type with no comment; an unknown colour reads as grey"
  );
  assert.deepEqual(notedGroups([onAbstract("a", 1, "red")], [onText("t", 1, "red")]), []);
});

test("as Markdown: a heading per type, each quotation with a link to its passage, and the comment as a bullet", () => {
  const groups = notedGroups([onAbstract("a1", 0, "purple", "why it matters")], [{ ...onText("t1", 3, "yellow", "one\ntwo"), quote: "# 5 *stars* [1]\nand on" }]);
  assert.equal(
    notedMarkdown(groups, (h) => highlightUrl("https://x.test/", "p", h)),
    [
      "# Highlights",
      "## Framing",
      "> quote a1 ([Abstract](https://x.test/?tab=paper&paper=p&mark=a1))",
      "* why it matters",
      "## Claim",
      "> \\# 5 \\*stars\\* \\[1\\] and on ([p. 3](https://x.test/?tab=paper&paper=p&reader=1&mark=t1))",
      "* one\n  two\n",
    ].join("\n\n")
  );
  assert.match(notedMarkdown(groups, () => null), /^> quote a1 \(Abstract\)$/m);
});

test("the address of a passage is read back, and only on a paper's page", () => {
  const s = parseUrlState(highlightUrl("", "p", { id: "m1-a", source: "text" }));
  assert.deepEqual([s.tab, s.paper, s.reader, s.mark], ["paper", "p", true, "m1-a"]);
  assert.match(buildSearchString(s), /reader=1&mark=m1-a/);
  assert.equal(parseUrlState("?tab=paper&paper=p&mark=%22%5D").mark, undefined);
  assert.equal(parseUrlState("?tab=reading&mark=m1").mark, undefined);
});

test("a paper's highlights are its own and those of its entries in projects, whichever id it is opened by", () => {
  const node = (id: string, doi: string) => ({ id, title: id, authors: [], year: 2020, doi }) as unknown as PaperNode;
  const entry = (id: string, doi: string) => ({ id, title: id, authors: "", year: 2020, doi });
  const nodes = [node("paper-a", "10.1/a"), node("paper-b", "10.1/b")];
  const seeds = [
    { id: "one", entries: [entry("entry-a", "10.1/a"), entry("entry-b", "10.1/b")] },
    { id: "two", entries: [entry("a-again", "10.1/a"), entry("paper-b", "10.1/a")] },
  ] as unknown as ProjectSeed[];
  assert.deepEqual(worksOfPaper("paper-a", seeds, nodes), ["paper-a", "entry-a", "a-again"], "not an id that is another paper's");
  assert.deepEqual(worksOfPaper("entry-a", seeds, nodes), ["entry-a", "paper-a", "a-again"], "new marks stay under the id it was opened by");
  const clash = [...seeds, { id: "three", entries: [entry("entry-a", "10.1/b")] }] as unknown as ProjectSeed[];
  assert.deepEqual(worksOfPaper("paper-b", clash, nodes), ["paper-b", "entry-b"], "an id two projects give to different papers is neither's");
  assert.deepEqual(worksOfPaper("entry-a", clash, nodes), ["entry-a"]);
  assert.deepEqual(worksOfPaper("unknown", seeds, nodes), ["unknown"]);
  assert.deepEqual(joinMarks([[onText("x", 1, "red", "mine")], [onText("x", 1, "red", "copy"), onText("y", 1, "red")]]).map((m) => [m.id, m.comment]), [["x", "mine"], ["y", ""]]);
});

test("unsent changes survive a copy in the browser that lacks them", () => {
  const [a, b, c] = ["a", "b", "c"].map((id) => onText(id, 1, "red"));
  const mine = { marks: [{ ...a, comment: "new" }, c], save: ["a", "c"], remove: ["b"] };
  assert.deepEqual(withUnsent({ marks: [a, b], save: ["b"], remove: [] }, mine), { marks: [{ ...a, comment: "new" }, c], save: ["a", "c"], remove: ["b"] });
  assert.equal(withUnsent(null, mine), mine);
});

test("every view of a work's marks sees a change at once, and an answer older than it does not undo it", async (t) => {
  let saved: PaperMark[] = [];
  const held: Array<() => void> = [];
  let hold = false;
  const answer = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;
  t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      saved = [...saved, ...JSON.parse(String(init.body)).save];
      return answer({ ok: true });
    }
    const then = [...saved];
    if (hold) await new Promise<void>((r) => held.push(r));
    return answer({ ok: true, configured: true, marks: then });
  });
  const tick = () => new Promise((r) => setTimeout(r, 5));
  const store = new MarkStore("w");
  let told = 0;
  const off = store.subscribe(() => undefined);
  const offNote = store.subscribe(() => told++);
  await tick();
  store.add(1, "some words", "yellow");
  assert.ok(told > 0);
  await tick();
  assert.equal(saved.length, 1);
  // Read again, and a mark is made and saved before the answer (from before it) arrives.
  off();
  offNote();
  hold = true;
  const offAgain = store.subscribe(() => undefined);
  await tick();
  store.add(2, "more words", "red");
  await tick();
  hold = false;
  held.forEach((r) => r());
  await tick();
  assert.deepEqual(store.state.marks.map((m) => m.quote), ["some words", "more words"]);
  offAgain();
});
