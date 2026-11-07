"""FastAPI app. Interactive docs at http://127.0.0.1:8000/docs.

Typical frontend flow:
    POST /api/papers                     upload PDF            -> paper
    POST /api/graphs                     root call (~3 s)      -> graph; seed questions unanswered
      (several paper types? -> user picks -> POST /api/graphs/{id}/start)
    POST /api/nodes/{id}/answer          for each seed, in parallel; each box fills as it returns
    POST /api/nodes/{id}/followups       "Suggest follow-ups" button
    POST /api/nodes/{id}/answer          "Answer" button on a follow-up
Each node lists the `actions` (buttons) it currently allows.
"""

from __future__ import annotations

from fastapi import Depends, FastAPI, HTTPException, Request, Response, UploadFile, status
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, JSONResponse
from sqlmodel import select

from paperflow.api.schemas import (
    AnswerNode,
    AskQuestion,
    CreateGraph,
    EditNode,
    FollowUps,
    GraphListItem,
    GraphOut,
    ModelInfo,
    NodeChange,
    PaperSummary,
    StartGraph,
    graph_out,
    node_change,
)
from paperflow.config import get_settings
from paperflow.db import Graph, Paper, get_session
from paperflow.graph import store
from paperflow.graph.builder import ActionNotAllowed, GraphBuilder
from paperflow.ingest.store import get_paper, ingest_pdf, pdf_path
from paperflow.llm import LLMService, MissingAPIKeyError, get_llm_service

app = FastAPI(title="PaperFlow API")


# --- errors ------------------------------------------------------------------------


@app.exception_handler(ActionNotAllowed)
async def _not_allowed(_: Request, exc: ActionNotAllowed) -> JSONResponse:
    return JSONResponse(status_code=409, content={"detail": str(exc)})


@app.exception_handler(KeyError)
async def _not_found(_: Request, exc: KeyError) -> JSONResponse:
    return JSONResponse(status_code=404, content={"detail": str(exc.args[0]) if exc.args else "Not found"})


@app.exception_handler(MissingAPIKeyError)
async def _missing_key(_: Request, exc: MissingAPIKeyError) -> JSONResponse:
    return JSONResponse(status_code=400, content={"detail": str(exc)})


# --- dependencies ------------------------------------------------------------------


def get_llm() -> LLMService:
    return get_llm_service()


def builder_for_graph(graph_id: str, llm: LLMService, model: str | None = None) -> GraphBuilder:
    """Builder for a graph. `model` (the UI's current selection) overrides the model the graph
    was created with, so the user can switch models at any time."""
    graph = store.get_graph(graph_id)
    model = model or graph.model_alias
    try:
        llm.registry.get(model)
    except KeyError as exc:
        raise HTTPException(400, str(exc.args[0])) from None
    return GraphBuilder(llm, model)


def graph_of_node(node_id: str) -> str:
    return store.get_node(node_id).graph_id


# --- meta --------------------------------------------------------------------------


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/models")
def list_models(llm: LLMService = Depends(get_llm)) -> list[ModelInfo]:
    default = get_settings().default_model
    return [
        ModelInfo(alias=s.alias, provider=s.provider, model_id=s.model_id,
                  available=llm.has_key(s), is_default=s.alias == default)
        for s in llm.registry.all()
    ]


# --- papers ------------------------------------------------------------------------


@app.get("/api/papers")
def list_papers() -> list[PaperSummary]:
    with get_session() as session:
        papers = session.exec(select(Paper).order_by(Paper.created_at.desc())).all()
    return [PaperSummary.model_validate(p, from_attributes=True) for p in papers]


@app.post("/api/papers", status_code=status.HTTP_201_CREATED)
async def upload_paper(file: UploadFile) -> PaperSummary:
    if file.content_type not in ("application/pdf", "application/octet-stream"):
        raise HTTPException(415, "Upload a PDF file")
    data = await file.read()
    # Extraction is CPU-bound (seconds for long papers); keep the event loop free.
    paper = await run_in_threadpool(ingest_pdf, data, file.filename or "paper.pdf")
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


# --- graphs ------------------------------------------------------------------------


@app.post("/api/graphs", status_code=status.HTTP_201_CREATED)
async def create_graph(body: CreateGraph, llm: LLMService = Depends(get_llm)) -> GraphOut:
    """Root call. If the type is known, seed questions are added *unanswered*;
    the client answers them with parallel POST /api/nodes/{id}/answer requests."""
    if get_paper(body.paper_id) is None:
        raise HTTPException(404, "Paper not found")
    model = body.model or get_settings().default_model
    try:
        llm.registry.get(model)
    except KeyError as exc:
        raise HTTPException(400, str(exc.args[0])) from None
    try:
        graph = await GraphBuilder(llm, model).build(body.paper_id, body.paper_type, answer_seeds=False)
    except (ActionNotAllowed, MissingAPIKeyError):
        raise
    except Exception as exc:
        raise HTTPException(502, f"Model call failed: {type(exc).__name__}: {exc}") from exc
    return graph_out(graph.id)


