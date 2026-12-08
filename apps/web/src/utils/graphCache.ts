import type { GraphPayload } from "../types.ts";

const DB_NAME = "lit_workbench_graph_cache_v1";
const DB_VERSION = 1;
const STORE_NAME = "graph";
const RECORD_KEY = "latest";

export interface CachedGraphEntry {
  payload: GraphPayload;
  savedAt: number;
}

function getIndexedDb(): IDBFactory | null {
  try {
    if (typeof indexedDB === "undefined" || !indexedDB) return null;
    return indexedDB;
  } catch {
    return null;
  }
}

function openCacheDb(): Promise<IDBDatabase | null> {
  const idb = getIndexedDb();
  if (!idb) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = idb.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        try {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME);
          }
        } catch {
          // ignore upgrade failures in restricted modes
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function readCachedGraph(): Promise<CachedGraphEntry | null> {
  const db = await openCacheDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(RECORD_KEY);
      req.onsuccess = () => {
        const val = req.result as Partial<CachedGraphEntry> | undefined;
        if (
          val &&
          typeof val === "object" &&
          val.payload &&
          typeof val.payload === "object" &&
          Array.isArray(val.payload.nodes) &&
          Array.isArray(val.payload.edges) &&
          typeof val.savedAt === "number"
        ) {
          resolve({ payload: val.payload, savedAt: val.savedAt });
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
      tx.onabort = () => resolve(null);
      tx.oncomplete = () => {
        try {
          db.close();
        } catch {
          // ignore
        }
      };
    } catch {
      try {
        db.close();
      } catch {
        // ignore
      }
      resolve(null);
    }
  });
}

export async function writeCachedGraph(payload: GraphPayload): Promise<void> {
  if (!payload || payload.partial) return;
  const db = await openCacheDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const entry: CachedGraphEntry = { payload, savedAt: Date.now() };
      const req = store.put(entry, RECORD_KEY);
      req.onerror = () => resolve();
      tx.oncomplete = () => {
        try {
          db.close();
        } catch {
          // ignore
        }
        resolve();
      };
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      try {
        db.close();
      } catch {
        // ignore
      }
      resolve();
    }
  });
}
