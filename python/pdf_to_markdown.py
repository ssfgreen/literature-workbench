# /// script
# requires-python = ">=3.10"
# dependencies = ["pymupdf>=1.26", "pymupdf4llm>=0.2", "pytesseract>=0.3.10", "pillow>=10"]
# ///
"""Convert paper PDFs into single, self-contained Markdown files.

Body text, headings, native tables and references come from pymupdf4llm (layout mode,
which also OCRs scanned pages). Every picture region pymupdf4llm detects is replaced
in-place by its recovered text: the PDF text layer inside the region when there is one
(vector figures), otherwise Tesseract OCR of the region rendered at high resolution.
Recovered words are laid out by position and emitted as

  * a Markdown table, when the words fall into aligned rows and columns;
  * a paragraph, when they read as prose;
  * a fenced block that keeps the approximate 2-D layout, for diagrams.

Usage:
    uv run pdf_to_markdown.py INPUT [INPUT ...] [-o OUT_DIR] [--combine FILE] [--force]
                              [--dry-run] [--keep-duplicates] [--max-pages N] [--no-figure-ocr]
                              [--workers N]

INPUT may be PDF files or directories (searched recursively). Each PDF becomes one
.md file in OUT_DIR, mirroring the input directory structure. Before converting, PDFs
that are the same paper as another (identical file, identical opening text, or same DOI
with near-identical opening text) are reported and deleted, keeping the copy that is
already converted (else the oldest). Requires the
`tesseract` binary on PATH (macOS: `brew install tesseract`; Debian: `apt install
tesseract-ocr`).
"""

from __future__ import annotations

import argparse
import datetime as dt
import difflib
import hashlib
import json
import os
import re
import shutil
import statistics
import sys
import tempfile
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass
from pathlib import Path

import pymupdf
import pymupdf4llm
import pytesseract
from PIL import Image, ImageOps

OCR_DPI = 300
MIN_OCR_CONF = 55
MIN_FIGURE_AREA = 3000  # pt^2; smaller pictures (logos, icons) are dropped if textless
IMAGE_REF = re.compile(r"!\[[^\]]*\]\(([^)]+?-(\d{4})-(\d+)\.\w+)\)")


@dataclass
class Word:
    x0: float
    y0: float
    x1: float
    y1: float
    text: str

    @property
    def yc(self) -> float:
        return (self.y0 + self.y1) / 2

    @property
    def h(self) -> float:
        return self.y1 - self.y0


# --------------------------------------------------------------------------- words


def text_layer_words(page: pymupdf.Page, bbox) -> list[Word]:
    """Words from the PDF's own text layer that lie inside bbox (vector figures)."""
    clip = pymupdf.Rect(bbox)
    words = []
    for x0, y0, x1, y1, text, *_ in page.get_text("words", clip=clip):
        if pymupdf.Rect(x0, y0, x1, y1).intersect(clip).get_area() > 0.5 * (x1 - x0) * (y1 - y0):
            words.append(Word(x0, y0, x1, y1, text))
    return words


def ocr_words(page: pymupdf.Page, bbox) -> list[Word]:
    """Tesseract words for the region, in page coordinates (points)."""
    clip = pymupdf.Rect(bbox)
    pix = page.get_pixmap(clip=clip, dpi=OCR_DPI)
    img = ImageOps.autocontrast(Image.frombytes("RGB", (pix.width, pix.height), pix.samples).convert("L"))
    scale = clip.width / pix.width
    words: list[Word] = []
    # psm 11 finds sparse text (diagrams, charts); psm 6 keeps dense blocks (tables, prose).
    # Keep the pass with more confident text, then add psm-11 words it missed.
    passes = []
    for psm in (6, 11):
        data = pytesseract.image_to_data(img, config=f"--psm {psm}", output_type=pytesseract.Output.DICT)
        found = []
        for i, text in enumerate(data["text"]):
            text = text.strip()
            conf = float(data["conf"][i])
            if not text or conf < MIN_OCR_CONF or not re.search(r"[A-Za-z0-9]", text):
                continue
            if len(text) == 1 and not text.isalnum():
                continue
            # Short letter strings are the usual OCR noise on chart marks and icons.
            if len(text) <= 3 and not text.isdigit() and conf < 80:
                continue
            l, t, w, h = (data[k][i] for k in ("left", "top", "width", "height"))
            found.append(Word(clip.x0 + l * scale, clip.y0 + t * scale,
                              clip.x0 + (l + w) * scale, clip.y0 + (t + h) * scale, text))
        passes.append(found)
    primary, secondary = sorted(passes, key=lambda ws: sum(len(w.text) for w in ws), reverse=True)
    for w in primary + secondary:
        if not any(_overlaps(w, o) for o in words):
            words.append(w)
    return words


