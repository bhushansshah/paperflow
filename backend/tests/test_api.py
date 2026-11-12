import pymupdf
import pytest
from fastapi.testclient import TestClient
from test_graph_builder import FakeModel

from paperflow.api.app import app, get_llm
from paperflow.llm import LLMService
from paperflow.llm.providers.fake import FakeProvider
from paperflow.llm.registry import ModelRegistry, ModelSpec


def pdf_bytes() -> bytes:
    doc = pymupdf.open()
    doc.new_page().insert_text((72, 80), "We propose CaMeL, a defense against prompt injection.", fontsize=10)
    doc.new_page().insert_text((72, 80), "The naive agent succeeded 84% of the time.", fontsize=10)
    data = doc.tobytes()
    doc.close()
    return data


@pytest.fixture
def model():
    return FakeModel()


@pytest.fixture
def client(model, monkeypatch):
    monkeypatch.setenv("DEFAULT_MODEL", "fake")
    registry = ModelRegistry({
        "fake": ModelSpec(alias="fake", provider="fake", model_id="fake"),
        "fake2": ModelSpec(alias="fake2", provider="fake", model_id="fake2"),
    })
    llm = LLMService(registry, providers={"fake": FakeProvider(model)})
    app.dependency_overrides[get_llm] = lambda: llm
    yield TestClient(app)
    app.dependency_overrides.clear()


@pytest.fixture
def paper_id(client) -> str:
    return client.post("/api/papers", files={"file": ("camel.pdf", pdf_bytes(), "application/pdf")}).json()["id"]


def by_question(graph: dict, text: str) -> dict:
    return next(n for n in graph["nodes"] if text in n["question"])


def test_create_graph_returns_root_and_unanswered_seeds(client, paper_id):
    res = client.post("/api/graphs", json={"paper_id": paper_id})
    assert res.status_code == 201
    graph = res.json()
    root = graph["nodes"][0]
    assert root["status"] == "answered" and root["actions"] == ["ask", "edit"]
    seeds = [n for n in graph["nodes"] if n["depth"] == 1]
    assert len(seeds) == 6
    assert all(n["status"] == "suggested" and "answer" in n["actions"] for n in seeds)
    assert graph["selected_type"] == "method" and graph["paper"]["n_pages"] == 2
    assert graph["usage"]["calls"] == 1


def test_full_click_flow(client, paper_id):
    graph = client.post("/api/graphs", json={"paper_id": paper_id}).json()
    seed = by_question(graph, "core idea")

    # Answer
    change = client.post(f"/api/nodes/{seed['id']}/answer").json()
    node = change["nodes"][0]
    assert node["status"] == "answered" and node["answer"].startswith("Answer to")
    assert "followups" in node["actions"] and "answer" not in node["actions"]
    assert node["quotes"][0]["verified"] and not node["quotes"][1]["verified"]

    # Suggest follow-ups: parent + new children come back; parent loses the button
    change = client.post(f"/api/nodes/{seed['id']}/followups").json()
    parent = next(n for n in change["nodes"] if n["id"] == seed["id"])
    children = [n for n in change["nodes"] if n["parent_id"] == seed["id"]]
    assert "followups" not in parent["actions"] and len(children) == 2
    assert all(c["status"] == "suggested" and c["actions"][0] == "answer" for c in children)

    # Second click does nothing -> 409
    res = client.post(f"/api/nodes/{seed['id']}/followups")
    assert res.status_code == 409 and "already has follow-up" in res.json()["detail"]

    # Answer a follow-up
    change = client.post(f"/api/nodes/{children[0]['id']}/answer").json()
    assert change["nodes"][0]["status"] == "answered"
    assert change["usage"]["calls"] == 4


