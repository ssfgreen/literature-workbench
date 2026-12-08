import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ConvertPdfOptions, PdfConverter } from "./converter.ts";
import { countPdfPagesMupdf } from "./mupdfConverter.ts";

export interface ExternalConverterOptions {
  kind: "pymupdf4llm" | "command";
  command?: string;
  timeoutMs?: number;
}

export function splitCommandArgs(command: string): string[] {
  const args: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        cur += command[++i];
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur.length) {
        args.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur.length) args.push(cur);
  return args;
}

export function defaultPymupdfScriptPath(): string {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const monorepoPath = path.resolve(dir, "../../../../python/pdf_to_markdown.py");
  if (fs.existsSync(monorepoPath)) return monorepoPath;
  const pkgPath = path.resolve(dir, "../../python/pdf_to_markdown.py");
  if (fs.existsSync(pkgPath)) return pkgPath;
  return monorepoPath;
}

export class ExternalConverter implements PdfConverter {
  readonly name: string;
  readonly kind: "pymupdf4llm" | "command";
  readonly commandTemplate?: string;
  readonly timeoutMs: number;

  constructor(options: ExternalConverterOptions) {
    this.kind = options.kind;
    this.name = options.kind;
    this.timeoutMs = options.timeoutMs ?? 15 * 60_000;
    if (options.kind === "command") {
      const cmd = options.command?.trim();
      if (!cmd) {
        throw new Error('pdf.converter is "command" but pdf.command is not configured');
      }
      this.commandTemplate = cmd;
    }
  }

  /** Resolved base command tokens for batch callers (`zoteroIngest.ts`) when not using `{input}` templates. */
  getCommandTokens(): string[] {
    if (this.kind === "pymupdf4llm") {
      return ["uv", "run", defaultPymupdfScriptPath()];
    }
    return splitCommandArgs(this.commandTemplate!);
  }

  hasTemplatePlaceholders(): boolean {
    return Boolean(this.commandTemplate && /\{(?:input|pdf|output|out_?dir)\}/i.test(this.commandTemplate));
  }

  async countPages(pdfPath: string): Promise<number | null> {
    return countPdfPagesMupdf(pdfPath);
  }

  async convertToMarkdown(pdfPath: string, opts: ConvertPdfOptions = {}): Promise<string> {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "lit-pdf-ext-"));
    const stem = path.basename(pdfPath, path.extname(pdfPath));
    const expectedOutFile = path.join(tempDir, `${stem}.md`);

    try {
      let cmd: string;
      let args: string[];
      let outputFile = expectedOutFile;

      if (this.kind === "command" && this.hasTemplatePlaceholders()) {
        const customOutFile = path.join(tempDir, "output.md");
        const usesOutputFile = /\{output\}/i.test(this.commandTemplate!);
        outputFile = usesOutputFile ? customOutFile : expectedOutFile;
        const tokens = splitCommandArgs(this.commandTemplate!).map((tok) =>
          tok
            .replace(/\{input\}|\{pdf\}/gi, pdfPath)
            .replace(/\{output\}/gi, customOutFile)
            .replace(/\{out_?dir\}/gi, tempDir)
            .replace(/\{max_pages\}/gi, opts.maxPages && opts.maxPages > 0 ? String(Math.floor(opts.maxPages)) : "")
        ).filter((t) => t.length > 0);
        if (!tokens.length) {
          throw new Error("Configured pdf.command produced an empty command");
        }
        [cmd, ...args] = tokens;
      } else {
        const extraArgs: string[] = [];
        if (opts.maxPages !== undefined && opts.maxPages > 0) {
          extraArgs.push("--max-pages", String(Math.floor(opts.maxPages)));
        }
        if (opts.noFigureOcr) {
          extraArgs.push("--no-figure-ocr");
        }
        const [baseCmd, ...baseArgs] = this.getCommandTokens();
        cmd = baseCmd;
        args = [...baseArgs, pdfPath, "-o", tempDir, "--no-flatten", "--keep-duplicates", ...extraArgs];
      }

      const res = spawnSync(cmd, args, {
        encoding: "utf8",
        timeout: this.timeoutMs,
        maxBuffer: 64 * 1024 * 1024,
      });

      if (res.error) {
        throw new Error(`External PDF converter (${this.name}) failed to run: ${res.error.message}`);
      }
      if (fs.existsSync(outputFile)) {
        return fs.readFileSync(outputFile, "utf8");
      }
      const produced = fs.readdirSync(tempDir).find((f) => f.toLowerCase().endsWith(".md"));
      if (produced) {
        return fs.readFileSync(path.join(tempDir, produced), "utf8");
      }
      const details = `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim().slice(0, 400);
      throw new Error(
        `External PDF converter (${this.name}) produced no Markdown (exit ${res.status})${details ? `: ${details}` : ""}`
      );
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
}
