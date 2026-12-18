// Tests for src/utils/sourceRank.ts: the Source column sort puts works missing a link first.
import { test } from "node:test";
import assert from "node:assert/strict";
import { sourceRank } from "../src/utils/sourceRank.ts";

test("sourceRank orders missing links first", () => {
  const noLink = { doi: null, zotero_item_key: null, zotero_status: undefined };
  const doiOnly = { doi: "10.1/x", zotero_item_key: null, zotero_status: undefined };
  const noPdf = { doi: "10.1/x", zotero_item_key: "ABC", zotero_status: "in_zotero_no_pdf" as const };
  const withPdf = { doi: null, zotero_item_key: "DEF", zotero_status: "in_zotero_pdf" as const };
  const ranked = [withPdf, undefined, noPdf, doiOnly, noLink].sort((a, b) => sourceRank(a as never) - sourceRank(b as never));
  assert.deepEqual(ranked, [noLink, doiOnly, noPdf, withPdf, undefined]);
});
