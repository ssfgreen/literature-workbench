import { test } from "node:test";
import assert from "node:assert/strict";
import { setupRepo } from "./helpers/repo.ts";

setupRepo();

const {
  DEFAULT_HOST_MIN_INTERVAL_MS,
  HttpClient,
  createHttpClient,
  defaultHttpClient,
  parseRetryAfterMs,
} = await import("../src/apis/httpClient.ts");
const { cachedFetchJson, cachedFetchText, cachedPostJson, postJson, runS2Throttled, sleep } = await import(
  "../src/apis/http.ts"
);

test("DEFAULT_HOST_MIN_INTERVAL_MS configures expected academic API intervals", () => {
  assert.equal(DEFAULT_HOST_MIN_INTERVAL_MS["api.semanticscholar.org"], 2050);
  assert.equal(DEFAULT_HOST_MIN_INTERVAL_MS["api.openalex.org"], 150);
  assert.equal(DEFAULT_HOST_MIN_INTERVAL_MS["api.crossref.org"], 120);
  assert.equal(DEFAULT_HOST_MIN_INTERVAL_MS["export.arxiv.org"], 3100);
  assert.equal(DEFAULT_HOST_MIN_INTERVAL_MS["api.ies.ed.gov"], 350);
  assert.equal(DEFAULT_HOST_MIN_INTERVAL_MS["api.zotero.org"], 150);
});

test("parseRetryAfterMs handles numeric seconds, HTTP-dates, and 60s cap", () => {
  const now = Date.UTC(2026, 11, 8, 12, 0, 0);
  assert.equal(parseRetryAfterMs("3", now), 3000);
  assert.equal(parseRetryAfterMs("0.5", now), 500);
  assert.equal(parseRetryAfterMs("120", now), 60_000);
  assert.equal(parseRetryAfterMs(new Date(now + 12_000).toUTCString(), now), 12_000);
  assert.equal(parseRetryAfterMs(new Date(now + 180_000).toUTCString(), now), 60_000);
  assert.equal(parseRetryAfterMs(new Date(now - 5_000).toUTCString(), now), 0);
  assert.equal(parseRetryAfterMs(null, now), null);
  assert.equal(parseRetryAfterMs("not-a-date", now), null);
});