@app.get("/api/graphs")
def list_graphs(paper_id: str | None = None) -> list[GraphListItem]:
    with get_session() as session:
        q = select(Graph).order_by(Graph.created_at.desc())
        if paper_id:
            q = q.where(Graph.paper_id == paper_id)
        graphs = session.exec(q).all()
    items = []
    for g in graphs:
        paper = get_paper(g.paper_id)
        items.append(GraphListItem(
            id=g.id, paper_id=g.paper_id, paper_title=paper.title if paper else None,
            model_alias=g.model_alias, selected_type=g.selected_type, created_at=g.created_at,
            n_nodes=len(store.graph_nodes(g.id)),
        ))
    return items


@app.get("/api/graphs/{graph_id}")
def get_graph(graph_id: str) -> GraphOut:
    return graph_out(graph_id)


@app.delete("/api/graphs/{graph_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_graph(graph_id: str) -> Response:
    store.get_graph(graph_id)  # 404 if missing
    store.delete_graph(graph_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@app.post("/api/graphs/{graph_id}/start")
async def start_graph(graph_id: str, body: StartGraph, llm: LLMService = Depends(get_llm)) -> GraphOut:
    """Choose the paper type (when several were detected). Seed questions are added unanswered."""
    await builder_for_graph(graph_id, llm, body.model).start(graph_id, body.paper_type, answer=False)
    return graph_out(graph_id)


# --- nodes -------------------------------------------------------------------------


@app.post("/api/nodes/{node_id}/answer")
async def answer_node(node_id: str, body: AnswerNode | None = None,
                      llm: LLMService = Depends(get_llm)) -> NodeChange:
    """The "Answer" button (or regenerate with force=true). A new answer deletes the node's
    subtree (listed in `deleted_ids`). A failed model call keeps everything and returns the
    node with status "error", which offers "answer" again as a retry."""
    graph_id = graph_of_node(node_id)
    below = store.descendant_ids(node_id)
    await builder_for_graph(graph_id, llm, body.model if body else None).answer(
        node_id, force=bool(body and body.force))
    # A successful re-answer removes the old subtree; report which nodes are gone.
    remaining = set(store.descendant_ids(node_id))
    return node_change(graph_id, [node_id], [i for i in below if i not in remaining])


@app.post("/api/nodes/{node_id}/followups")
async def suggest_followups(node_id: str, body: FollowUps | None = None,
                            llm: LLMService = Depends(get_llm)) -> NodeChange:
    """The "Suggest follow-ups" button: 2-3 unanswered child questions."""
    graph_id = graph_of_node(node_id)
    try:
        added = await builder_for_graph(graph_id, llm, body.model if body else None).suggest_followups(node_id)
    except (ActionNotAllowed, MissingAPIKeyError):
        raise
    except Exception as exc:
        raise HTTPException(502, f"Model call failed: {type(exc).__name__}: {exc}") from exc
    return node_change(graph_id, [node_id, *(n.id for n in added)])


@app.post("/api/nodes/{node_id}/ask")
async def ask_question(node_id: str, body: AskQuestion, llm: LLMService = Depends(get_llm)) -> NodeChange:
    """Add the user's own question under this node and answer it."""
    graph_id = graph_of_node(node_id)
    node = await builder_for_graph(graph_id, llm, body.model).ask(node_id, body.question)
    return node_change(graph_id, [node_id, node.id])


@app.patch("/api/nodes/{node_id}")
def edit_node(node_id: str, body: EditNode, llm: LLMService = Depends(get_llm)) -> NodeChange:
    """Edit the question (root included). An existing answer is marked outdated; answering it
    again replaces the node's subtree."""
    graph_id = graph_of_node(node_id)
    builder_for_graph(graph_id, llm).edit_question(node_id, body.question)
    return node_change(graph_id, [node_id])


@app.delete("/api/nodes/{node_id}")
def delete_node(node_id: str, llm: LLMService = Depends(get_llm)) -> NodeChange:
    """Delete a node and its subtree. Returns the parent too, since its actions may change."""
    node = store.get_node(node_id)
    deleted = builder_for_graph(node.graph_id, llm).delete_branch(node_id)
    return node_change(node.graph_id, [node.parent_id] if node.parent_id else [], deleted)
