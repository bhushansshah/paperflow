from datetime import UTC, datetime, timedelta

import pytest

from paperflow.db import Graph, LLMCall, Node, Paper, get_session
from paperflow.experiments.movies import Event, InvalidMovie, graph_record, real_movie, scripted_movie, validate

T0 = datetime(2026, 11, 6, 12, 0, 0, tzinfo=UTC)


def at(seconds: float) -> datetime:
    return T0 + timedelta(seconds=seconds)


def node(graph_id, nid, parent, depth, pos, origin, status, created) -> Node:
    return Node(id=nid, graph_id=graph_id, parent_id=parent, depth=depth, position=pos, question=f"Q {nid}?",
                origin=origin, status=status, answer=None if status == "suggested" else "A.", created_at=at(created))


def answer_call(graph_id, nid, when) -> LLMCall:
    return LLMCall(model_alias="fake", provider="fake", model_id="fake", operation="answer_node", status="ok",
                   latency_ms=1, graph_id=graph_id, node_id=nid, created_at=at(when))


@pytest.fixture
def graph_id() -> str:
    """root -> s1 (answered) -> f1 (answered), f2 (unanswered), u1 (Ask, answered)
            -> s2 (not in paper)"""
    with get_session() as session:
        session.add_all([
            Paper(id="p1", filename="Some Paper.pdf", n_pages=1, n_chars=1, pages=[]),
            Graph(id="g1", paper_id="p1", model_alias="fake", selected_type="method",
                  max_depth=6, prompt_version="v2"),
            node("g1", "root", None, 0, 0, "root", "answered", 0),
            node("g1", "s1", "root", 1, 0, "template", "answered", 3),
            node("g1", "s2", "root", 1, 1, "template", "not_in_paper", 3.01),
            node("g1", "f1", "s1", 2, 0, "llm", "answered", 20),
            node("g1", "f2", "s1", 2, 1, "llm", "suggested", 20.01),
            node("g1", "u1", "s1", 2, 2, "user", "answered", 40),
            answer_call("g1", "s1", 6), answer_call("g1", "s2", 7),
            answer_call("g1", "f1", 30), answer_call("g1", "u1", 43),
        ])
        session.commit()
    return "g1"


def test_real_movie_rebuilds_click_order(graph_id):
    events = real_movie(graph_id)
    validate(graph_record(graph_id), events)
    assert [(e.type, e.ids) for e in events] == [
        ("appear", ["root"]), ("answer", ["root"]),
        ("appear", ["s1", "s2"]),            # seeds: one click
        ("answer", ["s1"]), ("answer", ["s2"]),
        ("appear", ["f1", "f2"]),            # one "Suggest follow-ups"
        ("answer", ["f1"]),
        ("appear", ["u1"]), ("answer", ["u1"]),  # an "Ask"
    ]


@pytest.mark.parametrize("policy", ["dfs", "bfs", "random"])
def test_scripted_movies_reach_the_final_graph(graph_id, policy):
    graph = graph_record(graph_id)
    events = scripted_movie(graph, policy, seed=3)
    validate(graph, events)
    assert events[:2] == [Event("appear", ["root"]), Event("answer", ["root"])]


def test_validate_rejects_children_under_unanswered_parent(graph_id):
    graph = graph_record(graph_id)
    bad = [Event("appear", ["root"]), Event("answer", ["root"]), Event("appear", ["s1", "s2"]),
           Event("appear", ["f1", "f2"])]  # s1 not answered yet
    with pytest.raises(InvalidMovie, match="unanswered parent"):
        validate(graph, bad)