def _overlaps(a: Word, b: Word) -> bool:
    ix = min(a.x1, b.x1) - max(a.x0, b.x0)
    iy = min(a.y1, b.y1) - max(a.y0, b.y0)
    return ix > 0 and iy > 0 and ix * iy > 0.4 * min((a.x1 - a.x0) * a.h, (b.x1 - b.x0) * b.h)


# ------------------------------------------------------------------------- layout


def group_rows(words: list[Word]) -> list[list[Word]]:
    med_h = statistics.median(w.h for w in words)
    rows: list[list[Word]] = []
    for w in sorted(words, key=lambda w: w.yc):
        if rows and abs(w.yc - statistics.mean(x.yc for x in rows[-1])) < 0.5 * med_h:
            rows[-1].append(w)
        else:
            rows.append([w])
    return [sorted(r, key=lambda w: w.x0) for r in rows]


def split_cells(row: list[Word], gap: float) -> list[list[Word]]:
    cells = [[row[0]]]
    for w in row[1:]:
        if w.x0 - cells[-1][-1].x1 > gap:
            cells.append([w])
        else:
            cells[-1].append(w)
    return cells


def as_table(rows: list[list[Word]], med_h: float) -> list[list[str]] | None:
    """Return a grid of cell strings if the rows align into columns, else None."""
    gap = 1.1 * med_h
    row_cells = [split_cells(r, gap) for r in rows]
    multi = [rc for rc in row_cells if len(rc) >= 2]
    if len(multi) < 3 or len(multi) < 0.5 * len(row_cells):
        return None
    # Column anchors: cluster the x-centres of all cells.
    centres = sorted((c[0].x0 + c[-1].x1) / 2 for rc in multi for c in rc)
    cols: list[list[float]] = [[centres[0]]]
    for x in centres[1:]:
        if x - statistics.mean(cols[-1]) < 1.5 * med_h:
            cols[-1].append(x)
        else:
            cols.append([x])
    # Keep columns supported by several rows; sparse ones are noise.
    anchors = [statistics.mean(c) for c in cols if len(c) >= max(2, 0.25 * len(multi))]
    if not 2 <= len(anchors) <= 20:
        return None
    grid = []
    hits = 0
    for rc in row_cells:
        line = [""] * len(anchors)
        for c in rc:
            xc = (c[0].x0 + c[-1].x1) / 2
            j = min(range(len(anchors)), key=lambda k: abs(anchors[k] - xc))
            if abs(anchors[j] - xc) < 3 * med_h:
                hits += 1
            text = " ".join(w.text for w in c)
            line[j] = f"{line[j]} {text}".strip()
        grid.append(line)
    if hits < 0.7 * sum(len(rc) for rc in row_cells):
        return None
    # Box-and-arrow diagrams also form loose columns; real tables are mostly filled.
    filled = sum(1 for row in grid for c in row if c)
    if filled < 0.55 * len(grid) * len(anchors):
        return None
    return grid


def render_table(grid: list[list[str]]) -> str:
    esc = [[c.replace("|", "\\|") for c in row] for row in grid]
    header, body = esc[0], esc[1:]
    lines = ["| " + " | ".join(header) + " |", "|" + "---|" * len(header)]
    lines += ["| " + " | ".join(r) + " |" for r in body]
    return "\n".join(lines)