def test_request_model_overrides_the_graphs_model(client, paper_id):
    from sqlmodel import select
    from paperflow.db import LLMCall, get_session

    graph = client.post("/api/graphs", json={"paper_id": paper_id}).json()
    assert graph["model_alias"] == "fake"
    seeds = [n for n in graph["nodes"] if n["depth"] == 1]

    assert client.post(f"/api/nodes/{seeds[0]['id']}/answer", json={"model": "nope"}).status_code == 400
    assert client.post(f"/api/nodes/{seeds[0]['id']}/answer", json={"model": "fake2"}).status_code == 200
    assert client.post(f"/api/nodes/{seeds[1]['id']}/answer").status_code == 200  # falls back to the graph's model

    with get_session() as session:
        used = {c.node_id: c.model_alias for c in session.exec(select(LLMCall)) if c.node_id}
    assert used[seeds[0]["id"]] == "fake2" and used[seeds[1]["id"]] == "fake"
    assert client.get(f"/api/graphs/{graph['id']}").json()["model_alias"] == "fake"


def test_not_in_paper_node_offers_no_generation(client, paper_id):
    graph = client.post("/api/graphs", json={"paper_id": paper_id}).json()
    node = by_question(graph, "limitations")
    node = client.post(f"/api/nodes/{node['id']}/answer").json()["nodes"][0]
    assert node["status"] == "not_in_paper"
    assert node["actions"] == ["edit", "delete"]
    assert client.post(f"/api/nodes/{node['id']}/followups").status_code == 409
    assert client.post(f"/api/nodes/{node['id']}/answer").status_code == 409


def test_multiple_types_require_start(client, paper_id, model):
    model.types = ["benchmark", "method"]
    graph = client.post("/api/graphs", json={"paper_id": paper_id}).json()
    assert graph["selected_type"] is None and len(graph["nodes"]) == 1
    root = graph["nodes"][0]
    assert "followups" not in root["actions"]  # seeds come first
    assert client.post(f"/api/nodes/{root['id']}/followups").status_code == 409

    graph = client.post(f"/api/graphs/{graph['id']}/start", json={"paper_type": "benchmark"}).json()
    assert graph["selected_type"] == "benchmark"
    assert by_question(graph, "How large is the benchmark?")["status"] == "suggested"
    assert client.post(f"/api/graphs/{graph['id']}/start", json={"paper_type": "method"}).status_code == 409


def test_edit_ask_delete(client, paper_id):
    graph = client.post("/api/graphs", json={"paper_id": paper_id}).json()
    root = graph["nodes"][0]
    seed = by_question(graph, "core idea")
    client.post(f"/api/nodes/{seed['id']}/answer")

    edited = client.patch(f"/api/nodes/{seed['id']}", json={"question": "What is novel?"}).json()["nodes"][0]
    assert edited["answer_outdated"] and edited["actions"][0] == "answer"

    asked = client.post(f"/api/nodes/{root['id']}/ask", json={"question": "Did they only use AgentDojo?"}).json()
    new = next(n for n in asked["nodes"] if n["origin"] == "user")
    assert new["status"] == "answered" and new["parent_id"] == root["id"]

    client.post(f"/api/nodes/{new['id']}/answer", json={"force": True})
    client.post(f"/api/nodes/{new['id']}/followups")
    deleted = client.delete(f"/api/nodes/{new['id']}").json()
    assert len(deleted["deleted_ids"]) == 3  # node + its two follow-ups
    after = client.get(f"/api/graphs/{graph['id']}").json()
    assert all(n["id"] not in deleted["deleted_ids"] for n in after["nodes"])

    assert client.delete(f"/api/nodes/{root['id']}").status_code == 409


def test_reanswer_reports_deleted_subtree(client, paper_id):
    graph = client.post("/api/graphs", json={"paper_id": paper_id}).json()
    seed = by_question(graph, "core idea")
    client.post(f"/api/nodes/{seed['id']}/answer")
    children = [n["id"] for n in client.post(f"/api/nodes/{seed['id']}/followups").json()["nodes"]
                if n["parent_id"] == seed["id"]]

    client.patch(f"/api/nodes/{seed['id']}", json={"question": "What is novel about it?"})
    change = client.post(f"/api/nodes/{seed['id']}/answer").json()
    assert sorted(change["deleted_ids"]) == sorted(children)
    assert "followups" in change["nodes"][0]["actions"]


def test_root_edit_clears_graph(client, paper_id):
    graph = client.post("/api/graphs", json={"paper_id": paper_id}).json()
    root = graph["nodes"][0]
    client.patch(f"/api/nodes/{root['id']}", json={"question": "What threat model does it assume?"})
    change = client.post(f"/api/nodes/{root['id']}/answer").json()
    assert len(change["deleted_ids"]) == 6
    assert change["nodes"][0]["actions"] == ["followups", "ask", "edit"]


