// The first pages of a PDF as text, for telling what paper it is (zoteroStrays.ts). A scan has no text:
// its pages are read with Tesseract where that is installed (the Zotero worker installs it).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as mupdf from "mupdf";
import type { StrayEvidence } from "@lit-workbench/core/zoteroStray";

const PAGES = 3;
/** Fewer characters than this on all of the first pages: a scan (or a stamp on one). */
const SCAN_BELOW = 200;

type Pages = Pick<StrayEvidence, "pages" | "pageCount" | "headline" | "metaTitle" | "metaAuthor" | "metaSubject" | "ocr">;

interface Line {
  text: string;
  font?: { size?: number };
}

function ocr(page: mupdf.PDFPage | mupdf.Page, dir: string): string {
  const png = path.join(dir, "page.png");
  // About 200 dots an inch for an ordinary page; a page scanned at a huge size is held to 2,400 wide.
  const [x0, , x1] = page.getBounds();
  const scale = Math.min(200 / 72, 2400 / Math.max(1, x1 - x0));
  const pixmap = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceGray, false);
  fs.writeFileSync(png, pixmap.asPNG());
  pixmap.destroy();
  const r = spawnSync("tesseract", [png, "stdout"], { encoding: "utf8", timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : "";
}

/** Null when the file is not a PDF that can be opened. */
export function readFirstPages(bytes: Uint8Array): Pages | null {
  let doc: mupdf.Document;
  try {
    doc = mupdf.Document.openDocument(bytes, "application/pdf");
  } catch {
    return null;
  }
  try {
    if (doc.needsPassword()) return null;
    const pageCount = doc.countPages();
    const pages: string[] = [];
    let headline = "";
    for (let n = 0; n < Math.min(PAGES, pageCount); n++) {
      const page = doc.loadPage(n);
      const st = page.toStructuredText("preserve-whitespace");
      const blocks = (JSON.parse(st.asJSON()) as { blocks: Array<{ lines?: Line[] }> }).blocks;
      const lines = blocks.flatMap((b) => b.lines ?? []).filter((l) => l.text.trim());
      pages.push(lines.map((l) => l.text.trim()).join("\n").normalize("NFKC"));
      if (n === 0) {
        const size = (l: Line) => Math.round(l.font?.size ?? 0);
        // A drop capital or a logo is large too: the title has some length.
        const sizes = [...new Set(lines.map(size))].sort((a, b) => b - a);
        for (const s of sizes) {
          const large = lines.filter((l) => size(l) === s);
          const t = large.map((l) => l.text.trim()).join(" ");
          if (t.length >= 8) {
            // More lines than a title has: the page is all of one size, which says nothing of its title.
            headline = large.length > 7 ? "" : t.slice(0, 250);
            break;
          }
        }
      }
      st.destroy();
      page.destroy();
    }
    const meta = (k: string) => doc.getMetaData(k)?.trim() || undefined;
    const out: Pages = { pages, pageCount, headline: headline || undefined, metaTitle: meta("info:Title"), metaAuthor: meta("info:Author"), metaSubject: meta("info:Subject") };
    if (pages.join("").length < SCAN_BELOW) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lit-ocr-"));
      try {
        const read: string[] = [];
        for (let n = 0; n < Math.min(PAGES, pageCount); n++) {
          const page = doc.loadPage(n);
          read.push(ocr(page, dir));
          page.destroy();
        }
        if (read.join("").trim().length > pages.join("").length) return { ...out, pages: read, headline: undefined, ocr: true };
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    return out;
  } catch {
    return null;
  } finally {
    doc.destroy();
  }
}
