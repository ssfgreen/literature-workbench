---
name: pdf-to-markdown
description: Maintain the paper library in pdf/ - remove duplicate PDFs, flatten it to one folder, convert each paper to a self-contained Markdown file (text, tables, references, OCR'd figures), keep index.md and abstract-based tags (tags.md) current, and build the related-work reading list of works the papers cite but the library lacks. Use when papers are added to pdf, or when asked to turn papers/PDFs into markdown, find duplicates, tag/index the literature, or find related work to read.
---

# Paper library: PDF to Markdown, dedup, index, tags

Default converter: `lit` uses the built-in pure-TypeScript MuPDF WASM converter (`pdf.converter: "builtin-ts"` in `lit.config.yaml`), which requires no Python or external binaries.

Optional Python converter (when opting into `pdf.converter: "pymupdf4llm"` or running standalone): `python/pdf_to_markdown.py` (PEP 723 inline deps, so `uv run` builds its own environment). Needs the `tesseract` binary on PATH (macOS `brew install tesseract`; Debian/Ubuntu `sudo apt-get install -y tesseract-ocr`).

## Layout

Paths are relative to your corpus repository root; run commands from there.

```
pdf/
  <Author> - <Year> - <Title>.pdf      all PDFs, flat (no subfolders)
_markdown/
  <same stem>.md                       one per paper
  index.md                             table of every paper: authors, year, title, pdf, tags
  tags.md                              one section per tag, linking to the papers
  tags.json                            the tag data (source of truth; edited by Claude/user)
  ALL_PAPERS.md                        every paper concatenated
_related_work/                         historical related-work data (superseded by lit refs/prisma)
related_work_candidates.md             the related-work reading list
```

New PDFs dropped in the repo root go into `pdf/` first (`mv ./*.pdf pdf/`).

## Workflow when papers are added (pymupdf4llm / standalone Python mode)

1. **Dry run first** so the user sees what will be deleted or moved:
   ```bash
   uv run python/pdf_to_markdown.py pdf \
       -o _markdown --dry-run
   ```
2. **Run** (dedup, flatten, convert, prune, index):
   ```bash
   uv run python/pdf_to_markdown.py pdf \
       -o _markdown --combine _markdown/ALL_PAPERS.md
   ```
   Report every `duplicate`, `moved`, `removed dir` and `stale md` line to the user.
3. **Tag the new papers.** Print the abstracts of papers not yet in `tags.json`:
   ```bash
   uv run python/pdf_to_markdown.py pdf \
       -o _markdown --abstracts untagged
   ```
   Read each abstract (open the .md when the extracted abstract is poor) and add an entry to
   `_markdown/tags.json`, keyed by the file stem: `"<stem>": ["tag", ...]`.
   - Reuse the existing vocabulary in `tags.json` first; add a new tag only when no existing
     one fits, and only if it is likely to apply to other papers.
   - 3 to 5 tags per paper: topic tags plus at most one `method-*` tag (e.g. `method-rct`,
     `method-interviews`, `method-survey`, `method-user-study`, `method-review`,
     `method-position-paper`, `method-system`).
   - Lowercase kebab-case.
   Edit `tags.json` directly (Edit tool), then rerun step 2 (fast when nothing is new) to
   regenerate `index.md` and `tags.md`.

## Related-work candidates (reading list of works the library cites but lacks)

The legacy `related_work.py` script has been superseded by the TypeScript CLI commands (`src/localRefs.ts`, `src/prisma.ts`, `src/candidates.ts`):
- `lit refs from-markdown` — extract citation edges from converted Markdown reference lists
- `lit prisma <run-protocol|summary|report>` — run reproducible PRISMA-S searches and reports
- `lit candidates link` / `lit candidates list` — rank and review candidate works against the corpus

## What the script does, in order

1. **Duplicate filter.** Every PDF is fingerprinted (file SHA-256, normalised text of its
   first three pages, DOI). Two PDFs are the same paper if the file is identical, the opening
   text is identical (catches re-downloads and Zotero-modified copies), or they share a DOI and
   their opening text is ≥80% similar. The copy already converted is kept, else the oldest.
   Each duplicate is reported with the copy it matches, then **its PDF is deleted** and no
   Markdown is made. `--dry-run` changes nothing; `--keep-duplicates` skips without deleting.
   Different editions (arXiv preprint vs published version) have different text and are not
   treated as duplicates.
2. **Flatten.** PDFs in subfolders move to the top of `pdf/` (a name clash with a
   different paper gets ` (2)`), and emptied subfolders are removed. `--no-flatten` disables
   this. Flattening and pruning only happen when a single directory is given as input.
3. **Convert** each new or changed PDF (others are `up to date`; `--force` reconverts all).
4. **Prune** Markdown in `_markdown/` whose PDF no longer exists.
5. **Index**: rewrite `index.md` and `tags.md` from the Markdown files and `tags.json`.
   Titles come from the Zotero-style file name `Author - Year - Title`, replaced by the PDF's
   own title when Zotero truncated it.

## What each paper's Markdown contains

1. YAML front matter: title, authors (from PDF metadata, may be empty), source PDF, pages.
2. `<!-- page N -->` markers so quotes can be traced back to a page.
3. Body text, headings, lists and native tables from pymupdf4llm's layout mode (running
   headers/footers dropped).
4. Every picture region replaced in place by `**[Figure content, p. N (kind, source)]**`:
   `source` is `PDF text layer` (vector figure; exact) or `OCR` (raster; Tesseract, 300 dpi);
   `kind` is `table` (aligned, well-filled grid → Markdown table), `text` (prose the layout
   model mistook for a picture) or `diagram` (fenced block keeping the 2-D label placement).
5. Scanned pages whose text is missing or run together (old JSTOR scans carry a bad hidden
   OCR layer) are OCR'd whole: `<!-- page N | full-page OCR -->`.
6. References as in the paper. The log says `refs`, `refs (no heading)` (≥10 citation-shaped
   lines near the end) or `NO REFERENCES FOUND` (look at that paper).

## Caveats

- OCR'd figure content is approximate: numbers inside coloured markers (heatmaps), rotated
  labels and handwriting are often missed. Quote figure values from the PDF.
- Ligature loss in a PDF's own text layer (e.g. "artifcial") is inherited. Highlights the
  user made in a PDF come through as `<mark>` tags and can split words ("f i rst").
- The Markdown is a reading/search aid; verbatim quotations still get checked against the PDF.
- Tags are suggestions from abstracts, not a coding scheme; the user may edit `tags.json`.

## Tuning (top of the script)

`OCR_DPI` (300), `MIN_OCR_CONF` (55), `MIN_FIGURE_AREA` (3000 pt²). Table detection needs ≥3
multi-cell rows, 2 to 20 columns and ≥55% of grid cells filled; otherwise the region falls back
to the layout-preserving diagram block.
