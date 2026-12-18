// Graph search: which works and authors a search lights up, and the list under the box (src/utils/graphFind.ts). No browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { PaperNode } from "../src/types.ts";
import { authorIndexOf } from "../src/utils/authorIdentity.ts";
import { findSuggestions, foldText, matchingAuthorIds, matchingWorkIds, worksOfAuthor } from "../src/utils/graphFind.ts";
import { work } from "./authorIdentity.test.ts";

const a = work(["José López", "Ada Lovelace"], { title: "Metacognition and offloading", stage: 4 } as Partial<PaperNode>);
const b = work(["Ada Lovelace"], { title: "Analytical engines", stage: 6 } as Partial<PaperNode>);
const c = work(["Grace Hopper"], { title: "Compilers", abstract: "After Lovelace, compilers.", stage: 3 } as Partial<PaperNode>);
const works = [a, b, c];
const index = authorIndexOf(works);
const idOf = (name: string) => [...index.authors.values()].find((x) => x.name === name)!.id;

test("foldText drops accents and case", () => {
  assert.equal(foldText("  José   LÓPEZ "), "jose lopez");
});

test("no search lights up nothing", () => {
  assert.equal(matchingWorkIds(works, "  "), null);
  assert.equal(matchingAuthorIds(index, ""), null);
  assert.deepEqual(findSuggestions(works, index, "a"), []);
});

test("a search lights up the works it names in any field", () => {
  assert.deepEqual([...matchingWorkIds(works, "lovelace")!].sort(), [a.id, b.id, c.id].sort());
  assert.deepEqual([...matchingWorkIds(works, "COMPILERS")!], [c.id]);
});

test("authors match by name, ignoring accents", () => {
  assert.deepEqual([...matchingAuthorIds(index, "lopez")!], [idOf("José López")]);
  assert.deepEqual([...matchingAuthorIds(index, "hopp")!], [idOf("Grace Hopper")]);
});

test("a picked author lights up exactly their works", () => {
  assert.deepEqual([...worksOfAuthor(works, index, idOf("Ada Lovelace"))].sort(), [a.id, b.id].sort());
});

test("suggestions list authors first, then works with title hits above author and other hits", () => {
  const s = findSuggestions(works, index, "lovelace");
  assert.deepEqual(
    s.map((x) => x.kind),
    ["author", "paper", "paper", "paper"],
  );
  assert.equal(s[0].kind === "author" && s[0].works, 2);
  // Both Lovelace works are author hits (the later stage first); the abstract hit comes last.
  assert.deepEqual(s.slice(1).map((x) => x.id), [b.id, a.id, c.id]);
  const t = findSuggestions(works, index, "engines");
  assert.deepEqual(t.map((x) => x.id), [b.id]);
});
