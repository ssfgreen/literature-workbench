# /// script
# requires-python = ">=3.10"
# dependencies = ["pymupdf>=1.26"]
# ///
"""Find passages of text in a PDF and give their position the way Zotero stores a highlight.

Used by `lit zotero push-highlights` to turn a highlight made on a paper's abstract in the viewer
into a real Zotero annotation on the paper's PDF.

    uv run python/locate_quotes.py request.json > result.json

request.json: {"pdf": "/path/file.pdf",
               "quotes": [{"id": "...", "quote": "...", "near_page": 0, "occurrence": 0}]}
(`occurrence`: which occurrence of the quote in the abstract was highlighted, counting from 0)
result: [{"id", "found": true, "page_index", "page_label", "rects", "sort_index", "score"}
         | {"id", "found": false, "reason"}]

A quote is matched word by word, ignoring case, punctuation, ligatures and line-end hyphenation, so the
abstract a catalogue holds (from OpenAlex, say) still matches the publisher's typeset PDF. Words are read
in PyMuPDF's block order (a column at a time), not sorted by position, so two-column pages do not
interleave. A match needs MIN_SCORE of the quote's words in order within one page, scored against the
longer of the quote and the matched span, so words the PDF adds count against it. A quote of fewer than
SHORT words must match word for word and is only looked for within a page of `near_page` (the abstract's
page), where an abstract is; a longer one is looked for there first, then everywhere. A quote that runs
over a page break is not placed (reason "not_found").

Rects are in PDF user space (origin bottom left), one per line, as Zotero's annotationPosition wants
them; sort_index is Zotero's "page|offset|top" key.
"""

from __future__ import annotations

import json
import re
import sys
import unicodedata

import pymupdf

MIN_SCORE = 0.85
MAX_SKIP = 3  # words the PDF may add or drop between two matched words (a footnote mark, a line number)
SHORT = 6

HYPHENS = ("-", "‐", "­")
SPLIT = r"(?<=\w)[-‐‑–—/](?=\w)"
LIGATURES = {"ﬀ": "ff", "ﬁ": "fi", "ﬂ": "fl", "ﬃ": "ffi", "ﬄ": "ffl", "‐": "-", "‑": "-"}


def norm(word: str) -> str:
    w = unicodedata.normalize("NFKC", "".join(LIGATURES.get(c, c) for c in word)).lower()
    return re.sub(r"[^\w]", "", w)


def tokens(text: str) -> list[str]:
    return [t for t in (norm(w) for w in re.split(r"\s+|" + SPLIT, text)) if t]


def join_hyphens(quote: str, toks: set[str]) -> list[str]:
    """The quote's tokens, with a hyphenated word ("follow-up") as one token where the page has it so:
    page_words joins a line-end hyphen, which may be the word's own."""
    out = []
    for word in quote.split():
        whole = norm(word)
        out += [whole] if whole in toks and re.search(SPLIT, word) else tokens(word)
    return out


def page_words(page: pymupdf.Page):
    """The page's words in block order, with a hyphenated line end joined to the next line's word."""
    # x0, y0, x1, y1, word, block, line, word_no
    raw = sorted(page.get_text("words"), key=lambda w: (w[5], w[6], w[7]))
    out = []  # (token, [raw indices])
    i = 0
    while i < len(raw):
        w = raw[i]
        text = w[4]
        idx = [i]
        nxt = raw[i + 1] if i + 1 < len(raw) else None
        if text.endswith(HYPHENS) and nxt is not None and nxt[5] == w[5] and nxt[6] != w[6]:
            text = text.rstrip("".join(HYPHENS)) + nxt[4]
            idx.append(i + 1)
            i += 1
        for part in re.split(SPLIT, text):
            t = norm(part)
            if t:
                out.append((t, idx))
        i += 1
    return raw, out


def align(q: list[str], p: list[str], start: int, skip: int = MAX_SKIP):
    """Greedy in-order alignment of quote q against page tokens from p[start]; returns (matched, last)."""
    qi, pi, matched, last = 0, start, 0, start
    while qi < len(q) and pi < len(p):
        if q[qi] == p[pi]:
            matched += 1
            last = pi
            qi += 1
            pi += 1
            continue
        # The PDF has extra words here, or lacks one of the quote's: look a little ahead in both.
        hit = None
        for skip_p in range(0, skip + 1):
            for skip_q in range(0, skip + 1):
                if skip_p == skip_q == 0:
                    continue
                a, b = qi + skip_q, pi + skip_p
                if a < len(q) and b < len(p) and q[a] == p[b]:
                    hit = (a, b)
                    break
            if hit:
                break
        if not hit:
            break
        qi, pi = hit
    return matched, last


def _shifted(q: list[str], p: list[str], skip: int):
    """align() where the first words may differ: start at the first of q's next words found in p."""
    for skip_q in range(0, min(skip, len(q) - 1) + 1):
        for skip_p in range(0, min(skip, len(p) - 1) + 1):
            if q[skip_q] == p[skip_p]:
                return align(q[skip_q:], p, skip_p, skip)
    return 0, 0


