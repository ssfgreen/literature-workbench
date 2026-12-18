// Lead authors from equal-contribution marks (src/leadAuthors.ts). Pure parsing, no files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { findLeadAuthors, leadRun } from "../src/leadAuthors.ts";

const page = (header: string, footnote: string) => `---\ntitle: 'x'\n---\n\n<!-- page 1 -->\n\n# **A Title**\n\n${header}\n\n## ABSTRACT\n\nText.\n\n> ${footnote}\n\n<!-- page 3 -->\n\nLater text that says equal contribution should be ignored.\n`;

test("asterisk marks beside names, keyed to an equal-contribution footnote", () => {
  const md = page(
    "**Mrinank Sharma**<sup>_∗_</sup> **, Meg Tong**<sup>_∗_</sup> **, Tomasz Korbak, David Duvenaud\n\nAmanda Askell, Samuel R. Bowman** ,\n\n### **Ethan Perez**",
    "*Equal contribution. All authors are at Anthropic."
  );
  const authors = ["Mrinank Sharma", "Meg Tong", "Tomasz Korbak", "David Duvenaud", "Amanda Askell", "Samuel R. Bowman", "Ethan Perez"];
  const r = findLeadAuthors(md, authors).result!;
  assert.deepEqual(r.equal, ["Mrinank Sharma", "Meg Tong"]);
  assert.deepEqual(r.lead, ["Mrinank Sharma", "Meg Tong"]);
  assert.equal(r.method, "marker");
});

test("a group that does not start with the first author is recorded but gives no joint lead", () => {
  const md = page("**Ethan Perez, Sam Ringer**<sup>_∗_</sup> **, Karina Nguyen**<sup>_∗_</sup> **, Edwin Chen**<sup>_†_</sup>", "_∗_ Equal contribution.");
  const r = findLeadAuthors(md, ["Ethan Perez", "Sam Ringer", "Karina Nguyen", "Edwin Chen"]).result!;
  assert.deepEqual(r.equal, ["Sam Ringer", "Karina Nguyen"]);
  assert.equal(r.lead, null);
});

test("statements about senior or advising authors are not leads", () => {
  const md = page("Ann Able<sup>1</sup>, Ben Baker<sup>2</sup>, Cat Cole<sup>†</sup>, Dan Dunn<sup>†</sup>", "† Equal advising.");
  assert.equal(findLeadAuthors(md, ["Ann Able", "Ben Baker", "Cat Cole", "Dan Dunn"]).result, null);
  const md2 = page("Ann Able, Ben Baker, Cat Cole<sup>∗</sup>, Dan Dunn<sup>∗</sup>", "∗Co-senior authors contributed equally to this research.");
  assert.equal(findLeadAuthors(md2, ["Ann Able", "Ben Baker", "Cat Cole", "Dan Dunn"]).result, null);
});

test("a numbered footnote, and names listed after the statement", () => {
  const md = page(
    "**Katherine M. Collins**<sup>**1,9**</sup> **, Ilia Sucholutsky**<sup>**2,9**</sup> **, Mina Lee**<sup>**6,7**</sup> **& Thomas L. Griffiths**<sup>**2,8,10**</sup>",
    "1Department of Engineering.<sup>9</sup> These authors contributed equally: Katherine M. Collins, Ilia Sucholutsky.<sup>10</sup> These authors jointly supervised this work"
  );
  const r = findLeadAuthors(md, ["Katherine M. Collins", "Ilia Sucholutsky", "Mina Lee", "Thomas L. Griffiths"]).result!;
  assert.deepEqual(r.lead, ["Katherine M. Collins", "Ilia Sucholutsky"]);
});

test("names with initials listed after the statement", () => {
  const md = page("Lisa Messeri<sup>1,4</sup> & M. J. Crockett<sup>2,3,4</sup>", "3University Center, USA.4 These authors contributed equally: Lisa Messeri, M. J. Crockett.✉ e-mail: lisa@yale.edu");
  assert.deepEqual(findLeadAuthors(md, ["Messeri, L.", "Crockett, M. J."]).result!.lead, ["Messeri, L.", "Crockett, M. J."]);
});

test("initials named in the statement", () => {
  const md = page("Hamsa Bastani<sup>a,1</sup>, Osbert Bastani<sup>b,1</sup>, Alp Sungu<sup>a,1,2</sup>, Haosen Ge<sup>c</sup>", "1H.B., O.B., and A.S. contributed equally to this work. 2To whom correspondence may be addressed.");
  const r = findLeadAuthors(md, ["Bastani, H.", "Bastani, O.", "Sungu, A.", "Ge, H."]).result!;
  assert.deepEqual(r.lead, ["Bastani, H.", "Bastani, O.", "Sungu, A."]);
  assert.equal(r.method, "named");
});

test("'both authors' on a two-author paper; nothing without a statement", () => {
  const md = page("Lev Tankelevitch∗, Viktor Kewenig∗", "∗Both authors contributed equally to this research.");
  assert.deepEqual(findLeadAuthors(md, ["Lev Tankelevitch", "Viktor Kewenig"]).result!.lead, ["Lev Tankelevitch", "Viktor Kewenig"]);
  assert.equal(findLeadAuthors(page("Ann Able, Ben Baker", "Correspondence to ann@x.org"), ["Ann Able", "Ben Baker"]).result, null);
});

test("an unattributable statement is reported, not guessed", () => {
  const md = page("Ann Able, Ben Baker, Cat Cole", "*Equal contribution.");
  const out = findLeadAuthors(md, ["Ann Able", "Ben Baker", "Cat Cole"]);
  assert.equal(out.result, null);
  assert.equal(out.unresolved, "*Equal contribution.");
});

test("joint first author mark on the second author only", () => {
  const md = page("**Md Mehrab Tanjim**<sup>1</sup> **, Yeonjun In**<sup>2*</sup> **, Xiang Chen**<sup>1</sup>", "*Joint First Author");
  assert.deepEqual(findLeadAuthors(md, ["Mehrab Tanjim", "Yeonjun In", "Xiang Chen"]).result!.lead, ["Mehrab Tanjim", "Yeonjun In"]);
});

test("leadRun keeps the unbroken run from the first author", () => {
  assert.deepEqual(leadRun(["A", "B", "D"], ["A", "B", "C", "D"]), ["A", "B"]);
  assert.equal(leadRun(["B", "C"], ["A", "B", "C"]), null);
});
