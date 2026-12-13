// parseSearchRequest: the channel field of a search job (database_search or counter_hypothesis).
import { test } from "node:test";
import assert from "node:assert/strict";
import { setupRepo } from "./helpers/repo.ts";

setupRepo();
const { parseSearchRequest } = await import("../src/searchJob.ts");

test("a request without a channel leaves it unset (database_search downstream)", () => {
  const req = parseSearchRequest({ query: "differentiated instruction" });
  assert.equal(req.channel, undefined);
});

test("counter_hypothesis is accepted", () => {
  const req = parseSearchRequest({ query: "differentiated instruction critique", channel: "counter_hypothesis" });
  assert.equal(req.channel, "counter_hypothesis");
});

test("an empty channel is ignored and an unknown one is refused", () => {
  assert.equal(parseSearchRequest({ query: "abc def", channel: "" }).channel, undefined);
  assert.throws(() => parseSearchRequest({ query: "abc def", channel: "steelman" }), /channel/);
});