def hits_on_page(q: list[str], toks: list[str]):
    """Every match of q on the page scoring MIN_SCORE or more, as (score, first, last), in page order."""
    short = len(q) < SHORT
    skip = 0 if short else MAX_SKIP
    found: dict[int, tuple[float, int, int]] = {}
    for k in range(1 if short else min(5, len(q))):
        # Anchor on quote word k followed by k+1 (when there is one), then extend both ways.
        for i, t in enumerate(toks):
            if t != q[k] or (k + 1 < len(q) and (i + 1 >= len(toks) or toks[i + 1] != q[k + 1])):
                continue
            start = i
            matched, last = align(q[k:], toks, start, skip)
            if k > 0 and start > 0:
                rq = q[:k][::-1]
                rp = toks[:start][::-1]
                back, back_last = align(rq, rp, 0, skip) if rq[0] == rp[0] else _shifted(rq, rp, skip)
                if back:
                    matched += back
                    start = start - 1 - back_last
            score = matched / max(len(q), last - start + 1)
            if score >= MIN_SCORE and (start not in found or found[start][0] < score):
                found[start] = (score, start, last)
    # Overlapping hits are one match: keep the best of each run.
    out: list[tuple[float, int, int]] = []
    for h in sorted(found.values(), key=lambda h: h[1]):
        if out and h[1] <= out[-1][2]:
            if h[0] > out[-1][0]:
                out[-1] = h
            continue
        out.append(h)
    return out


def rects_for(page: pymupdf.Page, raw, idxs: list[int]):
    """One rect per line, in PDF user space, rounded as Zotero rounds them."""
    lines: dict[tuple[int, int], list[float]] = {}
    order: list[tuple[int, int]] = []
    for i in idxs:
        x0, y0, x1, y1, _w, b, l, _n = raw[i]
        key = (b, l)
        if key not in lines:
            lines[key] = [x0, y0, x1, y1]
            order.append(key)
        else:
            r = lines[key]
            lines[key] = [min(r[0], x0), min(r[1], y0), max(r[2], x1), max(r[3], y1)]
    # Words are in unrotated page space, and so is Zotero's position. PyMuPDF's matrix for a rotated
    # page drops the box origin, so take it with the rotation off (the file is never saved).
    rot = page.rotation
    if rot:
        page.set_rotation(0)
    inv = ~page.transformation_matrix
    if rot:
        page.set_rotation(rot)
    out = []
    for key in order:
        r = pymupdf.Rect(lines[key]) * inv
        r.normalize()
        out.append([round(r.x0, 3), round(r.y0, 3), round(r.x1, 3), round(r.y1, 3)])
    return out


class Doc:
    """A PDF with each page's words read once."""

    def __init__(self, doc: pymupdf.Document):
        self.doc = doc
        self.pages: dict[int, tuple] = {}

    def words(self, pno: int):
        if pno not in self.pages:
            raw, words = page_words(self.doc[pno])
            self.pages[pno] = (raw, words, [t for t, _ in words])
        return self.pages[pno]


def locate(d: Doc, quote: str, near: int, occurrence: int = 0):
    q = tokens(quote)
    if len(q) == 0:
        return {"found": False, "reason": "empty"}
    n = d.doc.page_count
    near = max(0, min(near, n - 1))
    close = sorted({p for p in (near - 1, near, near + 1) if 0 <= p < n})

    def search(pages):
        hits = []
        for pno in pages:
            _raw, _words, toks = d.words(pno)
            hits += [(pno, h) for h in hits_on_page(q, toks) or hits_on_page(join_hyphens(quote, set(toks)), toks)]
        return hits

    hits = search(close)
    if not hits and len(q) >= SHORT:
        hits = search([p for p in range(n) if p not in close])
    if not hits:
        return {"found": False, "reason": "not_found"}
    # The same words can occur more than once: take the occurrence that was highlighted when there are
    # that many, else the best.
    pno, (score, s, e) = hits[occurrence] if 0 <= occurrence < len(hits) else max(hits, key=lambda x: x[1][0])
    raw, words, _ = d.words(pno)
    page = d.doc[pno]
    idxs = sorted({i for t in words[s : e + 1] for i in t[1]})
    first = raw[idxs[0]]
    offset = sum(len(w[4]) + 1 for w in raw[: idxs[0]])
    top = max(0, int(first[1]))
    return {
        "found": True,
        "page_index": pno,
        "page_label": page.get_label() or str(pno + 1),
        "rects": rects_for(page, raw, idxs),
        "sort_index": f"{pno:05d}|{min(offset, 999999):06d}|{min(top, 99999):05d}",
        "score": round(score, 3),
    }


def main() -> None:
    req = json.load(open(sys.argv[1], encoding="utf-8"))
    out = []
    try:
        doc = pymupdf.open(req["pdf"])
    except Exception as exc:  # a damaged or encrypted file
        json.dump([{"id": q["id"], "found": False, "reason": f"unreadable: {exc}"} for q in req["quotes"]], sys.stdout)
        return
    with doc:
        d = Doc(doc)
        for q in req["quotes"]:
            try:
                r = locate(d, q["quote"], int(q.get("near_page") or 0), int(q.get("occurrence") or 0))
            except Exception as exc:
                r = {"found": False, "reason": f"error: {exc}"}
            out.append({"id": q["id"], **r})
    json.dump(out, sys.stdout)


if __name__ == "__main__":
    main()
