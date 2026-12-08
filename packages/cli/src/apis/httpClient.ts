export const DEFAULT_HOST_MIN_INTERVAL_MS: Readonly<Record<string, number>> = {
  "api.semanticscholar.org": 2050,
  "api.openalex.org": 150,
  "api.crossref.org": 120,
  "export.arxiv.org": 3100,
  "api.ies.ed.gov": 350,
  "api.zotero.org": 150,
};

export const RETRYABLE_STATUS_CODES = new Set([429, 500, 502, 503, 504]);
export const DEFAULT_MAX_ATTEMPTS = 4;
export const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_BASE_BACKOFF_MS = 1_000;
export const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;

export interface HttpClientResult<T = unknown> {
  ok: boolean;
  status: number;
  text: string;
  data: T | null;
  error?: string;
  attempts: number;
}

export interface HttpRetryInfo {
  url: string;
  host: string;
  attempt: number;
  maxAttempts: number;
  status: number;
  delayMs: number;
  error?: string;
}

export interface HttpClientOptions {
  hostMinIntervals?: Record<string, number>;
  defaultMinIntervalMs?: number;
  maxAttempts?: number;
  timeoutMs?: number;
  baseBackoffMs?: number;
  maxRetryDelayMs?: number;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  nowImpl?: () => number;
  onRetry?: (info: HttpRetryInfo) => void;
}

export interface HttpRequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxAttempts?: number;
  minIntervalMs?: number;
  baseBackoffMs?: number;
  maxRetryDelayMs?: number;
  /** "json" requires valid JSON when ok; "text" skips JSON parsing; omitted auto-parses JSON if valid. */
  responseType?: "json" | "text";
}

export function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Parse an HTTP `Retry-After` header (numeric seconds or HTTP-date) into milliseconds,
 * clamped to `[0, maxDelayMs]`. Returns `null` when absent or unparseable.
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number = Date.now(),
  maxDelayMs: number = DEFAULT_MAX_RETRY_DELAY_MS
): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(maxDelayMs, Math.ceil(seconds * 1000));
    }
  }

  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    const delta = Math.max(0, parsedDate - nowMs);
    return Math.min(maxDelayMs, delta);
  }

  return null;
}

function hostForUrl(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return "unknown";
  }
}

export class HttpClient {
  private readonly hostMinIntervals: Map<string, number>;
  private readonly defaultMinIntervalMs: number;
  private readonly maxAttempts: number;
  private readonly timeoutMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly fetchImpl?: typeof fetch;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly nowImpl: () => number;
  private readonly onRetry?: (info: HttpRetryInfo) => void;

  private readonly hostQueues = new Map<string, Promise<void>>();
  private readonly lastCompletedAt = new Map<string, number>();

  constructor(opts: HttpClientOptions = {}) {
    const merged: Record<string, number> = {
      ...DEFAULT_HOST_MIN_INTERVAL_MS,
      ...(opts.hostMinIntervals ?? {}),
    };
    this.hostMinIntervals = new Map(Object.entries(merged).map(([k, v]) => [k.toLowerCase(), Math.max(0, v)]));
    this.defaultMinIntervalMs = Math.max(0, opts.defaultMinIntervalMs ?? 0);
    this.maxAttempts = Math.max(1, Math.trunc(opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS));
    this.timeoutMs = Math.max(1, Math.trunc(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS));
    this.baseBackoffMs = Math.max(0, opts.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS);
    this.maxRetryDelayMs = Math.max(0, opts.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS);
    this.fetchImpl = opts.fetchImpl;
    this.sleepImpl = opts.sleepImpl ?? defaultSleep;
    this.nowImpl = opts.nowImpl ?? (() => Date.now());
    this.onRetry = opts.onRetry;
  }

  getMinIntervalForHost(host: string): number {
    return this.hostMinIntervals.get(host.toLowerCase()) ?? this.defaultMinIntervalMs;
  }

  setHostMinInterval(host: string, minIntervalMs: number): void {
    this.hostMinIntervals.set(host.toLowerCase(), Math.max(0, minIntervalMs));
  }

  /**
   * Serialize work targeting the same host so consecutive calls respect `minIntervalMs`.
   */
  runThrottled<T>(host: string, fn: () => Promise<T>, minIntervalOverrideMs?: number): Promise<T> {
    const normalizedHost = host.toLowerCase();
    const minInterval = minIntervalOverrideMs !== undefined ? Math.max(0, minIntervalOverrideMs) : this.getMinIntervalForHost(normalizedHost);
    const prev = this.hostQueues.get(normalizedHost) ?? Promise.resolve();

    const next = prev.then(async () => {
      if (minInterval > 0) {
        const lastAt = this.lastCompletedAt.get(normalizedHost);
        if (lastAt !== undefined) {
          const elapsed = this.nowImpl() - lastAt;
          if (elapsed < minInterval) {
            await this.sleepImpl(minInterval - elapsed);
          }
        }
      }
      try {
        return await fn();
      } finally {
        this.lastCompletedAt.set(normalizedHost, this.nowImpl());
      }
    });

    this.hostQueues.set(
      normalizedHost,
      next.then(
        () => undefined,
        () => undefined
      )
    );
    return next;
  }

