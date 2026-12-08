// Pure helpers of the resync endpoint and the browser timeout fallback. No database, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { itemsChangedSince } from "../api/_routes/zotero-resync.js";
import { timeoutSignal } from "../src/utils/timeoutSignal.ts";

test("only items modified since the annotation watermark are compared for override tags", () => {
  const items = [
    { key: "OLD1", version: 90, data: { tags: [] } },
    { key: "EDGE", version: 100, data: { tags: [] } },
    { key: "NEW1", version: 101, data: { tags: [{ tag: "#deep" }] } },
    { key: "NEW2", data: { version: 150, tags: [] } },
  ];
  assert.deepEqual(itemsChangedSince(items, 100).map((i) => i.key), ["NEW1", "NEW2"]);
});

test("timeoutSignal works with and without AbortSignal.timeout", async () => {
  assert.ok(timeoutSignal(1000) instanceof AbortSignal);
  const original = AbortSignal.timeout;
  // @ts-expect-error simulating Safari before 16
  AbortSignal.timeout = undefined;
  try {
    const signal = timeoutSignal(10);
    assert.equal(signal.aborted, false);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(signal.aborted, true);
  } finally {
    AbortSignal.timeout = original;
  }
});
