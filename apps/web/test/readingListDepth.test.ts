// The reading list's depth (full_read, structured_skim, abstract) through the API. (The viewer's store imports without
// extensions, so node cannot load it here; its depth op mirrors the note op.)
import { test } from "node:test";
import assert from "node:assert/strict";
import { statementsFor } from "../api/_routes/reading-list.js";

test("the API writes depth on add and update", () => {
  const statements = statementsFor(
    { remove: [], add: [{ item_id: "c2022", projects: [], depth: "structured_skim" }], update: [{ item_id: "a2020", depth: null }] },
    "now"
  );
  assert.match(statements[0].sql, /depth\)/);
  assert.equal(statements[0].args.at(-1), "structured_skim");
  assert.equal(statements[1].sql, "UPDATE reading_list SET depth = ? WHERE item_id = ?");
  assert.deepEqual(statements[1].args, [null, "a2020"]);
});
