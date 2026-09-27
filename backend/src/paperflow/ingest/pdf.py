"""PDF -> page-level text (decision M3: we extract text ourselves rather than send PDFs)."""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass

import pymupdf
from rapidfuzz import fuzz

_TEXT_FLAGS = pymupdf.TEXTFLAGS_TEXT | pymupdf.TEXT_DEHYPHENATE


@dataclass
class ExtractedPaper:
    id: str
    title: str | None
    pages: list[dict]  # [{"page": 1, "text": "..."}]

    @property
    def n_chars(self) -> int:
        return sum(len(p["text"]) for p in self.pages)


def extract_pdf(data: bytes) -> ExtractedPaper:
    doc = pymupdf.open(stream=data, filetype="pdf")
    try:
        pages = [
            {"page": i + 1, "text": _clean(page.get_text("text", flags=_TEXT_FLAGS))}
            for i, page in enumerate(doc)
        ]
        title = (doc.metadata or {}).get("title") or _largest_text_on_first_page(doc)
    finally:
        doc.close()
    return ExtractedPaper(id=hashlib.sha256(data).hexdigest(), title=title or None, pages=pages)


def paper_prompt_text(pages: list[dict]) -> str:
    """The paper as sent to the LLM, with page markers so answers can cite pages."""
    return "\n\n".join(f"[Page {p['page']}]\n{p['text']}" for p in pages)


def locate_quote(pages: list[dict], quote: str, threshold: float = 85.0) -> dict | None:
    """Find the page a (possibly slightly paraphrased) quote came from.

    Returns {"page": n, "score": s} or None when no page matches well enough —
    a missing match flags a potentially hallucinated quote.
    """
    q = _normalize(quote)
    if not q:
        return None
    best: dict | None = None
    for p in pages:
        text = _normalize(p["text"])
        score = 100.0 if q in text else fuzz.partial_ratio(q, text)
        if best is None or score > best["score"]:
            best = {"page": p["page"], "score": round(score, 1)}
    return best if best and best["score"] >= threshold else None


def _largest_text_on_first_page(doc: pymupdf.Document) -> str | None:
    if doc.page_count == 0:
        return None
    spans = [
        (span["size"], span["text"].strip())
        for block in doc[0].get_text("dict")["blocks"]
        for line in block.get("lines", [])
        for span in line["spans"]
        if span["text"].strip()
    ]
    if not spans:
        return None
    max_size = max(size for size, _ in spans)
    return " ".join(text for size, text in spans if size >= max_size - 0.5)[:300]


def _clean(text: str) -> str:
    text = text.replace("­", "")  # soft hyphens
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def _normalize(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip().lower()
