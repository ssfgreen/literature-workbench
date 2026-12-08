import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PATHS, ensureDir, loadEnv } from "../config.ts";
import { defaultHttpClient, defaultSleep } from "./httpClient.ts";

export interface FetchOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  cacheTtlHours?: number;
  skipCache?: boolean;
}

function cachePath(url: string): string {
  const hash = crypto.createHash("sha256").update(url).digest("hex").slice(0, 24);
  return path.join(PATHS.apiCacheDir, `${hash}.json`);
}

export async function sleep(ms: number): Promise<void> {
  return defaultSleep(ms);
}

// Strict cumulative rate limiter across ALL Semantic Scholar endpoints (delegated to shared host queue)
export function runS2Throttled<T>(fn: () => Promise<T>): Promise<T> {
  return defaultHttpClient.runThrottled("api.semanticscholar.org", fn);
}

async function rawFetchWithRetry(
  url: string,
  init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string; timeoutMs: number }
): Promise<{ ok: boolean; status: number; text: string }> {
  const isSemanticScholar = url.includes("api.semanticscholar.org");
  const maxAttempts = isSemanticScholar ? 6 : 4;
  // API keys travel in headers, never in URLs (so they stay out of the response cache and logs).
  // In a Claude cloud session the network proxy injects both keys, so neither variable is needed there.
  const { openAlexApiKey, semanticScholarApiKey } = loadEnv();
  let headers = { ...init.headers };
  if (url.includes("api.openalex.org") && openAlexApiKey && openAlexApiKey !== "proxy-injected") {
    headers = { Authorization: `Bearer ${openAlexApiKey}`, ...headers };
  }
  if (isSemanticScholar && semanticScholarApiKey && !headers["x-api-key"]) {
    headers = { "x-api-key": semanticScholarApiKey, ...headers };
  }

  const res = await defaultHttpClient.request(url, {
    method: init.method,
    headers,
    body: init.body,
    timeoutMs: init.timeoutMs,
    maxAttempts,
    baseBackoffMs: isSemanticScholar ? 2200 : undefined,
    responseType: "text",
  });
  return { ok: res.ok, status: res.status, text: res.text };
}

export async function cachedFetchText(url: string, opts: FetchOptions = {}): Promise<{ ok: boolean; status: number; text: string; fromCache: boolean }> {
  const ttlMs = (opts.cacheTtlHours ?? 168) * 3600 * 1000;
  const cPath = cachePath(url);
  if (!opts.skipCache && fs.existsSync(cPath)) {
    try {
      const cached = JSON.parse(fs.readFileSync(cPath, "utf8")) as {
        savedAt: number;
        status: number;
        text: string;
      };
      if (Date.now() - cached.savedAt < ttlMs) {
        return { ok: cached.status >= 200 && cached.status < 300, status: cached.status, text: cached.text, fromCache: true };
      }
    } catch {
      // ignore corrupted cache
    }
  }

  const { contactEmail } = loadEnv();
  const res = await rawFetchWithRetry(url, {
    method: "GET",
    timeoutMs: opts.timeoutMs ?? 15_000,
    headers: {
      "User-Agent": `offloading-lit-cli/0.2 (mailto:${contactEmail})`,
      Accept: "application/json, application/xml, text/xml, */*",
      ...(opts.headers ?? {}),
    },
  });
  if (res.ok || res.status === 404) {
    ensureDir(PATHS.apiCacheDir);
    fs.writeFileSync(cPath, JSON.stringify({ savedAt: Date.now(), status: res.status, text: res.text }), "utf8");
  }
  return { ...res, fromCache: false };
}

export async function cachedFetchJson<T>(url: string, opts: FetchOptions = {}): Promise<{ ok: boolean; status: number; data: T | null; fromCache: boolean }> {
  const res = await cachedFetchText(url, opts);
  if (!res.ok) return { ok: false, status: res.status, data: null, fromCache: res.fromCache };
  try {
    return { ok: true, status: res.status, data: JSON.parse(res.text) as T, fromCache: res.fromCache };
  } catch {
    return { ok: false, status: res.status, data: null, fromCache: res.fromCache };
  }
}

export async function postJson<T>(
  url: string,
  bodyObj: unknown,
  opts: FetchOptions = {}
): Promise<{ ok: boolean; status: number; data: T | null }> {
  const { contactEmail } = loadEnv();
  const res = await rawFetchWithRetry(url, {
    method: "POST",
    body: JSON.stringify(bodyObj),
    timeoutMs: opts.timeoutMs ?? 20_000,
    headers: {
      "User-Agent": `offloading-lit-cli/0.2 (mailto:${contactEmail})`,
      "Content-Type": "application/json",
      Accept: "application/json",
      ...(opts.headers ?? {}),
    },
  });
  if (!res.ok) return { ok: false, status: res.status, data: null };
  try {
    return { ok: true, status: res.status, data: JSON.parse(res.text) as T };
  } catch {
    return { ok: false, status: res.status, data: null };
  }
}

export async function cachedPostJson<T>(
  url: string,
  bodyObj: unknown,
  opts: FetchOptions = {}
): Promise<{ ok: boolean; status: number; data: T | null; fromCache: boolean }> {
  const body = JSON.stringify(bodyObj);
  const ttlMs = (opts.cacheTtlHours ?? 168) * 3600 * 1000;
  const cPath = cachePath(`POST:${url}:${body}`);
  if (!opts.skipCache && fs.existsSync(cPath)) {
    try {
      const cached = JSON.parse(fs.readFileSync(cPath, "utf8")) as {
        savedAt: number;
        status: number;
        text: string;
      };
      if (Date.now() - cached.savedAt < ttlMs && cached.status >= 200 && cached.status < 300) {
        return { ok: true, status: cached.status, data: JSON.parse(cached.text) as T, fromCache: true };
      }
    } catch {
      // ignore corrupted cache
    }
  }

  const { contactEmail } = loadEnv();
  const res = await rawFetchWithRetry(url, {
    method: "POST",
    body,
    timeoutMs: opts.timeoutMs ?? 20_000,
    headers: {
      "User-Agent": `offloading-lit-cli/0.2 (mailto:${contactEmail})`,
      "Content-Type": "application/json",
      Accept: "application/json",
      ...(opts.headers ?? {}),
    },
  });
  if (res.ok) {
    ensureDir(PATHS.apiCacheDir);
    fs.writeFileSync(cPath, JSON.stringify({ savedAt: Date.now(), status: res.status, text: res.text }), "utf8");
    try {
      return { ok: true, status: res.status, data: JSON.parse(res.text) as T, fromCache: false };
    } catch {
      return { ok: false, status: res.status, data: null, fromCache: false };
    }
  }
  return { ok: false, status: res.status, data: null, fromCache: false };
}