def test_graph_listing_and_deletion(client, paper_id):
    graph = client.post("/api/graphs", json={"paper_id": paper_id}).json()
    listed = client.get("/api/graphs", params={"paper_id": paper_id}).json()
    assert [g["id"] for g in listed] == [graph["id"]] and listed[0]["n_nodes"] == 7
    assert client.delete(f"/api/graphs/{graph['id']}").status_code == 204
    assert client.get(f"/api/graphs/{graph['id']}").status_code == 404


def test_errors(client, paper_id):
    assert client.post("/api/graphs", json={"paper_id": "nope"}).status_code == 404
    assert client.post("/api/graphs", json={"paper_id": paper_id, "model": "nope"}).status_code == 400
    assert client.post("/api/nodes/nope/answer").status_code == 404


def test_own_question_does_not_block_suggestions(client, paper_id):
    graph = client.post("/api/graphs", json={"paper_id": paper_id}).json()
    seed = by_question(graph, "core idea")
    client.post(f"/api/nodes/{seed['id']}/answer")
    change = client.post(f"/api/nodes/{seed['id']}/ask", json={"question": "What does the interpreter check?"}).json()
    parent = next(n for n in change["nodes"] if n["id"] == seed["id"])
    assert "followups" in parent["actions"]  # an own question is not a suggestion
    assert client.post(f"/api/nodes/{seed['id']}/followups").status_code == 200
    again = client.post(f"/api/nodes/{seed['id']}/followups")
    assert again.status_code == 409 and "already has follow-up" in again.json()["detail"]


def test_restore_undoes_delete_and_regenerate(client, paper_id):
    graph = client.post("/api/graphs", json={"paper_id": paper_id}).json()
    seed = by_question(graph, "core idea")
    seed = client.post(f"/api/nodes/{seed['id']}/answer").json()["nodes"][0]
    kids = [n for n in client.post(f"/api/nodes/{seed['id']}/followups").json()["nodes"] if n["parent_id"] == seed["id"]]
    snapshot = [seed, *kids]

    # delete the branch, then undo
    assert set(client.delete(f"/api/nodes/{seed['id']}").json()["deleted_ids"]) == {seed["id"], *(k["id"] for k in kids)}
    res = client.post(f"/api/graphs/{graph['id']}/restore", json={"nodes": snapshot})
    assert res.status_code == 200
    back = {n["id"]: n for n in client.get(f"/api/graphs/{graph['id']}").json()["nodes"]}
    assert seed["id"] in back and all(k["id"] in back for k in kids)
    assert back[seed["id"]]["answer"] == seed["answer"] and back[seed["id"]]["quotes"] == seed["quotes"]

    # an edited question is put back too (overwrite)
    client.patch(f"/api/nodes/{seed['id']}", json={"question": "Something else entirely?"})
    client.post(f"/api/graphs/{graph['id']}/restore", json={"nodes": [seed]})
    again = {n["id"]: n for n in client.get(f"/api/graphs/{graph['id']}").json()["nodes"]}
    assert again[seed["id"]]["question"] == seed["question"] and not again[seed["id"]]["answer_outdated"]


def test_restore_refuses_orphans(client, paper_id):
    graph = client.post("/api/graphs", json={"paper_id": paper_id}).json()
    seed = by_question(graph, "core idea")
    orphan = {**seed, "id": "x" * 32, "parent_id": "missing"}
    assert client.post(f"/api/graphs/{graph['id']}/restore", json={"nodes": [orphan]}).status_code == 409


async def test_until_disconnect_cancels_the_work():
    import asyncio

    from paperflow.api.app import until_disconnect
    from fastapi import HTTPException

    class GoneRequest:
        async def is_disconnected(self):
            return True

    cancelled = asyncio.Event()

    async def slow():
        try:
            await asyncio.sleep(10)
        except asyncio.CancelledError:
            cancelled.set()
            raise

    with pytest.raises(HTTPException) as exc:
        await until_disconnect(GoneRequest(), slow(), poll_s=0.01)
    assert exc.value.status_code == 499 and cancelled.is_set()
