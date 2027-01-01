// The reference list of a paper and the citations of it in the text (utils/citations.ts): what makes a
// citation in the full text something to tap. Invented papers only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { citationIndex, citationsIn, referenceList, splitByCitations, firstSurnameOf, type PlainBlock } from "../src/utils/citations.ts";

const p = (text: string): PlainBlock => ({ heading: false, text });
const h = (text: string): PlainBlock => ({ heading: true, text });
const found = (text: string, blocks: PlainBlock[]) => {
  const list = referenceList(blocks);
  return citationsIn(text, citationIndex(list)).map((c) => ({ text: text.slice(c.from, c.to), refs: c.refs.map((i) => list.refs[i].n ?? firstSurnameOf(list.refs[i].text)), group: c.group.length }));
};

const NUMBERED = [
  p("Readers offload [1] and notice less [2, 4]."),
  h("References"),
  p("[1] Ada Example. 2019. Readers and their notes. Journal of Synthetic Studies 1, 1 (2019), 1–9."),
  p("[2] Ben Sample and Cy Placeholder. 2020. Offloading in the library. In Proceedings of Nothing. 10–20. [3] Dee Mock. 2021. A third entry run into the second. Nowhere Press."),
  p("[4] Eve Stub. 2022. The fourth entry, cut by the end of a column and"),
  p("carried on in the next one. Journal of Synthetic Studies 4, 2 (2022), 5. In this volume."),
  p("[5] Flo Dummy. 2023. The last entry. Nowhere Press."),
  h("A Appendix"),
  p("Words after the list."),
];

test("a numbered list is read whole: entries run together, or cut between columns", () => {
  const { refs } = referenceList(NUMBERED);
  assert.deepEqual(refs.map((r) => r.n), [1, 2, 3, 4, 5]);
  assert.match(refs[2].text, /^Dee Mock\. 2021/);
  assert.match(refs[3].text, /column and carried on/);
  assert.match(refs[4].text, /Nowhere Press\.$/);
});

test("each number in a bracket is its own citation, and together they cover the bracket", () => {
  assert.deepEqual(found("Less is noticed [2, 4] when it is offloaded [1].", NUMBERED), [
    { text: "[2,", refs: [2], group: 2 },
    { text: " 4]", refs: [4], group: 2 },
    { text: "[1]", refs: [1], group: 1 },
  ]);
  assert.deepEqual(found("As others found [e.g., 2–4] and [5, p. 20].", NUMBERED), [
    { text: "[e.g., 2–4]", refs: [2, 3, 4], group: 3 },
    { text: "[5, p. 20]", refs: [5], group: 1 },
  ]);
});

test("a number that is not in the list, an interval and the list itself are not citations", () => {
  assert.deepEqual(found("Scores in [0, 1] and entry [99].", NUMBERED), []);
  assert.deepEqual(found(NUMBERED[2].text, NUMBERED), []);
});

test("a list numbered 1. 2. 3., under a heading run into its first entry", () => {
  const blocks = [
    p("As argued before [3]."),
    p("REFERENCES 1. Example, A. Patterns of notes. Nowhere Press, 1977."),
    p("2. Sample, B. Reading machines. Proc. NONE 2003, ACM Press (2003), 1-8. 3. Mock, D. Third things. Nowhere Press, 2008."),
  ];
  assert.deepEqual(referenceList(blocks).refs.map((r) => r.n), [1, 2, 3]);
  assert.deepEqual(found("As argued before [3].", blocks), [{ text: "[3]", refs: [3], group: 1 }]);
});

const DATED = [
  h("References"),
  p("Example, A., & Sample, B. (2016). Cognitive gadgets. Trends in Synthetic Studies, 20(9), 676–688."),
  p("Example, A., & Mock, D. (2016). Other gadgets. Trends in Synthetic Studies, 20(9), 700–710."),
  p("Müller-Stub, E. (2019a). First of the year. Journal of Nothing, 1, 1–2. Placeholder, C. D. (2020). Run into the one before. Journal of Nothing, 2, 3–4."),
  p("Müller-Stub, E. (2019b). Second of the year. Journal of Nothing, 1, 3–4."),
  p("Ada van Dummy, Flo Fake, and Gus Filler. 2022. Names in order. In Proceedings of Nothing. 5–6."),
];

