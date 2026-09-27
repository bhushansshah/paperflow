import pymupdf
from fastapi.testclient import TestClient

from paperflow.api.app import app
from paperflow.ingest.pdf import extract_pdf, locate_quote, paper_prompt_text


def make_pdf() -> bytes:
    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 80), "CaMeL: Defeating Prompt Injections", fontsize=20)
    page.insert_text((72, 120), "We propose a defense that separates control and data flow.", fontsize=10)
    page2 = doc.new_page()
    page2.insert_text((72, 80), "The naive agent succeeded 84% of the time.", fontsize=10)
    data = doc.tobytes()
    doc.close()
    return data


def test_extract_pages_and_title():
    paper = extract_pdf(make_pdf())
    assert [p["page"] for p in paper.pages] == [1, 2]
    assert paper.title == "CaMeL: Defeating Prompt Injections"
    assert "[Page 2]" in paper_prompt_text(paper.pages)


def test_locate_quote_finds_page_and_rejects_hallucinations():
    pages = extract_pdf(make_pdf()).pages
    assert locate_quote(pages, "naive agent succeeded 84% of the time")["page"] == 2
    assert locate_quote(pages, "The model was trained on 10 billion images of cats") is None


def test_upload_is_idempotent():
    client = TestClient(app)
    files = {"file": ("camel.pdf", make_pdf(), "application/pdf")}
    first = client.post("/api/papers", files=files).json()
    second = client.post("/api/papers", files=files).json()
    assert first["id"] == second["id"]
    assert first["n_pages"] == 2
    assert client.get(f"/api/papers/{first['id']}/pdf").status_code == 200