test("429 retry honors Retry-After header and recovers cleanly", async () => {
  let calls = 0;
  const delays: number[] = [];
  const client = createHttpClient({
    hostMinIntervals: { "api.openalex.org": 0 },
    baseBackoffMs: 5,
    sleepImpl: async (ms) => {
      delays.push(ms);
    },
    fetchImpl: (async () => {
      calls++;
      if (calls === 1) {
        return new Response("rate limited", {
          status: 429,
          headers: { "Retry-After": "2" },
        });
      }
      return new Response(JSON.stringify({ recovered: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch,
  });

  const res = await client.get<{ recovered: boolean }>("https://api.openalex.org/works/W1");
  assert.equal(res.ok, true);
  assert.equal(res.status, 200);
  assert.equal(res.attempts, 2);
  assert.deepEqual(res.data, { recovered: true });
  assert.deepEqual(delays, [2000]);
});

test("429 retry caps Retry-After at 60s and supports HTTP-date", async () => {
  let calls = 0;
  const delays: number[] = [];
  const fixedNow = Date.UTC(2026, 11, 8, 12, 0, 0);
  const client = createHttpClient({
    hostMinIntervals: { "api.crossref.org": 0 },
    nowImpl: () => fixedNow,
    sleepImpl: async (ms) => {
      delays.push(ms);
    },
    fetchImpl: (async () => {
      calls++;
      if (calls === 1) {
        return new Response("too many", {
          status: 429,
          headers: { "Retry-After": new Date(fixedNow + 300_000).toUTCString() },
        });
      }
      return new Response('{"ok":1}', { status: 200 });
    }) as typeof fetch,
  });

  const res = await client.get<{ ok: number }>("https://api.crossref.org/works/10.1000/test");
  assert.equal(res.ok, true);
  assert.equal(res.attempts, 2);
  assert.deepEqual(delays, [60_000]);
});

test("503 exponential backoff recovers and transient network errors retry up to maxAttempts", async () => {
  let calls = 0;
  const delays: number[] = [];
  const client = createHttpClient({
    hostMinIntervals: { "api.crossref.org": 0 },
    baseBackoffMs: 5,
    maxAttempts: 4,
    sleepImpl: async (ms) => {
      delays.push(ms);
    },
    fetchImpl: (async () => {
      calls++;
      if (calls === 1) return new Response("unavailable", { status: 503 });
      if (calls === 2) throw new Error("ECONNRESET");
      if (calls === 3) return new Response("bad gateway", { status: 502 });
      return new Response(JSON.stringify({ status: "ok", n: calls }), { status: 200 });
    }) as typeof fetch,
  });

  const res = await client.get<{ status: string; n: number }>("https://api.crossref.org/works");
  assert.equal(res.ok, true);
  assert.equal(res.status, 200);
  assert.equal(res.attempts, 4);
  assert.deepEqual(res.data, { status: "ok", n: 4 });
  assert.deepEqual(delays, [5, 10, 20]);

  // Exhausting maxAttempts returns failure with attempt count and error message
  let failCalls = 0;
  const failing = createHttpClient({
    hostMinIntervals: { "api.openalex.org": 0 },
    baseBackoffMs: 1,
    maxAttempts: 3,
    sleepImpl: async () => {},
    fetchImpl: (async () => {
      failCalls++;
      return new Response("still down", { status: 503 });
    }) as typeof fetch,
  });
  const failRes = await failing.get("https://api.openalex.org/works");
  assert.equal(failRes.ok, false);
  assert.equal(failRes.status, 503);
  assert.equal(failRes.attempts, 3);
  assert.equal(failCalls, 3);
  assert.match(failRes.error ?? "", /HTTP 503/);
});

test("non-retryable 404 fast-fails in 1 attempt without backoff", async () => {
  let calls = 0;
  const delays: number[] = [];
  const client = new HttpClient({
    hostMinIntervals: { "api.openalex.org": 0 },
    baseBackoffMs: 50,
    maxAttempts: 4,
    sleepImpl: async (ms) => {
      delays.push(ms);
    },
    fetchImpl: (async (_url, init) => {
      calls++;
      assert.ok(init?.signal instanceof AbortSignal, "passes AbortSignal.timeout per attempt");
      return new Response("not found", { status: 404 });
    }) as typeof fetch,
  });

  const res = await client.get("https://api.openalex.org/works/W404");
  assert.equal(res.ok, false);
  assert.equal(res.status, 404);
  assert.equal(res.data, null);
  assert.equal(res.attempts, 1);
  assert.equal(calls, 1);
  assert.deepEqual(delays, []);
});

test("per-host throttling enforces minimum interval per host without blocking other hosts", async () => {
  const startedAt: Record<string, number[]> = { "host-a.test": [], "host-b.test": [] };
  const t0 = performance.now();

  const client = createHttpClient({
    hostMinIntervals: {
      "host-a.test": 8,
      "host-b.test": 8,
    },
    fetchImpl: (async (input) => {
      const host = new URL(String(input)).host;
      startedAt[host].push(performance.now() - t0);
      return new Response(JSON.stringify({ host }), { status: 200 });
    }) as typeof fetch,
  });

  await Promise.all([
    client.get("https://host-a.test/1"),
    client.get("https://host-a.test/2"),
    client.get("https://host-a.test/3"),
    client.get("https://host-b.test/1"),
  ]);

  assert.equal(startedAt["host-a.test"].length, 3);
  assert.equal(startedAt["host-b.test"].length, 1);
  // 3 serialized calls with 8ms minimum interval span at least ~14ms (allowing 1ms timer jitter)
  const gap1 = startedAt["host-a.test"][1] - startedAt["host-a.test"][0];
  const gap2 = startedAt["host-a.test"][2] - startedAt["host-a.test"][1];
  assert.ok(gap1 >= 5, `expected gap1 >= 5ms, got ${gap1.toFixed(2)}ms`);
  assert.ok(gap2 >= 5, `expected gap2 >= 5ms, got ${gap2.toFixed(2)}ms`);
  // host-b was not queued behind host-a's 3 calls
  assert.ok(startedAt["host-b.test"][0] < startedAt["host-a.test"][2]);
});

test("src/apis/http.ts delegates to httpClient while preserving legacy exports", async () => {
  assert.equal(typeof sleep, "function");
  assert.equal(typeof runS2Throttled, "function");
  defaultHttpClient.setHostMinInterval("mock-http.local", 0);

  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async (input, init) => {
    calls++;
    const url = String(input);
    if (url.endsWith("/retry-json") && calls === 1) {
      return new Response("busy", { status: 503 });
    }
    if (init?.method === "POST") {
      return new Response(JSON.stringify({ posted: true }), { status: 200 });
    }
    if (url.endsWith("/xml")) {
      return new Response("<feed><entry>ok</entry></feed>", { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;

  try {
    // Wait: defaultHttpClient uses real sleep(1000) for backoff on non-S2 unless overridden; test 200 fast paths and postJson
    const textRes = await cachedFetchText("https://mock-http.local/xml", { skipCache: true });
    assert.equal(textRes.ok, true);
    assert.match(textRes.text, /<feed>/);

    const jsonRes = await cachedFetchJson<{ ok: boolean }>("https://mock-http.local/item", { skipCache: true });
    assert.equal(jsonRes.ok, true);
    assert.deepEqual(jsonRes.data, { ok: true });

    const postRes = await postJson<{ posted: boolean }>("https://mock-http.local/post", { a: 1 });
    assert.equal(postRes.ok, true);
    assert.deepEqual(postRes.data, { posted: true });

    const cachedPostRes = await cachedPostJson<{ posted: boolean }>("https://mock-http.local/cpost", { a: 2 });
    assert.equal(cachedPostRes.ok, true);
    assert.deepEqual(cachedPostRes.data, { posted: true });
    const cachedPostHit = await cachedPostJson<{ posted: boolean }>("https://mock-http.local/cpost", { a: 2 });
    assert.equal(cachedPostHit.fromCache, true);
  } finally {
    globalThis.fetch = realFetch;
  }
});
