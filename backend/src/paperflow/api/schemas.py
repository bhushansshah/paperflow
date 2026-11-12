"""Request/response shapes of the HTTP API (the contract with the frontend)."""

from __future__ import annotations

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field

from paperflow.db import Graph, Node
from paperflow.graph import store
from paperflow.graph.builder import available_actions
from paperflow.ingest.store import get_paper

NodeAction = Literal["answer", "followups", "ask", "regenerate", "edit", "delete"]


class ModelInfo(BaseModel):
    alias: str
    provider: str
    model_id: str
    available: bool
    is_default: bool


class PaperSummary(BaseModel):
    id: str
    filename: str
    title: str | None
    n_pages: int
    n_chars: int


class QuoteOut(BaseModel):
    text: str
    page: int
    verified: bool


class NodeOut(BaseModel):
    id: str
    parent_id: str | None
    depth: int
    position: int
    question: str
    status: Literal["suggested", "answered", "not_in_paper", "error"]
    origin: Literal["root", "template", "llm", "user"]
    answer: str | None
    answer_outdated: bool
    quotes: list[QuoteOut]
    error: str | None
    # Buttons the UI should show for this node.
    actions: list[NodeAction]

    @classmethod
    def build(cls, node: Node, graph: Graph, has_suggestions: bool) -> NodeOut:
        return cls(
            **node.model_dump(include={
                "id", "parent_id", "depth", "position", "question", "status", "origin",
                "answer", "answer_outdated", "error",
            }),
            quotes=[QuoteOut(**{k: q[k] for k in ("text", "page", "verified")}) for q in node.quotes],
            actions=available_actions(node, graph, has_suggestions),
        )


class Usage(BaseModel):
    calls: int
    input_tokens: int
    cached_input_tokens: int
    output_tokens: int
    cost_usd: float
    total_latency_ms: int


class GraphOut(BaseModel):
    id: str
    paper: PaperSummary
    model_alias: str
    headline: str | None
    paper_types: list[str]
    # None while the user still has to choose among several detected types.
    selected_type: str | None
    created_at: datetime
    nodes: list[NodeOut]
    usage: Usage


class GraphListItem(BaseModel):
    id: str
    paper_id: str
    paper_title: str | None
    model_alias: str
    selected_type: str | None
    created_at: datetime
    n_nodes: int


class NodeChange(BaseModel):
    """Result of a node operation: the nodes that were created or changed, plus updated totals.

    `nodes` also includes the parent of new nodes, since its available actions change
    (e.g. "followups" disappears once it has children).
    """

    nodes: list[NodeOut] = Field(default_factory=list)
    deleted_ids: list[str] = Field(default_factory=list)
    usage: Usage


# --- requests ----------------------------------------------------------------------


class CreateGraph(BaseModel):
    paper_id: str
    model: str | None = None
    paper_type: str | None = None


# Every request that triggers a model call may name the model to use for that call;
# when omitted, the graph's own (creation-time) model is used.


class StartGraph(BaseModel):
    paper_type: str
    model: str | None = None


class AnswerNode(BaseModel):
    force: bool = False  # regenerate an existing answer
    model: str | None = None


class FollowUps(BaseModel):
    model: str | None = None


class AskQuestion(BaseModel):
    question: str = Field(min_length=3)
    model: str | None = None


class EditNode(BaseModel):
    question: str = Field(min_length=3)


class NodeSnapshot(BaseModel):
    """A node as the client last saw it (a NodeOut without its actions), for undo."""

    id: str
    parent_id: str | None
    depth: int
    position: int
    question: str
    status: Literal["suggested", "answered", "not_in_paper", "error"]
    origin: Literal["root", "template", "llm", "user"]
    answer: str | None
    answer_outdated: bool = False
    quotes: list[QuoteOut] = Field(default_factory=list)
    error: str | None = None


class RestoreNodes(BaseModel):
    """Undo: put these nodes back exactly as they were (re-created if deleted, overwritten if changed)."""

    nodes: list[NodeSnapshot] = Field(min_length=1)


# --- assembly helpers ----------------------------------------------------------------


def node_outs(graph: Graph, nodes: list[Node]) -> list[NodeOut]:
    suggested_under = {n.parent_id for n in store.graph_nodes(graph.id) if n.origin in ("template", "llm")}
    return [NodeOut.build(n, graph, n.id in suggested_under) for n in nodes]


def graph_out(graph_id: str) -> GraphOut:
    graph = store.get_graph(graph_id)
    paper = get_paper(graph.paper_id)
    return GraphOut(
        **graph.model_dump(include={"id", "model_alias", "headline", "paper_types", "selected_type", "created_at"}),
        paper=PaperSummary.model_validate(paper, from_attributes=True),
        nodes=node_outs(graph, store.graph_nodes(graph_id)),
        usage=Usage(**store.graph_usage(graph_id)),
    )


def node_change(graph_id: str, node_ids: list[str], deleted_ids: list[str] | None = None) -> NodeChange:
    graph = store.get_graph(graph_id)
    wanted = set(node_ids)
    nodes = [n for n in store.graph_nodes(graph_id) if n.id in wanted]
    return NodeChange(
        nodes=node_outs(graph, nodes),
        deleted_ids=deleted_ids or [],
        usage=Usage(**store.graph_usage(graph_id)),
    )