  private async waitHostInterval(host: string, minInterval: number): Promise<void> {
    if (minInterval <= 0) return;
    const lastAt = this.lastCompletedAt.get(host);
    if (lastAt === undefined) return;
    const elapsed = this.nowImpl() - lastAt;
    if (elapsed < minInterval) {
      await this.sleepImpl(minInterval - elapsed);
    }
  }

  async request<T = unknown>(url: string, opts: HttpRequestOptions = {}): Promise<HttpClientResult<T>> {
    const host = hostForUrl(url);
    const maxAttempts = Math.max(1, Math.trunc(opts.maxAttempts ?? this.maxAttempts));
    const timeoutMs = Math.max(1, Math.trunc(opts.timeoutMs ?? this.timeoutMs));
    const minInterval = opts.minIntervalMs !== undefined ? Math.max(0, opts.minIntervalMs) : this.getMinIntervalForHost(host);
    const baseBackoffMs = Math.max(0, opts.baseBackoffMs ?? this.baseBackoffMs);
    const maxRetryDelayMs = Math.max(0, opts.maxRetryDelayMs ?? this.maxRetryDelayMs);
    const method = opts.method ?? "GET";
    const doFetch = this.fetchImpl ?? globalThis.fetch;

    return this.runThrottled(
      host,
      async () => {
        let lastStatus = 0;
        let lastText = "";
        let lastError: string | undefined;

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          let retryAfterMs: number | null = null;
          let retryable = false;

          try {
            const res = await doFetch(url, {
              method,
              headers: opts.headers,
              body: opts.body,
              signal: AbortSignal.timeout(timeoutMs),
            });
            lastStatus = res.status;
            lastText = await res.text();
            this.lastCompletedAt.set(host, this.nowImpl());

            if (res.ok) {
              if (opts.responseType === "text") {
                return { ok: true, status: res.status, text: lastText, data: null, attempts: attempt };
              }
              if (opts.responseType === "json") {
                try {
                  const data = JSON.parse(lastText) as T;
                  return { ok: true, status: res.status, text: lastText, data, attempts: attempt };
                } catch (err) {
                  return {
                    ok: false,
                    status: res.status,
                    text: lastText,
                    data: null,
                    error: `Invalid JSON response: ${err instanceof Error ? err.message : String(err)}`,
                    attempts: attempt,
                  };
                }
              }
              let parsed: T | null = null;
              if (lastText.trim()) {
                try {
                  parsed = JSON.parse(lastText) as T;
                } catch {
                  parsed = null;
                }
              }
              return { ok: true, status: res.status, text: lastText, data: parsed, attempts: attempt };
            }

            lastError = `HTTP ${res.status}${lastText ? `: ${lastText.slice(0, 200)}` : ""}`;
            retryable = RETRYABLE_STATUS_CODES.has(res.status);
            if (retryable) {
              retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"), this.nowImpl(), maxRetryDelayMs);
            }
          } catch (err) {
            lastStatus = 0;
            lastText = err instanceof Error ? err.message : String(err);
            lastError = lastText;
            this.lastCompletedAt.set(host, this.nowImpl());
            retryable = true;
          }

          if (!retryable || attempt >= maxAttempts) {
            return {
              ok: false,
              status: lastStatus,
              text: lastText,
              data: null,
              error: lastError,
              attempts: attempt,
            };
          }

          const expDelay = Math.min(maxRetryDelayMs, baseBackoffMs * 2 ** (attempt - 1));
          const delayMs = retryAfterMs !== null ? Math.min(maxRetryDelayMs, retryAfterMs) : expDelay;
          this.onRetry?.({
            url,
            host,
            attempt,
            maxAttempts,
            status: lastStatus,
            delayMs,
            error: lastError,
          });
          if (delayMs > 0) {
            await this.sleepImpl(delayMs);
          }
          await this.waitHostInterval(host, minInterval);
        }

        return {
          ok: false,
          status: lastStatus,
          text: lastText,
          data: null,
          error: lastError,
          attempts: maxAttempts,
        };
      },
      minInterval
    );
  }

  async get<T = unknown>(url: string, opts: Omit<HttpRequestOptions, "method" | "body"> = {}): Promise<HttpClientResult<T>> {
    return this.request<T>(url, { ...opts, method: "GET" });
  }

  async getText(url: string, opts: Omit<HttpRequestOptions, "method" | "body" | "responseType"> = {}): Promise<HttpClientResult<null>> {
    return this.request<null>(url, { ...opts, method: "GET", responseType: "text" });
  }

  async post<T = unknown>(
    url: string,
    bodyObj: unknown,
    opts: Omit<HttpRequestOptions, "method" | "body"> = {}
  ): Promise<HttpClientResult<T>> {
    const body = typeof bodyObj === "string" ? bodyObj : JSON.stringify(bodyObj);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(opts.headers ?? {}),
    };
    return this.request<T>(url, { ...opts, method: "POST", body, headers });
  }
}

export function createHttpClient(opts: HttpClientOptions = {}): HttpClient {
  return new HttpClient(opts);
}

export const defaultHttpClient = new HttpClient({
  onRetry: ({ host, status, delayMs }) => {
    if (host === "api.semanticscholar.org") {
      process.stderr.write(`[s2-throttle] HTTP ${status || "ERR"}, backing off ${(delayMs / 1000).toFixed(1)}s...\n`);
    }
  },
});
