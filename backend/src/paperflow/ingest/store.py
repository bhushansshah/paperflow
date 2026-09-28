from __future__ import annotations

from pathlib import Path

from paperflow.config import get_settings
from paperflow.db import Paper, get_session
from paperflow.ingest.pdf import extract_pdf


def ingest_pdf(data: bytes, filename: str, *, force: bool = False) -> Paper:
    """Extract, store and return a paper.

    Re-ingesting the same file returns the existing row, unless `force` re-extracts it
    (e.g. after improving the extractor).
    """
    extracted = extract_pdf(data)
    with get_session() as session:
        if existing := session.get(Paper, extracted.id):
            if not force:
                return existing
            session.delete(existing)
            session.flush()
        pdf_path(extracted.id).parent.mkdir(parents=True, exist_ok=True)
        pdf_path(extracted.id).write_bytes(data)
        paper = Paper(
            id=extracted.id,
            filename=filename,
            title=extracted.title,
            n_pages=len(extracted.pages),
            n_chars=extracted.n_chars,
            pages=extracted.pages,
        )
        session.add(paper)
        session.commit()
        session.refresh(paper)
        return paper


def get_paper(paper_id: str) -> Paper | None:
    with get_session() as session:
        return session.get(Paper, paper_id)


def pdf_path(paper_id: str) -> Path:
    return get_settings().uploads_dir / f"{paper_id}.pdf"
