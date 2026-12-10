import fs from "node:fs";
import path from "node:path";
import { PATHS, ensureDir, loadEnv } from "./config.ts";
import { loadPapers, rebuildSqliteIndex, savePapers } from "./store.ts";
import { loadPaperRelevanceMap, tierFromScore } from "./relevance.ts";
import { sleep } from "./apis/http.ts";
import type { Paper } from "@lit-workbench/core/schema";

export interface AcquireOptions {
  limit?: number;
  tier?: string;
  includeZotero?: boolean;
  dryRun?: boolean;
}

function safePdfName(p: Paper): string {
  const firstAuthor = (p.authors[0] || p.id)
    .split(",")[0]
    .replace(/[^a-zA-Z0-9 ._-]/g, "")
    .trim()
    .slice(0, 32);
  const yr = p.year ? String(p.year) : "nd";
  const shortTitle = p.title
    .replace(/[^a-zA-Z0-9 _-]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return `${firstAuthor} - ${yr} - ${shortTitle}.pdf`;
}

export async function runAcquireOa(opts: AcquireOptions = {}): Promise<{
  candidates: number;
  downloaded: number;
  skipped: number;
  failed: Array<{ id: string; url: string; reason: string }>;
  files: string[];
}> {
  const papers = loadPapers();
  const relMap = loadPaperRelevanceMap(papers);
  const scoreOf = (p: Paper) => relMap.get(p.id)?.relevance.score ?? 0;
  const pdfDir = path.join(PATHS.repoRoot, "pdf");
  const { contactEmail } = loadEnv();

  let candidates = papers.filter((p) => {
    if (p.markdown_path) return false;
    if (p.work_type === "book") return false;
    if (!opts.includeZotero && p.zotero_status === "in_zotero_pdf") return false;
    if (opts.tier && tierFromScore(scoreOf(p)) !== opts.tier) return false;
    return Boolean(p.oa_pdf_url || p.arxiv_id);
  });

  candidates.sort((a, b) => scoreOf(b) - scoreOf(a) || (b.local_in_degree ?? 0) - (a.local_in_degree ?? 0));

  if (opts.limit && opts.limit > 0) {
    candidates = candidates.slice(0, opts.limit);
  }

  let downloaded = 0;
  let skipped = 0;
  const failed: Array<{ id: string; url: string; reason: string }> = [];
  const files: string[] = [];

  if (!opts.dryRun) ensureDir(pdfDir);

  for (const p of candidates) {
    const url = p.oa_pdf_url || (p.arxiv_id ? `https://arxiv.org/pdf/${p.arxiv_id}.pdf` : undefined);
    if (!url) {
      skipped++;
      continue;
    }
    const filename = safePdfName(p);
    const outPath = path.join(pdfDir, filename);

    if (fs.existsSync(outPath)) {
      skipped++;
      continue;
    }
    if (opts.dryRun) {
      files.push(`[dry-run] ${p.id} -> ${filename} (${url})`);
      continue;
    }

    process.stderr.write(`[acquire-oa] ${p.id} <- ${url} ... `);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        redirect: "follow",
        headers: {
          "User-Agent": `offloading-lit-cli/0.1 (mailto:${contactEmail})`,
          Accept: "application/pdf,*/*",
        },
      });
      if (!res.ok) {
        failed.push({ id: p.id, url, reason: `HTTP ${res.status}` });
        process.stderr.write(`HTTP ${res.status}\n`);
        continue;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      // Verify PDF magic header (%PDF-) so HTML paywall/bot-check pages are never saved as fake PDFs
      if (buf.length < 1024 || buf.subarray(0, 5).toString("ascii") !== "%PDF-") {
        failed.push({ id: p.id, url, reason: "Not a valid PDF (likely HTML landing/paywall page)" });
        process.stderr.write("not-pdf\n");
        continue;
      }
      fs.writeFileSync(outPath, buf);
      p.pdf_filename = filename;
      p.updated_at = new Date().toISOString();
      downloaded++;
      files.push(`pdf/${filename}`);
      process.stderr.write(`OK (${Math.round(buf.length / 1024)} KB)\n`);
    } catch (err) {
      failed.push({ id: p.id, url, reason: String(err) });
      process.stderr.write("error\n");
    } finally {
      clearTimeout(timer);
    }
    await sleep(350);
  }

  if (!opts.dryRun && downloaded > 0) {
    savePapers(papers);
    rebuildSqliteIndex();
  }

  return { candidates: candidates.length, downloaded, skipped, failed, files };
}