def render_layout(rows: list[list[Word]], med_h: float, x_origin: float) -> str:
    """Plain-text rendering that keeps the approximate 2-D placement of the words."""
    char_w = 0.5 * med_h
    out = []
    prev_y = None
    for r in rows:
        y = statistics.mean(w.yc for w in r)
        if prev_y is not None and y - prev_y > 2.2 * med_h:
            out.append("")
        prev_y = y
        line = ""
        for w in r:
            col = min(int((w.x0 - x_origin) / char_w), 140)
            line += (" " * max(col - len(line), 1 if line else 0)) + w.text
        out.append(line.rstrip())
    return "\n".join(out)


def looks_like_prose(rows: list[list[Word]], med_h: float) -> bool:
    long_rows = [r for r in rows if len(r) >= 6 and len(split_cells(r, 1.1 * med_h)) == 1]
    return len(long_rows) >= max(2, 0.6 * len(rows))


def dehyphenate(lines: list[str]) -> str:
    text = ""
    for ln in lines:
        if text.endswith("-") and ln[:1].islower():
            text = text[:-1] + ln
        else:
            text = f"{text} {ln}".strip()
    return text


def describe_region(page: pymupdf.Page, bbox) -> str:
    """Markdown for one picture region, or '' if nothing worth keeping."""
    rect = pymupdf.Rect(bbox)
    words = text_layer_words(page, rect)
    source = "PDF text layer"
    if len(words) < 3:
        words = ocr_words(page, rect)
        source = "OCR"
    pno = page.number + 1
    if not words:
        if rect.get_area() < MIN_FIGURE_AREA:
            return ""
        return f"*[Figure on p. {pno}: image with no recoverable text]*"
    rows = group_rows(words)
    med_h = statistics.median(w.h for w in words)
    if looks_like_prose(rows, med_h):
        body = dehyphenate([" ".join(w.text for w in r) for r in rows])
        kind = "text"
    elif (grid := as_table(rows, med_h)) is not None:
        body = render_table(grid)
        kind = "table"
    else:
        body = "```text\n" + render_layout(rows, med_h, rect.x0) + "\n```"
        kind = "diagram"
    return f"<!-- figure p.{pno} | {kind} | {source} -->\n**[Figure content, p. {pno} ({kind}, {source})]**\n\n{body}\n"


# ------------------------------------------------------------------ scanned pages


def is_scan(page: pymupdf.Page) -> bool:
    """True when a single image covers most of the page (a scanned page)."""
    area = page.rect.get_area()
    for img in page.get_images(full=True):
        for r in page.get_image_rects(img[0]):
            if r.get_area() > 0.5 * area:
                return True
    return False


def text_is_unusable(md: str) -> bool:
    """Missing text, or a bad hidden OCR layer with run-together words (old JSTOR scans)."""
    plain = re.sub(r"<!--.*?-->|\*\[Figure[^\]]*\]\*", "", md, flags=re.S)
    tokens = plain.split()
    if sum(len(t) for t in tokens) < 200:
        return True
    return sum(len(t) > 20 for t in tokens) > 0.05 * len(tokens)


def ocr_full_page(page: pymupdf.Page) -> str:
    """Tesseract the whole page; blank-line-separated blocks become paragraphs."""
    pix = page.get_pixmap(dpi=OCR_DPI, colorspace=pymupdf.csGRAY)
    img = Image.frombytes("L", (pix.width, pix.height), pix.samples)
    raw = pytesseract.image_to_string(img, config="--psm 3")
    paras = [dehyphenate([ln.strip() for ln in block.splitlines() if ln.strip()])
             for block in re.split(r"\n\s*\n", raw)]
    body = "\n\n".join(p for p in paras if p)
    return f"<!-- page {page.number + 1} | full-page OCR -->\n\n{body}\n"


# ---------------------------------------------------------------------- document


