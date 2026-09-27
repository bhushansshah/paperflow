"""FastAPI app. Graph endpoints (/graphs/generate, /nodes/{id}/expand, ...) come with the graph builder."""

from __future__ import annotations

from fastapi import FastAPI, HTTPException, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel

from paperflow.ingest.store import get_paper, ingest_pdf, pdf_path
from paperflow.llm import get_llm_service

app = FastAPI(title="PaperFlow API")


class ModelInfo(BaseModel):
    alias: str
    provider: str
    model_id: str
    available: bool


class PaperSummary(BaseModel):
    id: str
    filename: str
    title: str | None
    n_pages: int
    n_chars: int


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/models")
def list_models() -> list[ModelInfo]:
    service = get_llm_service()
    return [
        ModelInfo(alias=s.alias, provider=s.provider, model_id=s.model_id, available=service.has_key(s))
        for s in service.registry.all()
    ]


@app.post("/api/papers")
async def upload_paper(file: UploadFile) -> PaperSummary:
    if file.content_type not in ("application/pdf", "application/octet-stream"):
        raise HTTPException(415, "Upload a PDF file")
    paper = ingest_pdf(await file.read(), file.filename or "paper.pdf")
    return PaperSummary.model_validate(paper, from_attributes=True)


@app.get("/api/papers/{paper_id}")
def paper_details(paper_id: str) -> PaperSummary:
    paper = get_paper(paper_id)
    if paper is None:
        raise HTTPException(404, "Paper not found")
    return PaperSummary.model_validate(paper, from_attributes=True)


@app.get("/api/papers/{paper_id}/pdf")
def paper_pdf(paper_id: str) -> FileResponse:
    path = pdf_path(paper_id)
    if not path.exists():
        raise HTTPException(404, "Paper not found")
    return FileResponse(path, media_type="application/pdf")
