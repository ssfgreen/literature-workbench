/**
 * An AbortSignal that fires after `ms`. `AbortSignal.timeout` is missing on Safari before 16, so there
 * the signal comes from an AbortController and a timer.
 */
export function timeoutSignal(ms: number): AbortSignal {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") return AbortSignal.timeout(ms);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
}
