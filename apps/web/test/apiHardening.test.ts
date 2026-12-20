// Hardening checks for api/_db.js (parseBody, constant-time passcodeOk) and the viewer middleware.
// (Title token checks moved with the matcher to packages/core/test/core.test.ts.)
import { test } from "node:test";
import assert from "node:assert/strict";
import { SYNC_COOKIE, dbConfigured, parseBody, passcodeOk, syncSessionToken, syncTokenAge } from "../api/_db.js";
import { LEGACY_PASSCODE_STORAGE_KEY, forgetLegacySyncPasscode, syncPasscodeHeaders } from "../src/utils/syncAuth.ts";
import middleware from "../middleware.js";
import { isSignedOut } from "../src/utils/signedOut.ts";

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

function headerRes() {
  const base = mockRes();
  const headers: Record<string, unknown> = {};
  const res = Object.assign(base.res, {
    setHeader(name: string, value: unknown) {
      headers[name.toLowerCase()] = value;
    },
    getHeader(name: string) {
      return headers[name.toLowerCase()];
    },
  });
  return { res, headers, result: base.result };
}

test("passcodeOk remembers a correct passcode as an HttpOnly cookie and accepts that cookie alone", () => {
  const saved = process.env.SYNC_PASSCODE;
  process.env.SYNC_PASSCODE = "super-secret-passcode";
  try {
    const first = headerRes();
    const req = { headers: { "x-sync-passcode": "super-secret-passcode", "x-forwarded-proto": "https" }, body: {} };
    assert.equal(passcodeOk(req, first.res, "write"), true);
    const cookies = first.headers["set-cookie"] as string[];
    assert.equal(cookies.length, 1);
    const token = cookies[0].slice(`${SYNC_COOKIE}=`.length, cookies[0].indexOf(";"));
    assert.match(token, /^\d+\.[0-9a-f]{64}$/);
    assert.match(cookies[0], /HttpOnly/);
    assert.match(cookies[0], /SameSite=Strict/);
    assert.match(cookies[0], /Path=\/api/);
    assert.match(cookies[0], /Secure/);
    assert.equal(cookies[0].includes("super-secret-passcode"), false);

    const later = headerRes();
    assert.equal(passcodeOk({ headers: { cookie: `other=1; ${SYNC_COOKIE}=${token}` }, body: {} }, later.res, "write"), true);
    assert.equal(later.headers["set-cookie"], undefined);

    const forged = headerRes();
    assert.equal(passcodeOk({ headers: { cookie: `${SYNC_COOKIE}=1.${"0".repeat(64)}` }, body: {} }, forged.res, "write"), false);
    assert.equal(forged.result().statusCode, 401);

    // A token a few days old is accepted and renewed; one past 30 days is refused.
    const now = Math.floor(Date.now() / 1000);
    const oldish = syncSessionToken("super-secret-passcode", now - 3 * 86400);
    const renewed = headerRes();
    assert.equal(passcodeOk({ headers: { cookie: `${SYNC_COOKIE}=${oldish}` }, body: {} }, renewed.res, "write"), true);
    assert.equal((renewed.headers["set-cookie"] as string[]).length, 1);
    const expired = syncSessionToken("super-secret-passcode", now - 31 * 86400);
    assert.equal(syncTokenAge(expired, "super-secret-passcode"), null);
    assert.equal(passcodeOk({ headers: { cookie: `${SYNC_COOKIE}=${expired}` }, body: {} }, headerRes().res, "write"), false);

    process.env.SYNC_PASSCODE = "rotated-passcode";
    const rotated = headerRes();
    assert.equal(passcodeOk({ headers: { cookie: `${SYNC_COOKIE}=${token}` }, body: {} }, rotated.res, "write"), false);
  } finally {
    if (saved === undefined) delete process.env.SYNC_PASSCODE;
    else process.env.SYNC_PASSCODE = saved;
  }
});

test("the viewer sends the passcode only when just typed and forgets the legacy plain-text copy", () => {
  assert.deepEqual(syncPasscodeHeaders(), {});
  assert.deepEqual(syncPasscodeHeaders(""), {});
  assert.deepEqual(syncPasscodeHeaders("abc"), { "x-sync-passcode": "abc" });
  const removed: string[] = [];
  forgetLegacySyncPasscode({ removeItem: (key: string) => void removed.push(key) });
  assert.deepEqual(removed, [LEGACY_PASSCODE_STORAGE_KEY]);
  forgetLegacySyncPasscode({
    removeItem: () => {
      throw new Error("blocked");
    },
  });
  forgetLegacySyncPasscode(undefined);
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
    assert.match(setCookie, /lit_sync_auth=; Path=\/api; HttpOnly; SameSite=Strict; Max-Age=0/);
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

test("the gate lets the Home Screen manifest and icons through and marks its own 401 as signed out", async () => {
  const savedPassword = process.env.VIEWER_PASSWORD;
  process.env.VIEWER_PASSWORD = "test-viewer-password";
  try {
    for (const path of ["/manifest.webmanifest", "/icons/apple-touch-icon.png", "/icons/icon-512.png", "/apple-touch-icon.png", "/favicon.ico", "/favicon.svg"]) {
      const res = await middleware(new Request(`https://example.test${path}`));
      assert.notEqual(res.status, 401, path);
    }
    // Only those paths, and only to read them.
    const post = await middleware(new Request("https://example.test/manifest.webmanifest", { method: "POST" }));
    assert.equal(post.status, 401);
    const other = await middleware(new Request("https://example.test/icons/other.png"));
    assert.equal(other.status, 401);

    const api = await middleware(new Request("https://example.test/api/projects", { method: "POST" }));
    assert.equal(api.status, 401);
    assert.equal(api.headers.get("x-lit-signed-out"), "1");
    assert.equal(isSignedOut(api), true);
    // An API's own 401 (the sync passcode) is not a sign-out.
    assert.equal(isSignedOut(new Response("{}", { status: 401 })), false);
  } finally {
    if (savedPassword === undefined) delete process.env.VIEWER_PASSWORD;
    else process.env.VIEWER_PASSWORD = savedPassword;
  }
});