def clean(md: str) -> str:
    md = re.sub(r"\*\*(\s+)\*\*", r"\1", md)  # "**AI** **Design**" -> "**AI Design**"
    md = re.sub(r"_(\s+)_", r"\1", md)
    md = re.sub(r"<!-- (Start|End) of picture text -->", "", md)
    md = md.replace("ﬁ", "fi").replace("ﬂ", "fl")
    md = re.sub(r"[ \t]+\n", "\n", md)
    md = re.sub(r"\n{3,}", "\n\n", md)
    return md.strip() + "\n"


def front_matter(doc: pymupdf.Document, pdf: Path, root: Path | None) -> str:
    meta = doc.metadata or {}
    rel = pdf.relative_to(root) if root and pdf.is_relative_to(root) else pdf.name
    fields = {
        "title": meta.get("title") or pdf.stem,
        "authors": meta.get("author") or "",
        "source_pdf": str(rel),
        "pages": doc.page_count,
        "converted": dt.date.today().isoformat(),
        "converter": "pdf_to_markdown.py (pymupdf4llm + tesseract)",
    }
    lines = ["---"] + [f"{k}: {str(v)!r}" if isinstance(v, str) else f"{k}: {v}" for k, v in fields.items()] + ["---", ""]
    return "\n".join(lines)


def convert(pdf: Path, root: Path | None, max_pages: int | None = None,
            figure_ocr: bool = True) -> tuple[str, dict]:
    """Convert one PDF. max_pages limits it to the first N pages; figure_ocr=False drops
    figures instead of reading them (scanned pages are still OCR'd in full)."""
    doc = pymupdf.open(pdf)
    # pymupdf4llm's page OCR writes a text layer into the document it is given, so
    # figure regions are read from an untouched copy.
    pristine = pymupdf.open(pdf)
    stats = {"pages": doc.page_count, "figures": 0, "ocr": 0, "tables_md": 0, "scan_pages": 0}
    extra = {}
    if max_pages is not None and max_pages < doc.page_count:
        extra["pages"] = list(range(max_pages))
        stats["pages"] = f"{max_pages}/{doc.page_count}"
    with tempfile.TemporaryDirectory() as tmp:
        chunks = pymupdf4llm.to_markdown(
            doc, page_chunks=True, write_images=figure_ocr, image_path=tmp, force_text=False,
            header=False, footer=False, show_progress=False, **extra,
        )
        parts = [front_matter(doc, pdf, root)]
        for chunk in chunks:
            pno = chunk["metadata"]["page_number"]
            boxes = {b["index"]: b["bbox"] for b in chunk.get("page_boxes", [])}
            page = pristine[pno - 1]

            def replace(m: re.Match) -> str:
                if not figure_ocr:
                    return ""
                idx = int(m.group(3))
                bbox = boxes.get(idx)
                if bbox is None:
                    return ""
                out = describe_region(page, bbox)
                if out:
                    stats["figures"] += 1
                    stats["ocr"] += "(OCR" in out or ", OCR)" in out
                return f"\n{out}\n"

            text = IMAGE_REF.sub(replace, chunk["text"])
            if is_scan(page) and text_is_unusable(text):
                text = ocr_full_page(page)
                stats["scan_pages"] += 1
            stats["tables_md"] += len(re.findall(r"^\|---", text, flags=re.M))
            parts.append(f"\n<!-- page {pno} -->\n\n{text}")
    md = clean("\n".join(parts))
    heading = re.search(r"^(#+\s*)?[^\w\n]*[\d.\s]*(references|bibliography|works cited|literature cited|notes)\b", md, re.I | re.M)
    # Headings get dropped or misread ("ReJerences"), so also count citation-shaped lines
    # ("[12] ..." or "Author, A. (2020) ...") in the last 40% of the document.
    tail = md[int(len(md) * 0.6):]
    citations = len(re.findall(r"^(- )?(\[\d+\]|[A-Z][^\n]{0,150}\(\d{4}[a-z]?[,)])", tail, re.M))
    stats["references"] = "refs" if heading else ("refs (no heading)" if citations >= 10 else "NO REFERENCES FOUND")
    return md, stats


