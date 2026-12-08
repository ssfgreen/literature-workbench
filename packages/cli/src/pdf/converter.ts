import { loadLitConfig } from "../litConfig.ts";
import type { LitConfig, PdfConverterKind } from "../litConfig.ts";
import { ExternalConverter } from "./externalConverter.ts";
import { MupdfConverter } from "./mupdfConverter.ts";

export interface ConvertPdfOptions {
  maxPages?: number;
  noFigureOcr?: boolean;
  title?: string;
}

export interface LocatedQuote {
  quote: string;
  /** 0-based PDF page index. */
  pageIndex: number;
  /** Bounding boxes `[x1, y1, x2, y2]` in PDF bottom-left-origin coordinates (Zotero-compatible). */
  rects: number[][];
}

export interface PdfConverter {
  name: string;
  countPages(pdfPath: string): Promise<number | null>;
  convertToMarkdown(pdfPath: string, opts?: ConvertPdfOptions): Promise<string>;
  locateQuotes?(pdfPath: string, quotes: string[]): Promise<Array<LocatedQuote | null>>;
}

/**
 * Resolve the configured `PdfConverter` implementation.
 * Defaults to `"builtin-ts"` (`MupdfConverter`, pure TypeScript via `mupdf` WASM),
 * with `"pymupdf4llm"` and `"command"` available as opt-in external adapters via `lit.config.yaml`.
 */
export function getPdfConverter(config?: LitConfig): PdfConverter {
  const cfg = config ?? loadLitConfig();
  const kind: PdfConverterKind = cfg.pdf?.converter ?? "builtin-ts";

  if (kind === "builtin-ts") {
    return new MupdfConverter();
  }
  if (kind === "pymupdf4llm") {
    return new ExternalConverter({ kind: "pymupdf4llm" });
  }
  if (kind === "command") {
    return new ExternalConverter({ kind: "command", command: cfg.pdf?.command });
  }

  throw new Error(`Unsupported pdf.converter: ${String(kind)}`);
}

export { MupdfConverter } from "./mupdfConverter.ts";
export { ExternalConverter } from "./externalConverter.ts";
