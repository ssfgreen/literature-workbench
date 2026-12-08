// A stub of the Zotero Web API v3 for tests (no live calls): src/zotero.ts sends every request to
// ZOTERO_API_BASE. Routes are matched on path and query; listings honour `since`, `limit` and `start`
// and send Total-Results and Last-Modified-Version like the real API.
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface StubItem {
  key: string;
  version: number;
  data: Record<string, unknown> & { key: string; itemType: string; parentItem?: string; tags?: Array<{ tag: string }> };
  meta?: Record<string, unknown>;
}

export interface StubLibrary {
  userId: string;
  libraryVersion: number;
  items: StubItem[];
  /** key -> library version at which it was permanently deleted */
  deleted: Record<string, number>;
}

export interface ZoteroStub {
  url: string;
  lib: StubLibrary;
  requests: string[];
  /** Called before each request is answered (a test can change the library mid-listing). */
  onRequest?: (path: string) => void;
  close(): Promise<void>;
}

export async function startZoteroStub(lib: StubLibrary): Promise<ZoteroStub> {
  const requests: string[] = [];
  const stub = { lib, requests } as ZoteroStub;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://stub");
    requests.push(`${u.pathname}${u.search}`);
    stub.onRequest?.(`${u.pathname}${u.search}`);
    const unmodifiedSince = req.headers["if-unmodified-since-version"];
    if (unmodifiedSince && lib.libraryVersion > Number(unmodifiedSince)) {
      res.writeHead(412, { "Last-Modified-Version": String(lib.libraryVersion) });
      return res.end("Library has been modified");
    }
    const send = (status: number, body: unknown, total?: number) => {
      const headers: Record<string, string> = { "Content-Type": "application/json", "Last-Modified-Version": String(lib.libraryVersion) };
      if (total !== undefined) headers["Total-Results"] = String(total);
      res.writeHead(status, headers);
      res.end(JSON.stringify(body));
    };
    if (u.pathname === "/keys/current") return send(200, { userID: Number(lib.userId), username: "test" });
    const prefix = `/users/${lib.userId}`;
    if (!u.pathname.startsWith(prefix)) return send(404, {});
    const p = u.pathname.slice(prefix.length);
    const since = Number(u.searchParams.get("since") ?? "0");
    if (p === "/deleted") {
      return send(200, { collections: [], searches: [], tags: [], settings: [], items: Object.entries(lib.deleted).filter(([, v]) => v > since).map(([k]) => k) });
    }
    if (p === "/collections") return send(200, [], 0);
    let list: StubItem[] | null = null;
    const m = p.match(/^\/items\/([A-Z0-9]+)\/children$/);
    if (m) {
      // Zotero answers 404 for an item it does not have (deleted for good).
      if (!lib.items.some((i) => i.key === m[1])) return send(404, { error: "Not found" });
      list = lib.items.filter((i) => i.data.parentItem === m[1]);
    }
    else if (p === "/items/trash") list = lib.items.filter((i) => i.data.deleted);
    else if (p === "/items" || p === "/items/top") {
      list = lib.items.filter((i) => (p === "/items/top" ? !i.data.parentItem : true));
      const keys = u.searchParams.get("itemKey");
      if (keys) list = list.filter((i) => keys.split(",").includes(i.key));
    }
    if (!list) return send(404, {});
    const type = u.searchParams.get("itemType");
    if (type) list = type.startsWith("-") ? list.filter((i) => i.data.itemType !== type.slice(1)) : list.filter((i) => i.data.itemType === type);
    const tag = u.searchParams.get("tag");
    if (tag) {
      const wanted = tag.split("||").map((t) => t.trim());
      list = list.filter((i) => (i.data.tags ?? []).some((t) => wanted.includes(t.tag)));
    }
    if (u.searchParams.get("includeTrashed") !== "1" && !m && p !== "/items/trash") list = list.filter((i) => !i.data.deleted);
    list = list.filter((i) => i.version > since);
    const start = Number(u.searchParams.get("start") ?? "0");
    const limit = Number(u.searchParams.get("limit") ?? "25");
    return send(200, list.slice(start, start + limit), list.length);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return Object.assign(stub, { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => server.close(() => r())) });
}
