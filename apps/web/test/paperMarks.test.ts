// The reader's own highlights and comments on a paper's text: where a mark sits in the text
// (src/utils/paperMarks.ts) and the route that keeps the marks (/api/paper-marks), run against a
// local libSQL file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { createPaperMarksHandler } from "../api/_routes/paper-marks.js";
import {
  findQuote,
  markRanges,
  mergeMarks,
  splitByMarks,
  type PaperMark,
} from "../src/utils/paperMarks.ts";

const mark = (
  id: string,
  page: number,
  quote: string,
  extra: Partial<PaperMark> = {},
): PaperMark => ({ id, page, quote, color: "yellow", comment: "", ...extra });

test("a mark sits in the first block of its page that holds its words, and cuts the text there", () => {
  const marks = [
    mark("a", 2, "point of  education"),
    mark("b", 3, "point of education"),
    mark("c", 2, "not in the text"),
  ];
  const claimed = new Set<string>();
  const text = "The point of education is not that students learn.";
  const ranges = markRanges(text, 2, marks, claimed);
  assert.deepEqual(ranges, [{ id: "a", from: 4, to: 22 }]);
  assert.deepEqual(
    markRanges(text, 2, marks, claimed),
    [],
    "placed once, in the first block",
  );
  const pieces = splitByMarks(
    [
      { text: "The point of ", marks: ["x"] },
      { text: "education is not that students learn.", marks: [] },
    ],
    ranges,
  );
  assert.deepEqual(
    pieces.map((p) => [p.text, p.marks, p.own]),
    [
      ["The ", ["x"], []],
      ["point of ", ["x"], ["a"]],
      ["education", [], ["a"]],
      [" is not that students learn.", [], []],
    ],
  );
});

test("a quote is found in text whose white space differs: a line break or a double space for a space", () => {
  const text = "The point of\neducation  is not\n\nthat students learn.";
  const at = findQuote(text, "point of education is not that");
  assert.ok(at);
  assert.equal(text.slice(at.from, at.to), "point of\neducation  is not\n\nthat");
  const end = findQuote(text, " students  learn. ");
  assert.ok(end);
  assert.equal(text.slice(end.from, end.to), "students learn.");
  assert.equal(findQuote(text, "not in it"), null);
  assert.equal(findQuote(text, "   "), null);
});

test("changes not yet sent are laid over what the database holds", () => {
  const server = [mark("a", 1, "one"), mark("b", 1, "two")];
  const local = {
    marks: [mark("a", 1, "one", { comment: "mine" }), mark("n", 2, "new")],
    save: ["a", "n"],
    remove: ["b"],
  };
  assert.deepEqual(mergeMarks(server, local), [
    mark("a", 1, "one", { comment: "mine" }),
    mark("n", 2, "new"),
  ]);
});

type Answer = { status: number; body: Record<string, any> };
function marksApi(configured = true) {
  const client = createClient({
    url: `file:${join(mkdtempSync(join(tmpdir(), "paper-marks-")), "state.db")}`,
  });
  const handler = createPaperMarksHandler({
    dbConfigured: () => configured,
    query: async (sql: string, args: unknown[] = []) =>
      (await client.execute({ sql, args: args as any })).rows.map((r) => ({
        ...r,
      })),
    writeBatch: (statements: any[]) => client.batch(statements, "write"),
  });
  return (req: Record<string, unknown>): Promise<Answer> =>
    new Promise((resolve) => {
      const res = {
        setHeader() {},
        status: (status: number) => ({
          json: (body: Record<string, any>) => resolve({ status, body }),
        }),
      };
      void handler({ headers: {}, query: {}, ...req }, res);
    });
}

test("/api/paper-marks saves, changes and removes a work's marks, and keeps works apart", async () => {
  const call = marksApi();
  const empty = await call({ method: "GET", query: { work: "W1" } });
  assert.deepEqual([empty.status, empty.body.marks], [200, []]);
  const saved = await call({
    method: "POST",
    body: {
      work: "W1",
      save: [
        mark("m1", 3, "a quotation", { color: "green" }),
        mark("m2", 1, "an earlier one"),
      ],
    },
  });
  assert.deepEqual(
    saved.body.marks.map((m: PaperMark) => [m.id, m.page, m.color]),
    [
      ["m2", 1, "yellow"],
      ["m1", 3, "green"],
    ],
  );
  const changed = await call({
    method: "POST",
    body: {
      work: "W1",
      save: [
        mark("m1", 3, "a quotation", { color: "blue", comment: "see Dewey" }),
      ],
      remove: ["m2"],
    },
  });
  assert.deepEqual(
    changed.body.marks.map((m: PaperMark) => [m.id, m.color, m.comment]),
    [["m1", "blue", "see Dewey"]],
  );
  assert.deepEqual(
    (await call({ method: "GET", query: { work: "W2" } })).body.marks,
    [],
  );
});

test("/api/paper-marks refuses bad input and answers unconfigured without a database", async () => {
  const call = marksApi();
  assert.equal((await call({ method: "GET" })).status, 400);
  assert.equal(
    (await call({ method: "POST", body: { work: "W1" } })).status,
    400,
  );
  assert.equal(
    (
      await call({
        method: "POST",
        body: { work: "W1", save: [mark("Bad Id", 1, "x")] },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await call({
        method: "POST",
        body: { work: "W1", save: [mark("m1", 0, "x")] },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await call({
        method: "POST",
        body: { work: "W1", save: [mark("m1", 1, " ")] },
      })
    ).status,
    400,
  );
  assert.equal((await call({ method: "DELETE" })).status, 405);
  assert.deepEqual(
    (await marksApi(false)({ method: "GET", query: { work: "W1" } })).body,
    { ok: true, configured: false },
  );
});