def convert_to_file(pdf: str, root: str | None, target: str, max_pages: int | None,
                    figure_ocr: bool) -> tuple[dict | None, str]:
    """Convert one PDF and write its Markdown; returns (stats, "") or (None, error repr).

    Runs in a worker process with --workers, so it takes and returns only plain values:
    every pymupdf object is created here.
    """
    try:
        md, stats = convert(Path(pdf), Path(root) if root else None, max_pages=max_pages,
                            figure_ocr=figure_ocr)
    except Exception as exc:  # keep going; report at the end
        return None, repr(exc)
    out = Path(target)
    out.parent.mkdir(parents=True, exist_ok=True)
    # lone surrogates from a broken PDF text layer can't be encoded; replace them
    out.write_text(md, encoding="utf-8", errors="replace")
    return stats, ""


# --------------------------------------------------------------------- duplicates

DOI = re.compile(r"\b10\.\d{4,9}/[^\s\"<>]+", re.I)


@dataclass
class Fingerprint:
    sha256: str
    text: str  # normalised opening text of the paper ("" when there is no text layer)
    doi: str


def fingerprint(pdf: Path) -> Fingerprint:
    data = pdf.read_bytes()
    doc = pymupdf.open(stream=data, filetype="pdf")
    opening = " ".join(doc[i].get_text() for i in range(min(3, doc.page_count)))
    norm = re.sub(r"[^a-z0-9]+", "", opening.lower())[:4000]
    meta = doc.metadata or {}
    found = DOI.search(" ".join([meta.get("subject") or "", meta.get("keywords") or "", opening]))
    doi = found.group(0).rstrip(".,;)").lower() if found else ""
    return Fingerprint(hashlib.sha256(data).hexdigest(), norm if len(norm) >= 500 else "", doi)


def same_paper(a: Fingerprint, b: Fingerprint) -> str:
    """Reason a and b are the same paper, or '' if they are not."""
    if a.sha256 == b.sha256:
        return "identical file"
    if a.text and a.text == b.text:
        return "identical text"
    # A shared DOI alone could be a cited work on the first page, so the text must agree too.
    if a.doi and a.doi == b.doi and a.text and b.text:
        if difflib.SequenceMatcher(None, a.text[:1500], b.text[:1500]).ratio() > 0.8:
            return f"same DOI ({a.doi})"
    return ""


def find_duplicates(items: list[tuple[Path, Path | None, Path]]):
    """Split (pdf, root, md_target) items into kept items and (dup, keeper, reason) triples.

    The copy already installed (its Markdown exists) is kept; among copies that are all
    installed or all new, the oldest PDF wins, then the shortest path.
    """
    def priority(item):
        pdf, _, target = item
        return (not target.exists(), pdf.stat().st_mtime, len(str(pdf)), str(pdf))

    kept, dups = [], []
    prints: list[Fingerprint] = []
    for item in sorted(items, key=priority):
        fp = fingerprint(item[0])
        match = next(((k, r) for k, kfp in zip(kept, prints) if (r := same_paper(fp, kfp))), None)
        if match:
            dups.append((item, match[0], match[1]))
        else:
            kept.append(item)
            prints.append(fp)
    order = {id(it): i for i, it in enumerate(items)}
    return sorted(kept, key=lambda it: order[id(it)]), dups


def collect(inputs: list[str]) -> list[tuple[Path, Path | None]]:
    found = []
    for item in inputs:
        p = Path(item).expanduser().resolve()
        if p.is_dir():
            found += [(f, p) for f in sorted(p.rglob("*.pdf")) if not f.name.startswith(".")]
        elif p.suffix.lower() == ".pdf":
            found.append((p, None))
        else:
            print(f"skip (not a PDF or directory): {item}", file=sys.stderr)
    return found


