"""Reading and writing graphs/nodes."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from sqlalchemy import func
from sqlmodel import select

from paperflow.db import Graph, LLMCall, Node, get_session


def save(*rows: Graph | Node) -> None:
    with get_session() as session:
        for row in rows:
            row.updated_at = datetime.now(UTC)
            session.add(row)
        session.commit()


def get_graph(graph_id: str) -> Graph:
    with get_session() as session:
        graph = session.get(Graph, graph_id)
    if graph is None:
        raise KeyError(f"Graph '{graph_id}' not found")
    return graph


def get_node(node_id: str) -> Node:
    with get_session() as session:
        node = session.get(Node, node_id)
    if node is None:
        raise KeyError(f"Node '{node_id}' not found")
    return node


def graph_nodes(graph_id: str) -> list[Node]:
    with get_session() as session:
        return list(session.exec(
            select(Node).where(Node.graph_id == graph_id).order_by(Node.depth, Node.position)
        ).all())


def root(graph_id: str) -> Node:
    with get_session() as session:
        node = session.exec(select(Node).where(Node.graph_id == graph_id, Node.parent_id == None)).first()  # noqa: E711
    if node is None:
        raise KeyError(f"Graph '{graph_id}' has no root")
    return node


def children(node_id: str) -> list[Node]:
    with get_session() as session:
        return list(session.exec(
            select(Node).where(Node.parent_id == node_id).order_by(Node.position)
        ).all())


def ancestors(node: Node) -> list[Node]:
    """Nodes from the root down to (not including) `node`."""
    path: list[Node] = []
    parent_id = node.parent_id
    while parent_id:
        parent = get_node(parent_id)
        path.append(parent)
        parent_id = parent.parent_id
    return path[::-1]


def descendant_ids(node_id: str) -> list[str]:
    ids: list[str] = []
    frontier = [node_id]
    with get_session() as session:
        while frontier:
            kids = list(session.exec(select(Node.id).where(Node.parent_id.in_(frontier))).all())
            ids.extend(kids)
            frontier = kids
    return ids


def delete_subtree(node_id: str) -> list[str]:
    ids = [node_id, *descendant_ids(node_id)]
    with get_session() as session:
        for row in session.exec(select(Node).where(Node.id.in_(ids))).all():
            session.delete(row)
        session.commit()
    return ids


def delete_graph(graph_id: str) -> None:
    """Delete a graph and its nodes. Logged LLM calls are kept for cost analysis."""
    with get_session() as session:
        for row in session.exec(select(Node).where(Node.graph_id == graph_id)).all():
            session.delete(row)
        if graph := session.get(Graph, graph_id):
            session.delete(graph)
        session.commit()


def resolve_id(prefix: str, kind: type[Graph] | type[Node]) -> str:
    """Accept a unique id prefix (handy in the CLI) and return the full id."""
    with get_session() as session:
        ids = session.exec(select(kind.id).where(kind.id.startswith(prefix)).limit(2)).all()
    if len(ids) != 1:
        raise KeyError(f"{'No' if not ids else 'Ambiguous'} {kind.__name__.lower()} id '{prefix}'")
    return ids[0]


def graph_usage(graph_id: str) -> dict[str, Any]:
    """Totals over every LLM call made for this graph."""
    with get_session() as session:
        calls, tin, tcached, tout, cost, latency = session.exec(
            select(
                func.count(), func.sum(LLMCall.input_tokens), func.sum(LLMCall.cached_input_tokens),
                func.sum(LLMCall.output_tokens), func.sum(LLMCall.cost_usd), func.sum(LLMCall.latency_ms),
            ).where(LLMCall.graph_id == graph_id)
        ).one()
    return {
        "calls": calls, "input_tokens": tin or 0, "cached_input_tokens": tcached or 0,
        "output_tokens": tout or 0, "cost_usd": cost or 0.0, "total_latency_ms": latency or 0,
    }


def graph_to_dict(graph_id: str) -> dict[str, Any]:
    graph = get_graph(graph_id)
    return {
        **graph.model_dump(mode="json"),
        "nodes": [n.model_dump(mode="json") for n in graph_nodes(graph_id)],
        "usage": graph_usage(graph_id),
    }
