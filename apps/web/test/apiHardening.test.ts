// Hardening checks for api/_db.js (parseBody, constant-time passcodeOk) and api/_match.js (en-dash, cache cap).
import { test } from "node:test";
import assert from "node:assert/strict";
import { dbConfigured, parseBody, passcodeOk } from "../api/_db.js";
import { titleTokens } from "../api/_match.js";
import middleware from "../middleware.js";

function mockRes() {
  let statusCode = 200;
  let payload: Record<string, unknown> | null = null;
  const res = {
    status(code: number) {
      statusCode = code;
      return {
        json(body: Record<string, unknown>) {
          payload = body;
          return res;
        },
      };
    },
  };
  return { res, result: () => ({ statusCode, payload }) };
}

test("parseBody handles missing, object, JSON string, arrays, and invalid JSON", () => {
  assert.deepEqual(parseBody(undefined), {});
  assert.deepEqual(parseBody({}), {});
  assert.deepEqual(parseBody({ body: null }), {});
  assert.deepEqual(parseBody({ body: "" }), {});
  assert.deepEqual(parseBody({ body: "   " }), {});
  assert.deepEqual(parseBody({ body: { a: 1 } }), { a: 1 });
  assert.deepEqual(parseBody({ body: '{"a":1,"b":"ok"}' }), { a: 1, b: "ok" });
  assert.deepEqual(parseBody({ body: "[1,2,3]" }), {});
  assert.deepEqual(parseBody({ body: [1, 2, 3] }), {});
  assert.throws(() => parseBody({ body: "{bad json" }), SyntaxError);
});

test("passcodeOk validates header and stringified body passcodes", () => {
  const saved = process.env.SYNC_PASSCODE;
  process.env.SYNC_PASSCODE = "super-secret-passcode";
  try {
    const missing = mockRes();
    assert.equal(passcodeOk({ headers: {}, body: {} }, missing.res, "write"), false);
    assert.equal(missing.result().statusCode, 401);
    assert.equal(missing.result().payload?.passcodeRequired, true);

    const wrong = mockRes();
    assert.equal(passcodeOk({ headers: { "x-sync-passcode": "wrong" }, body: {} }, wrong.res, "write"), false);
    assert.equal(wrong.result().statusCode, 401);

    const headerOk = mockRes();
    assert.equal(passcodeOk({ headers: { "x-sync-passcode": "super-secret-passcode" }, body: {} }, headerOk.res, "write"), true);

    const jsonStringBodyOk = mockRes();
    assert.equal(
      passcodeOk({ headers: {}, body: JSON.stringify({ passcode: "super-secret-passcode" }) }, jsonStringBodyOk.res, "write"),
      true
    );

    const badJsonFallback = mockRes();
    assert.equal(passcodeOk({ headers: {}, body: "{not json" }, badJsonFallback.res, "write"), false);
    assert.equal(badJsonFallback.result().statusCode, 401);
  } finally {
    if (saved === undefined) delete process.env.SYNC_PASSCODE;
    else process.env.SYNC_PASSCODE = saved;
  }
});

test("titleTokens joins en-dash prefixes and bounds cache size", () => {
  assert.deepEqual([...titleTokens("De–Skilling in Practice")], [...titleTokens("Deskilling in Practice")]);
  for (let i = 0; i < 50_005; i++) {
    const tokens = titleTokens(`Unique Synthetic Paper Title Number ${i}`);
    assert.ok(tokens.has(String(i)));
  }
});

test("/__logout serves confirmation form on GET without clearing cookie, and clears cookie + 303 on POST", async () => {
  const savedPassword = process.env.VIEWER_PASSWORD;
  process.env.VIEWER_PASSWORD = "test-viewer-password";
  try {
    const getRes = await middleware(new Request("https://example.test/__logout", { method: "GET" }));
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get("set-cookie"), null);
    assert.match(getRes.headers.get("content-type") ?? "", /^text\/html/);
    const html = await getRes.text();
    assert.match(html, /method="post"/i);
    assert.match(html, /action="\/__logout"/);

    const putRes = await middleware(new Request("https://example.test/__logout", { method: "PUT" }));
    assert.equal(putRes.status, 405);
    assert.equal(putRes.headers.get("set-cookie"), null);

    const postRes = await middleware(new Request("https://example.test/__logout", { method: "POST" }));
    assert.equal(postRes.status, 303);
    assert.equal(postRes.headers.get("location"), "/");
    const setCookie = postRes.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /^lit_viewer_auth=;/);
    assert.match(setCookie, /Max-Age=0/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, /Secure/);
  } finally {
    if (savedPassword === undefined) delete process.env.VIEWER_PASSWORD;
    else process.env.VIEWER_PASSWORD = savedPassword;
  }
});

test("dbConfigured accepts TURSO_DATABASE_URL or TURSO_DB_URL alias", () => {
  const savedPrimary = process.env.TURSO_DATABASE_URL;
  const savedAlias = process.env.TURSO_DB_URL;
  try {
    delete process.env.TURSO_DATABASE_URL;
    delete process.env.TURSO_DB_URL;
    assert.equal(dbConfigured(), false);

    process.env.TURSO_DB_URL = "libsql://alias.example.turso.io";
    assert.equal(dbConfigured(), true);

    delete process.env.TURSO_DB_URL;
    process.env.TURSO_DATABASE_URL = "libsql://primary.example.turso.io";
    assert.equal(dbConfigured(), true);
  } finally {
    if (savedPrimary === undefined) delete process.env.TURSO_DATABASE_URL;
    else process.env.TURSO_DATABASE_URL = savedPrimary;
    if (savedAlias === undefined) delete process.env.TURSO_DB_URL;
    else process.env.TURSO_DB_URL = savedAlias;
  }
});