def flatten(pdf: Path, library: Path) -> Path:
    """Move pdf to the top level of library (adding ' (2)' etc. on a name clash)."""
    if pdf.parent == library:
        return pdf
    dest = library / pdf.name
    n = 2
    while dest.exists():
        dest = library / f"{pdf.stem} ({n}){pdf.suffix}"
        n += 1
    shutil.move(pdf, dest)
    return dest


def remove_empty_dirs(top: Path, keep: Path) -> None:
    """Delete subfolders of top that hold nothing but Finder litter."""
    for d in sorted((p for p in top.rglob("*") if p.is_dir()), key=lambda p: len(p.parts), reverse=True):
        if d == keep or keep in d.parents:
            continue
        if all(f.name in {".DS_Store", "Thumbs.db"} for f in d.iterdir()):
            for f in d.iterdir():
                f.unlink()
            d.rmdir()
            print(f"removed dir {d.relative_to(top)}")


# ----------------------------------------------------------------- index and tags

ZOTERO_NAME = re.compile(r"^(?P<authors>.+?) - (?P<year>\d{4}|n\.d\.) - (?P<title>.+)$")
GENERATED = {"index.md", "tags.md", "ALL_PAPERS.md"}


def generated(name: str) -> bool:
    """index/tags and any --combine output (ALL_*.md)."""
    return name in GENERATED or name.startswith("ALL_")


def paper_info(md_path: Path) -> dict:
    """Authors/year/title from the Zotero-style file name, else the front matter.

    Zotero truncates long titles in file names, so the PDF's own title is preferred when
    it starts the same way.
    """
    head = md_path.read_text(encoding="utf-8")[:2000]
    title = re.search(r"^title: ['\"]?(.*?)['\"]?$", head, re.M)
    authors = re.search(r"^authors: ['\"]?(.*?)['\"]?$", head, re.M)
    m = ZOTERO_NAME.match(md_path.stem)
    if m:
        norm = lambda s: re.sub(r"[^a-z0-9]", "", s.lower())[:20]
        full = title[1] if title and norm(title[1]) == norm(m["title"]) else m["title"]
        return {"authors": m["authors"], "year": m["year"], "title": full}
    return {"authors": authors[1] if authors and authors[1] else "", "year": "",
            "title": title[1] if title else md_path.stem}


