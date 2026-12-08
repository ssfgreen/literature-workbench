// Live Turso-backed /api/* reads are the default. Pass ?source=static to opt out
// to static JSON snapshots (?source=live also resolves to true).

export function isLiveDataSource(search?: string): boolean {
  const qs =
    typeof search === "string"
      ? search
      : typeof window !== "undefined"
        ? window.location?.search ?? ""
        : "";
  try {
    return new URLSearchParams(qs).get("source") !== "static";
  } catch {
    return true;
  }
}
