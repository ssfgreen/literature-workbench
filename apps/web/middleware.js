// Password gate for the whole deployment (Vercel Routing Middleware).
//
// Runs before every request: the page, its assets, the data files (graph.json,
// search_run_hits.json) and the /api functions. Without a valid session cookie a
// browser gets a small sign-in page and every other request gets 401, so nothing
// is reachable around the gate.
//
// The password is read from the VIEWER_PASSWORD environment variable and is never
// committed. If it is not set the site stays closed (503) rather than open.
// Scripts can skip the cookie by sending `Authorization: Bearer <password>`.

import { next } from "@vercel/functions";

const COOKIE = "lit_viewer_auth";
const SYNC_COOKIE = "lit_sync_auth";
const LOGIN_PATH = "/__login";
const LOGOUT_PATH = "/__logout";
const MAX_AGE = 60 * 60 * 24 * 30; // 30 days

// Fetched by the browser without the session cookie when the site is added to a Home Screen or bookmarked
// (Safari also looks for the root apple-touch-icon and favicon files), so they are served to anyone. They
// hold no data: the app's name, its colours and its icon.
const PUBLIC_PATHS = new Set([
  "/manifest.webmanifest",
  "/favicon.ico",
  "/favicon.svg",
  "/favicon-32.png",
  "/apple-touch-icon.png",
  "/apple-touch-icon-precomposed.png",
  "/icons/apple-touch-icon.png",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable-512.png",
]);

const enc = new TextEncoder();