def abstract_of(md: str, limit: int = 1800) -> str:
    """The labelled abstract (or executive summary), else the first long prose paragraph."""
    body = re.sub(r"^---.*?---", "", md, count=1, flags=re.S)
    body = re.sub(r"<!--.*?-->|\*\*\[Figure content[^\n]*|```.*?```|<[^>]+>", "", body, flags=re.S)
    # A label starts its line (after Markdown markers; "_Abstract_" is common), never a table row.
    m = re.search(r"^[#*_>\s]*(abstract|executive summary)(?![A-Za-z])[\s*_:#.—-]*",
                  body[: len(body) // 3], re.I | re.M)
    if m:
        text = body[m.end():]
        stop = re.search(r"^#+\s|\n\W*(1\.?\s+)?introduction\b|\bkeywords?\b", text[200:], re.I | re.M)
        if stop:
            text = text[: 200 + stop.start()]
    else:
        paras = [p for p in re.split(r"\n\s*\n", body)
                 if len(p) >= 400 and not re.match(r"\s*[#|>]", p) and p.count(". ") >= 3]
        text = paras[0] if paras else body
    return re.sub(r"\s+", " ", text).strip()[:limit]


def load_tags(out_dir: Path) -> dict[str, list[str]]:
    path = out_dir / "tags.json"
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}


def link(md_name: str) -> str:
    return f"<{md_name}>"


def write_index_and_tags(out_dir: Path, library: Path | None) -> None:
    papers = sorted(p for p in out_dir.glob("*.md") if not generated(p.name))
    tags = load_tags(out_dir)
    rows = []
    for p in papers:
        info = paper_info(p)
        pdf = (library / f"{p.stem}.pdf") if library else None
        pdf_link = f"[pdf]({link(os.path.relpath(pdf, out_dir))})" if pdf and pdf.exists() else ""
        t = ", ".join(f"`{x}`" for x in tags.get(p.stem, []))
        cell = lambda s: s.replace("|", "\\|")
        rows.append(f"| {cell(info['authors'])} | {info['year']} | [{cell(info['title'])}]({link(p.name)}) | {pdf_link} | {t} |")
    untagged = [p.stem for p in papers if p.stem not in tags]
    index = [
        "# Paper index", "",
        f"{len(papers)} papers. Tags are suggestions from each abstract; see [tags.md](tags.md)."
        + (f" {len(untagged)} not yet tagged." if untagged else ""), "",
        "| Authors | Year | Title | PDF | Tags |", "|---|---|---|---|---|", *rows, "",
    ]
    (out_dir / "index.md").write_text("\n".join(index), encoding="utf-8")

    by_tag: dict[str, list[Path]] = {}
    for p in papers:
        for t in tags.get(p.stem, []):
            by_tag.setdefault(t, []).append(p)
    lines = ["# Tags", "", "Suggested from each paper's abstract (stored in `tags.json`; edit there).", ""]
    lines += [f"- [{t}](#{t}) ({len(ps)})" for t, ps in sorted(by_tag.items())]
    for t, ps in sorted(by_tag.items()):
        lines += ["", f"## {t}", ""]
        for p in ps:
            info = paper_info(p)
            lines.append(f"- [{info['authors']} ({info['year'] or 'n.d.'}). {info['title']}]({link(p.name)})")
    if untagged:
        lines += ["", "## untagged", ""] + [f"- [{s}]({link(s + '.md')})" for s in untagged]
    (out_dir / "tags.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    stale = sorted(set(tags) - {p.stem for p in papers})
    print(f"index       {out_dir / 'index.md'} ({len(papers)} papers, {len(untagged)} untagged)")
    if stale:
        print(f"note        tags.json has entries with no paper: {stale}")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("inputs", nargs="+", help="PDF files and/or directories")
    ap.add_argument("-o", "--out", default=None, help="output directory (default: <first input dir>/_markdown)")
    ap.add_argument("--combine", default=None, help="also write every paper into this single .md file")
    ap.add_argument("--force", action="store_true", help="reconvert even if the .md is newer than the PDF")
    ap.add_argument("--dry-run", action="store_true",
                    help="report duplicates and what would be converted; delete and write nothing")
    ap.add_argument("--keep-duplicates", action="store_true",
                    help="skip duplicate PDFs without deleting them")
    ap.add_argument("--no-flatten", action="store_true",
                    help="leave PDFs in subfolders (default: move them to the top of the input folder)")
    ap.add_argument("--abstracts", choices=["untagged", "all"], default=None,
                    help="print abstracts (for tagging) of untagged or all papers, then exit")
    ap.add_argument("--max-pages", type=int, default=None, metavar="N",
                    help="convert only the first N pages of each PDF (fast path for abstracts)")
    ap.add_argument("--no-figure-ocr", action="store_true",
                    help="drop figures instead of rendering and OCRing them; scanned pages are still OCR'd")
    ap.add_argument("--workers", type=int, default=1, metavar="N",
                    help="convert up to N PDFs at a time in separate processes (default 1)")
    args = ap.parse_args()
    if args.max_pages is not None and args.max_pages < 1:
        ap.error("--max-pages must be at least 1")
    if args.workers < 1:
        ap.error("--workers must be at least 1")

    first = Path(args.inputs[0]).expanduser().resolve()
    out_dir = Path(args.out).expanduser().resolve() if args.out else (first if first.is_dir() else first.parent) / "_markdown"
    library = first if first.is_dir() and len(args.inputs) == 1 else None

    if args.abstracts:
        tags = load_tags(out_dir)
        for p in sorted(out_dir.glob("*.md")):
            if generated(p.name) or (args.abstracts == "untagged" and p.stem in tags):
                continue
            print(f"### {p.stem}\n{abstract_of(p.read_text(encoding='utf-8'))}\n")
        return 0

    pdfs = collect(args.inputs)
    if not pdfs:
        print("no PDFs found", file=sys.stderr)
        return 1
    # Output is flat: one <pdf stem>.md per paper directly in out_dir.
    items = [(pdf, root, out_dir / f"{pdf.stem}.md") for pdf, root in pdfs if out_dir not in pdf.parents]

    items, dups = find_duplicates(items)
    for (pdf, _, target), (keeper, _, keeper_target), reason in dups:
        # Output is flat, so a same-named duplicate shares the keeper's .md: never delete that.
        own_md = target.exists() and target != keeper_target
        if args.dry_run:
            action = "would remove PDF" + (" and its .md" if own_md else "")
        elif args.keep_duplicates:
            action = "skipped (kept on disk)"
        else:
            action = "removed PDF" + (" and its .md" if own_md else "")
            pdf.unlink()
            if own_md:
                target.unlink()
        print(f"duplicate   {pdf}\n            already installed as {keeper} [{reason}]: {action}")

    if library and not args.no_flatten and not args.dry_run:
        moved = []
        for pdf, root, target in items:
            new = flatten(pdf, library)
            if new != pdf:
                print(f"moved       {pdf.relative_to(library)} -> {new.name}")
            moved.append((new, library, out_dir / f"{new.stem}.md"))
        items = moved
        remove_empty_dirs(library, keep=out_dir)

    failures = 0
    written = []
    todo = []  # (rel, job args) in input order
    for pdf, root, target in items:
        rel = pdf.relative_to(root) if root else Path(pdf.name)
        written.append(target)
        if target.exists() and not args.force and target.stat().st_mtime > pdf.stat().st_mtime:
            todo.append((rel, None))
            continue
        if args.dry_run:
            todo.append((rel, "dry-run"))
            continue
        todo.append((rel, (str(pdf), str(root) if root else None, str(target), args.max_pages,
                           not args.no_figure_ocr)))

    jobs = [job for _, job in todo if isinstance(job, tuple)]
    pool = ProcessPoolExecutor(max_workers=min(args.workers, len(jobs))) if args.workers > 1 and len(jobs) > 1 else None
    # With workers the PDFs convert in parallel, but every line is printed here, in input order,
    # exactly as a one-by-one run prints it.
    pending = {id(job): pool.submit(convert_to_file, *job) for job in jobs} if pool else {}
    try:
        for rel, job in todo:
            if job is None:
                print(f"up to date  {rel}")
                continue
            if job == "dry-run":
                print(f"would convert {rel}")
                continue
            if pool:
                try:
                    s, err = pending[id(job)].result()
                except Exception as exc:  # the worker process died
                    s, err = None, repr(exc)
            else:
                s, err = convert_to_file(*job)
            if s is None:
                failures += 1
                print(f"FAILED      {rel}: {err}", file=sys.stderr, flush=True)
                continue
            print(f"converted   {rel}  [{s['pages']} pp, {s['figures']} figures ({s['ocr']} OCR), {s['tables_md']} tables, {s['scan_pages']} pages re-OCR'd, {s['references']}]", flush=True)
    finally:
        if pool:
            pool.shutdown(cancel_futures=True)

    if args.combine:
        combined = Path(args.combine).expanduser().resolve()
        with combined.open("w", encoding="utf-8") as fh:
            for t in written:
                if t.exists():
                    fh.write(f"\n\n<!-- ===== {t.relative_to(out_dir)} ===== -->\n\n")
                    fh.write(t.read_text(encoding="utf-8"))
        print(f"combined    {combined}")

    if library and not args.dry_run:
        # A full-library run owns out_dir: drop Markdown whose PDF is gone, and old subfolders.
        keep = set(written)
        for md in sorted(out_dir.rglob("*.md")):
            if md not in keep and not (md.parent == out_dir and generated(md.name)):
                md.unlink()
                print(f"stale md    removed {md.relative_to(out_dir)}")
        remove_empty_dirs(out_dir, keep=out_dir / "__none__")
        write_index_and_tags(out_dir, library)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
