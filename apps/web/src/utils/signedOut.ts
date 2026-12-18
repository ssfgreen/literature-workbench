// The password gate (middleware.js) answers 401 with an x-lit-signed-out header once the sign-in
// cookie has expired (after 30 days, or a password change). That is not the sync passcode: asking
// for the passcode would not help, so the viewer says "sign in again" instead.

export const SIGNED_OUT_EVENT = "lit:signed-out";

/** True when this response is the gate's own 401, not an API asking for the sync passcode. */
export function isSignedOut(res: { status: number; headers: { get(name: string): string | null } }): boolean {
  return res.status === 401 && res.headers.get("x-lit-signed-out") === "1";
}

/** Where to sign in, coming back to this page after. */
export function signInUrl(): string {
  const here = typeof window !== "undefined" ? window.location.pathname + window.location.search : "/";
  return `/__login?next=${encodeURIComponent(here)}`;
}

let installed = false;

/** Watches every fetch for the gate's 401 and announces it once, for the sign-in banner. */
export function watchForSignOut(): void {
  if (installed || typeof window === "undefined" || typeof window.fetch !== "function") return;
  installed = true;
  const original = window.fetch.bind(window);
  window.fetch = async (...args: Parameters<typeof fetch>) => {
    const res = await original(...args);
    if (isSignedOut(res)) window.dispatchEvent(new Event(SIGNED_OUT_EVENT));
    return res;
  };
}

/**
 * Asks the browser to keep this site's storage (unsent notes and highlights wait in localStorage).
 * Safari may clear a site's storage after days without a visit; an installed Home Screen app, or a
 * granted request, is kept. Asks once; the answer is the browser's.
 */
export function askToKeepStorage(): void {
  const storage = typeof navigator !== "undefined" ? navigator.storage : undefined;
  if (!storage?.persist || !storage.persisted) return;
  void storage
    .persisted()
    .then((kept) => (kept ? true : storage.persist()))
    .catch(() => undefined);
}