test("authors and years: in brackets, in the sentence, several years, a second author to tell two apart", () => {
  assert.deepEqual(found("It helps (Example & Sample, 2016; Placeholder, 2020).", DATED), [
    { text: "Example & Sample, 2016", refs: ["example"], group: 1 },
    { text: "Placeholder, 2020", refs: ["placeholder"], group: 1 },
  ]);
  assert.deepEqual(found("Müller-Stub (2019a, b) and van Dummy et al. (2022) agree.", DATED).map((c) => [c.text, c.refs.length]), [
    ["Müller-Stub (2019a, b", 2],
    ["Dummy et al. (2022", 1],
  ]);
  const list = referenceList(DATED);
  const [c] = citationsIn("See Example and Mock (2016).", citationIndex(list));
  assert.match(list.refs[c.refs[0]].text, /Other gadgets/);
  assert.equal(c.refs.length, 1);
});

test("the right one of several entries by the same first author", () => {
  const blocks = [
    h("References"),
    p("Filler, G., Fake, F., & Stub, E. (2019). The wrong one of that year. Journal of Nothing, 1, 1–2."),
    p("Filler, G., Mock, D., Sample, B., & Dummy, F. (2019). The right one. Journal of Nothing, 1, 3–4."),
    p("Filler, G. (2016). Its DOI has another year. Journal of Nothing. https://doi.org/10.1234/j.non.2017.07.002"),
    p("Filler, G. (2017). That year's own. Journal of Nothing, 3, 1–2."),
    p("Solo, H. Read on the web. 2023. Accessed 3 May 2025."),
    p("Solo, H. Out that year. Nowhere Press, 2025."),
    p("Later, I. (in press). Not out yet, and a long enough entry to be one. Journal of Nothing."),
    p("Next, J. (2018). The entry after it. Journal of Nothing, 5, 6–7."),
  ];
  const { refs } = referenceList(blocks);
  const named = (text: string) => citationsIn(text, citationIndex(referenceList(blocks))).map((c) => c.refs.map((i) => /\)?\. ([^.]+)\./.exec(refs[i].text.replace(/^.*?(?:\)|H)(?=\.)/, ""))![1]));
  assert.deepEqual(named("So it is (Filler, Mock, Sample, & Dummy, 2019)."), [["The right one"]]);
  assert.deepEqual(named("So it is (Filler, 2017)."), [["That year's own"]]);
  assert.deepEqual(named("So it is (Solo, 2025)."), [["Out that year"]]);
  assert.deepEqual(named("Filler's (2017) view and Next (2018)."), [["That year's own"], ["The entry after it"]]);
});

test("a year with no entry behind it is left as text", () => {
  assert.deepEqual(found("In March 2019 we asked (Nobody, 2016) and Sample Size 2020.", DATED), []);
});

test("a paper with no reference list has no citations", () => {
  assert.deepEqual(referenceList([h("Introduction"), p("Nothing is cited [1] here.")]).refs, []);
  assert.deepEqual(found("Nothing is cited [1] here.", [p("Nothing is cited [1] here.")]), []);
});

test("cutting text at its citations loses no words and keeps what each piece carried", () => {
  const text = "Less is noticed [2, 4] here.";
  const cites = citationsIn(text, citationIndex(referenceList(NUMBERED)));
  const pieces = splitByCitations([{ text: text.slice(0, 18), marks: ["a"] }, { text: text.slice(18), marks: [] }], cites);
  assert.equal(pieces.map((x) => x.text).join(""), text);
  assert.deepEqual(pieces.map((x) => [x.text, x.cite, x.marks.length]), [
    ["Less is noticed ", undefined, 1],
    ["[2", 0, 1],
    [",", 0, 0],
    [" 4]", 1, 0],
    [" here.", undefined, 0],
  ]);
});
