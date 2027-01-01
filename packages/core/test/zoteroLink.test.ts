// One answer to "is this work in Zotero": the link helpers every part of the workbench shares.
import { test } from "node:test";
import assert from "node:assert/strict";
import { zoteroMatchStrength } from "../src/match.ts";
import { inheritZoteroLinks, workIdentityKeys, zoteroSelectUrl } from "../src/zoteroLink.ts";

test("a Zotero link is made from an item key and from nothing else", () => {
  assert.equal(zoteroSelectUrl("DG482FZ7"), "zotero://select/library/items/DG482FZ7");
  for (const bad of [null, undefined, "", "dg482fz7", "DG482FZ", "DG482FZ7/../x", "javascript:alert(1)"]) assert.equal(zoteroSelectUrl(bad), null);
});

test("two records of one work share an identity, however each writes its DOI or arXiv id", () => {
  assert.deepEqual(workIdentityKeys({ doi: "https://doi.org/10.1145/3544548.3581388" }), ["doi:10.1145/3544548.3581388"]);
  assert.deepEqual(workIdentityKeys({ doi: "10.1145/3544548.3581388" }), workIdentityKeys({ doi: "DOI:10.1145/3544548.3581388." }));
  // A preprint record and a published one that names its arXiv id meet on the arXiv id.
  const preprint = workIdentityKeys({ doi: "10.48550/arXiv.2401.15356" });
  const published = workIdentityKeys({ doi: "10.1145/3630106.3658901", arxiv_id: "2401.15356v2" });
  assert.ok(preprint.some((k) => published.includes(k)));
  assert.deepEqual(workIdentityKeys({}), []);
  assert.deepEqual(workIdentityKeys(null), []);
});

test("a record with no Zotero item takes the item of another record of the same work, and nothing else from it", () => {
  const paper = { id: "guo2024decision", doi: "10.1145/3630106.3658901", arxiv_id: "2401.15356", zotero_item_key: "67AE8PQG", zotero_pdf_key: "PDFPDF12", zotero_pdf_synced: true, zotero_status: "in_zotero_pdf" };
  const duplicate = { id: "rw-guo", doi: "10.1145/3630106.3658901", zotero_status: undefined };
  const preprint = { id: "scr-S06-63", doi: "10.48550/arxiv.2401.15356" };
  const other = { id: "scr-other", doi: "10.1234/other" };
  const noIds = { id: "scr-noids", doi: undefined };
  const out = inheritZoteroLinks([duplicate, paper, preprint, other, noIds]);
  assert.deepEqual(out[0], { id: "rw-guo", doi: "10.1145/3630106.3658901", zotero_status: undefined, zotero_item_key: "67AE8PQG", zotero_link_inherited: true, zotero_pdf_key: "PDFPDF12", zotero_pdf_synced: true });
  assert.equal(out[1], paper, "a linked record is left as it is");
  assert.equal((out[2] as typeof paper).zotero_item_key, "67AE8PQG");
  assert.equal(out[3], other);
  assert.equal(out[4], noIds, "a record with no identifier never takes a link");
});

test("a record's own link is never replaced, and a list that needs nothing comes back as it is", () => {
  const a = { doi: "10.1234/a", zotero_item_key: "AAAAAAAA" };
  const b = { doi: "10.1234/a", zotero_item_key: "BBBBBBBB" };
  const list = [a, b];
  assert.equal(inheritZoteroLinks(list), list);
  const none = [{ doi: "10.1234/a" }, { doi: "10.1234/b" }];
  assert.equal(inheritZoteroLinks(none), none);
});

test("a title shared by two works is not a match when their DOIs differ and the first author is not in common", () => {
  const rec = { title: "Designing for reflection in learning tools", authors: ["Ada Example"], year: 2023, doi: "10.1234/one" };
  const sameTitle = { title: "Designing for Reflection in Learning Tools", authors: ["Ben Sample"], year: 2024, doi: "10.5678/two" };
  assert.equal(zoteroMatchStrength(rec, sameTitle), 0);
  // Authors unknown on either side settle nothing: the titles alone decide, as before.
  assert.ok(zoteroMatchStrength({ ...rec, authors: [] }, sameTitle) > 0.8);
  assert.ok(zoteroMatchStrength({ ...rec, authors: ["Smith et al. (2023)"] }, sameTitle) > 0.8);
  assert.ok(zoteroMatchStrength(rec, { ...sameTitle, authors: [] }) > 0.8);
  // Two arXiv ids that differ are two works as well.
  assert.equal(zoteroMatchStrength({ ...rec, doi: undefined, arxiv_id: "2301.11111" }, { ...sameTitle, doi: undefined, arxivId: "2302.22222" }), 0);
  // The same author: an extended version or a second edition, still offered as a match.
  assert.ok(zoteroMatchStrength(rec, { ...sameTitle, authors: ["Ada Example"] }) > 0.8);
  // A preprint and its published version differ in DOI and are one work.
  assert.ok(zoteroMatchStrength({ ...rec, doi: "10.48550/arxiv.2301.12345" }, sameTitle) > 0.8);
  // No identifier on one side: the title alone, as before.
  assert.ok(zoteroMatchStrength({ ...rec, doi: undefined }, sameTitle) > 0.8);
  // And the same DOI is always the work, whatever the title.
  assert.equal(zoteroMatchStrength(rec, { ...sameTitle, title: "Another title", doi: "10.1234/ONE" }), 3);
});
