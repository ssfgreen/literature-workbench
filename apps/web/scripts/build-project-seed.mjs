// Builds a project seed JSON from a reading-list Markdown file.
//
//   node scripts/build-project-seed.mjs --source <path.md> --out <path.json> [--id <id>] [--title <title>] [--tag <tag>] [--check]
//
// Entry ids are preserved across rebuilds when --out already exists: any entry with the same DOI, arXiv id, URL,
// or normalised title keeps its id.
import fs from "node:fs";
import path from "node:path";
import { parseReadingList } from "./lib/parseReadingList.mjs";

function parseArgs(argv) {
  const opts = { check: false, source: "", out: "", id: "", title: "", tag: "" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") opts.check = true;
    else if (a === "--source") opts.source = argv[++i] ?? "";
    else if (a === "--out") opts.out = argv[++i] ?? "";
    else if (a === "--id") opts.id = argv[++i] ?? "";
    else if (a === "--title") opts.title = argv[++i] ?? "";
    else if (a === "--tag") opts.tag = argv[++i] ?? "";
  }
  return opts;
}

export function buildProjectSeed({ sourcePath, outPath, id, title, readingListTag, overrides = {}, check = false }) {
  const text = fs.readFileSync(sourcePath, "utf8");
  const resolvedId = id || path.basename(outPath, path.extname(outPath));
  const resolvedTitle = title || resolvedId;
  const resolvedTag = readingListTag || resolvedId;
  let previous;
  if (fs.existsSync(outPath)) {
    previous = JSON.parse(fs.readFileSync(outPath, "utf8"));
  }
  const seed = parseReadingList(text, {
    previous,
    overrides,
    id: resolvedId,
    title: resolvedTitle,
    readingListTag: resolvedTag,
  });
  const json = `${JSON.stringify(seed, null, 2)}\n`;
  if (check) {
    if (!fs.existsSync(outPath) || fs.readFileSync(outPath, "utf8") !== json) {
      throw new Error(`${outPath} differs from a fresh parse of ${sourcePath}.`);
    }
    return { seed, changed: false };
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, json, "utf8");
  return { seed, changed: true };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.source || !opts.out) {
    console.error("Usage: node scripts/build-project-seed.mjs --source <path.md> --out <path.json> [--id <id>] [--title <title>] [--tag <tag>] [--check]");
    process.exit(2);
  }
  const res = buildProjectSeed({
    sourcePath: path.resolve(opts.source),
    outPath: path.resolve(opts.out),
    id: opts.id,
    title: opts.title,
    readingListTag: opts.tag,
    check: opts.check,
  });
  console.log(opts.check ? `${opts.out} is up to date.` : `${opts.out}: ${res.seed.entries.length} entries`);
}