async function hmac(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Compares two strings without leaking where they differ: both are hashed with a
// fresh key first, so the comparison runs over equal-length digests.
async function safeEqual(a, b) {
  const salt = crypto.getRandomValues(new Uint8Array(16)).join(",");
  const [x, y] = await Promise.all([hmac(salt, a), hmac(salt, b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}

// The cookie holds a token derived from the password, so changing the password
// signs everyone out.
const sessionToken = (password) => hmac(password, "lit-viewer-session-v1");

function readCookie(request, name) {
  const header = request.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > -1 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

// Only same-site relative paths are accepted as a return address.
function safeReturn(value) {
  return typeof value === "string" && value.startsWith("/") && !value.startsWith("//") && !value.startsWith("/\\")
    ? value
    : "/";
}

const escapeHtml = (s) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function loginPage(returnTo, failed, status = 401) {
  const html = `<!doctype html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Literature viewer</title>
<style>
  :root { color-scheme: light dark; --bg: #f6f6f4; --card: #fff; --fg: #1d1d1b; --muted: #6b6b66; --line: #d9d9d4; --accent: #2f5d8a; --err: #a33; }
  @media (prefers-color-scheme: dark) { :root { --bg: #161615; --card: #20201f; --fg: #ececea; --muted: #a0a09a; --line: #3a3a37; --accent: #7fb0e0; --err: #e88; } }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
  form { width: 100%; max-width: 340px; background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 24px; }
  h1 { font-size: 1.15rem; margin: 0 0 4px; }
  p { margin: 0 0 16px; color: var(--muted); font-size: 0.9rem; }
  label { display: block; font-size: 0.85rem; margin-bottom: 6px; }
  input { width: 100%; padding: 10px 12px; font: inherit; color: inherit; background: transparent; border: 1px solid var(--line); border-radius: 6px; }
  input:focus { outline: 2px solid var(--accent); outline-offset: 1px; }
  button { margin-top: 14px; width: 100%; padding: 10px; font: inherit; font-weight: 600; color: #fff; background: var(--accent); border: 0; border-radius: 6px; cursor: pointer; }
  .err { color: var(--err); margin: 10px 0 0; font-size: 0.85rem; }
</style>
</head>
<body>
<form method="post" action="${LOGIN_PATH}">
  <h1>Literature viewer</h1>
  <p>This site is private. Enter the password to continue.</p>
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" autofocus required>
  <input type="hidden" name="next" value="${escapeHtml(returnTo)}">
  <button type="submit">Open</button>
  ${failed ? '<p class="err" role="alert">That password is not right.</p>' : ""}
</form>
</body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-robots-tag": "noindex, nofollow",
    },
  });
}

function logoutPage() {
  const html = `<!doctype html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Sign out — Literature viewer</title>
<style>
  :root { color-scheme: light dark; --bg: #f6f6f4; --card: #fff; --fg: #1d1d1b; --muted: #6b6b66; --line: #d9d9d4; --accent: #2f5d8a; }
  @media (prefers-color-scheme: dark) { :root { --bg: #161615; --card: #20201f; --fg: #ececea; --muted: #a0a09a; --line: #3a3a37; --accent: #7fb0e0; } }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
  form { width: 100%; max-width: 340px; background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 24px; }
  h1 { font-size: 1.15rem; margin: 0 0 6px; }
  p { margin: 0 0 16px; color: var(--muted); font-size: 0.9rem; }
  .actions { display: flex; gap: 10px; align-items: center; }
  button { flex: 1; padding: 10px; font: inherit; font-weight: 600; color: #fff; background: var(--accent); border: 0; border-radius: 6px; cursor: pointer; }
  a { padding: 10px 14px; font-size: 0.9rem; color: var(--muted); text-decoration: none; border: 1px solid var(--line); border-radius: 6px; }
</style>
</head>
<body>
<form method="post" action="${LOGOUT_PATH}">
  <h1>Sign out</h1>
  <p>Confirm to sign out of this literature viewer session.</p>
  <div class="actions">
    <button type="submit">Sign out</button>
    <a href="/">Cancel</a>
  </div>
</form>
</body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-robots-tag": "noindex, nofollow",
    },
  });
}

function wantsHtml(request, url) {
  if (url.pathname.startsWith("/api/")) return false;
  return request.method === "GET" && (request.headers.get("accept") || "").includes("text/html");
}

export default async function middleware(request) {
  const url = new URL(request.url);
  const password = process.env.VIEWER_PASSWORD;

  if (!password) {
    return new Response("This site is closed: VIEWER_PASSWORD is not set.", {
      status: 503,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }

  const token = await sessionToken(password);
  const secure = url.protocol === "https:" ? "; Secure" : "";

  if (url.pathname === LOGOUT_PATH) {
    if (request.method === "GET" || request.method === "HEAD") {
      return logoutPage();
    }
    if (request.method !== "POST") {
      return new Response("Method not allowed", {
        status: 405,
        headers: { allow: "GET, POST", "cache-control": "no-store" },
      });
    }
    // Signing out also forgets the sync passcode this browser proved (api/_db.js sets that cookie).
    const headers = new Headers({ location: "/", "cache-control": "no-store" });
    headers.append("set-cookie", `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`);
    headers.append("set-cookie", `${SYNC_COOKIE}=; Path=/api; HttpOnly; SameSite=Strict; Max-Age=0${secure}`);
    return new Response(null, { status: 303, headers });
  }

  if (url.pathname === LOGIN_PATH) {
    if (request.method !== "POST") return loginPage(safeReturn(url.searchParams.get("next")), false, 200);
    let form;
    try {
      form = await request.formData();
    } catch {
      return loginPage("/", true);
    }
    const returnTo = safeReturn(form.get("next"));
    const given = String(form.get("password") || "");
    if (!(await safeEqual(given, password))) return loginPage(returnTo, true);
    return new Response(null, {
      status: 303,
      headers: {
        location: returnTo,
        "set-cookie": `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${MAX_AGE}${secure}`,
        "cache-control": "no-store",
      },
    });
  }

  if ((request.method === "GET" || request.method === "HEAD") && PUBLIC_PATHS.has(url.pathname)) return next();

  const cookie = readCookie(request, COOKIE);
  if (cookie && (await safeEqual(cookie, token))) return next();

  const auth = request.headers.get("authorization") || "";
  if (auth.startsWith("Bearer ") && (await safeEqual(auth.slice(7), password))) return next();

  if (wantsHtml(request, url)) return loginPage(url.pathname + url.search, false);
  // x-lit-signed-out tells the viewer this 401 is the expired sign-in, not a missing sync passcode.
  return new Response(JSON.stringify({ error: "Sign in required" }), {
    status: 401,
    headers: { "content-type": "application/json", "cache-control": "no-store", "x-lit-signed-out": "1" },
  });
}
