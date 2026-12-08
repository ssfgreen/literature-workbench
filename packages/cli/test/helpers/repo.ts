// Each test file runs in its own process (node --test) against its own temporary corpus repository.
// Call setupRepo() before importing anything from src/, which reads LIT_REPO_DIR when it loads.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function setupRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lit-test-"));
  fs.mkdirSync(path.join(dir, "data"), { recursive: true });
  process.env.LIT_REPO_DIR = dir;
  delete process.env.TURSO_DATABASE_URL;
  delete process.env.TURSO_AUTH_TOKEN;
  return dir;
}

export function writePapers(dir: string, papers: Array<Record<string, unknown>>): void {
  fs.writeFileSync(path.join(dir, "data/papers.jsonl"), papers.map((p) => JSON.stringify(p)).join("\n") + "\n");
}

export function paper(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    work_type: "paper",
    title: `Title of ${id}`,
    authors: ["Ann Author"],
    year: 2024,
    discipline: "HCI",
    version_status: "abstract_only",
    read_depth: "abstract_only",
    reading_tier: "tier1",
    lenses: [],
    tags: [],
    sources: ["test"],
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...extra,
  };
}

export const fixture = (name: string): any =>
  JSON.parse(fs.readFileSync(new URL(`../fixtures/zotero/${name}`, import.meta.url), "utf8"));
