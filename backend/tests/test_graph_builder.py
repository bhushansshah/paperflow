import asyncio
import json
import re

import pymupdf
import pytest

from paperflow.graph import store
from paperflow.graph.builder import ROOT_QUESTION, ActionNotAllowed, GraphBuilder
from paperflow.ingest.store import ingest_pdf
from paperflow.llm import LLMRequest, LLMService
from paperflow.llm.providers.fake import FakeProvider
from paperflow.llm.registry import ModelRegistry, ModelSpec


def make_paper() -> str:
    doc = pymupdf.open()
    doc.new_page().insert_text((72, 80), "We propose CaMeL, a defense against prompt injection.", fontsize=10)
    doc.new_page().insert_text((72, 80), "The naive agent succeeded 84% of the time.", fontsize=10)
    data = doc.tobytes()
    doc.close()
    return ingest_pdf(data, "camel.pdf").id


# Distinct wording so the near-duplicate filter keeps them all.
FOLLOW_UP_POOL = [
    "Which dataset did the evaluation examine?", "How were the baselines tuned?",
    "What threat model is assumed?", "Why was the interpreter designed this way?",
    "Which policies are enforced at runtime?", "How expensive is the approach in tokens?",
    "What happens when a tool call is denied?", "Who wrote the capability rules?",
]


class FakeModel:
    """Scripted model; records every task prompt it receives."""

    def __init__(self, types=("method",), follow_ups=None, fail_on=None):
        self.types, self.follow_ups, self.fail_on = list(types), follow_ups, fail_on
        self.tasks: list[str] = []

    def __call__(self, request: LLMRequest) -> str:
        task = request.messages[2].content  # system, paper, task (+ repair turns)
        self.tasks.append(task)
        if "root node" in task:
            return json.dumps({
                "headline": "CaMeL defends agents against prompt injection.",
                "summary": "A defense.",
                "paper_types": self.types,
                "quotes": [{"text": "We propose CaMeL, a defense against prompt injection.", "page": 1}],
            })
        if "go deeper" in task:
            n = sum("go deeper" in t for t in self.tasks)
            return json.dumps({"questions": self.follow_ups or FOLLOW_UP_POOL[2 * (n - 1): 2 * n]})
        question = re.search(r'Question to answer now:\n"(.*)"', task).group(1)
        if self.fail_on and self.fail_on in question:
            return "not json"
        return json.dumps({
            "in_paper": "limitations" not in question,
            "answer": f"Answer to: {question}",
            "quotes": [
                {"text": "The naive agent succeeded 84% of the time.", "page": 1},  # right text, wrong page
                {"text": "A sentence the paper never contains at all, invented.", "page": 2},
            ],
        })


def builder(model: FakeModel | None = None, max_depth=6) -> tuple[GraphBuilder, FakeModel]:
    model = model or FakeModel()
    registry = ModelRegistry({"fake": ModelSpec(alias="fake", provider="fake", model_id="fake")})
    llm = LLMService(registry, providers={"fake": FakeProvider(model)})
    return GraphBuilder(llm, "fake", max_depth=max_depth), model


def answered_seed(graph_id: str):
    return next(n for n in store.children(store.root(graph_id).id) if n.status == "answered")


# --- build ---------------------------------------------------------------------


async def test_build_answers_seeds_and_stops():
    b, _ = builder()
    graph = await b.build(make_paper())
    root = store.root(graph.id)

    assert root.question == ROOT_QUESTION and root.quotes[0]["verified"]
    assert graph.headline.startswith("CaMeL") and graph.selected_type == "method"
    seeds = store.children(root.id)
    assert len(seeds) == 6 and all(s.origin == "template" for s in seeds)
    assert all(s.status in ("answered", "not_in_paper") for s in seeds)
    # No follow-ups until the user asks for them.
    assert max(n.depth for n in store.graph_nodes(graph.id)) == 1
    assert store.graph_usage(graph.id)["calls"] == 1 + 6


async def test_multiple_types_wait_for_user_choice():
    b, _ = builder(FakeModel(types=["benchmark", "method"]))
    graph = await b.build(make_paper())
    assert graph.selected_type is None and graph.paper_types == ["benchmark", "method"]
    assert store.children(store.root(graph.id).id) == []

    await b.start(graph.id, "benchmark")
    seeds = store.children(store.root(graph.id).id)
    assert seeds[1].question == "How large is the benchmark?"
    with pytest.raises(ActionNotAllowed):
        await b.start(graph.id, "method")  # only once


async def test_explicit_type_skips_choice():
    b, _ = builder(FakeModel(types=["benchmark", "method"]))
    graph = await b.build(make_paper(), paper_type="survey")
    assert graph.selected_type == "survey"
    assert store.children(store.root(graph.id).id)[0].question.startswith("What area does this survey")


async def test_quotes_are_verified_and_page_corrected():
    b, _ = builder()
    graph = await b.build(make_paper())
    real, invented = answered_seed(graph.id).quotes
    assert real["verified"] and real["page"] == 2 and real["claimed_page"] == 1
    assert not invented["verified"]


# --- follow-ups ----------------------------------------------------------------


async def test_followups_are_unanswered_children_and_see_other_branches():
    b, model = builder()
    graph = await b.build(make_paper())
    seed = answered_seed(graph.id)

    added = await b.suggest_followups(seed.id)
    assert len(added) == 2 and all(n.status == "suggested" and n.answer is None for n in added)
    assert all(n.parent_id == seed.id and n.depth == 2 for n in added)
    prompt = model.tasks[-1]
    assert f"A: Answer to: {seed.question}" in prompt  # its own branch, with answers
    assert "How was the approach evaluated?" in prompt  # questions from other branches


async def test_second_followup_click_does_nothing():
    b, _ = builder()
    graph = await b.build(make_paper())
    seed = answered_seed(graph.id)
    await b.suggest_followups(seed.id)
    with pytest.raises(ActionNotAllowed, match="already has follow-up"):
        await b.suggest_followups(seed.id)


async def test_not_in_paper_node_allows_nothing():
    b, _ = builder()
    graph = await b.build(make_paper())
    node = next(n for n in store.children(store.root(graph.id).id) if n.status == "not_in_paper")
    with pytest.raises(ActionNotAllowed):
        await b.suggest_followups(node.id)
    with pytest.raises(ActionNotAllowed):
        await b.answer(node.id)


async def test_unanswered_node_must_be_answered_before_followups():
    b, _ = builder()
    graph = await b.build(make_paper())
    child = (await b.suggest_followups(answered_seed(graph.id).id))[0]
    with pytest.raises(ActionNotAllowed, match="Answer this node first"):
        await b.suggest_followups(child.id)
    answered = await b.answer(child.id)
    assert answered.status == "answered"
    with pytest.raises(ActionNotAllowed, match="already answered"):
        await b.answer(child.id)


async def test_concurrent_followup_calls_run_one_at_a_time():
    b, model = builder()
    graph = await b.build(make_paper())
    seeds = [n for n in store.children(store.root(graph.id).id) if n.status == "answered"][:2]
    await asyncio.gather(*(b.suggest_followups(s.id) for s in seeds))
    first, second = [t for t in model.tasks if "go deeper" in t]
    # The second call saw the questions added by the first.
    assert "Which dataset did the evaluation examine?" in second


async def test_duplicate_followups_are_dropped():
    b, _ = builder(FakeModel(follow_ups=["How was the approach evaluated?", "What is new here?"]))
    graph = await b.build(make_paper())
    added = await b.suggest_followups(answered_seed(graph.id).id)
    assert [n.question for n in added] == ["What is new here?"]


async def test_max_depth_blocks_followups():
    b, _ = builder(max_depth=1)
    graph = await b.build(make_paper())
    with pytest.raises(ActionNotAllowed, match="Maximum depth"):
        await b.suggest_followups(answered_seed(graph.id).id)


# --- user edits ----------------------------------------------------------------


async def test_edit_marks_answer_outdated_until_reanswered():
    b, _ = builder()
    graph = await b.build(make_paper())
    seed = answered_seed(graph.id)
    edited = b.edit_question(seed.id, "What exactly is novel?")
    assert edited.answer_outdated
    with pytest.raises(ActionNotAllowed, match="answer it again"):
        await b.suggest_followups(seed.id)
    reanswered = await b.answer(seed.id)
    assert not reanswered.answer_outdated and reanswered.answer == "Answer to: What exactly is novel?"


async def test_reanswering_edited_node_replaces_its_subtree():
    b, _ = builder()
    graph = await b.build(make_paper())
    seed = answered_seed(graph.id)
    child = (await b.suggest_followups(seed.id))[0]
    await b.answer(child.id)
    await b.suggest_followups(child.id)  # grandchildren
    assert len(store.descendant_ids(seed.id)) == 4

    b.edit_question(seed.id, "What exactly is novel?")
    assert len(store.descendant_ids(seed.id)) == 4  # editing alone deletes nothing
    await b.answer(seed.id)
    assert store.descendant_ids(seed.id) == []
    assert (await b.suggest_followups(seed.id))  # fresh follow-ups for the new question


async def test_failed_reanswer_keeps_subtree():
    model = FakeModel()
    b, _ = builder(model)
    graph = await b.build(make_paper())
    seed = answered_seed(graph.id)
    await b.suggest_followups(seed.id)
    b.edit_question(seed.id, "What is the core idea, restated?")
    model.fail_on = "restated"
    node = await b.answer(seed.id)
    assert node.status == "error" and len(store.descendant_ids(seed.id)) == 2


async def test_regenerate_replaces_subtree():
    b, _ = builder()
    graph = await b.build(make_paper())
    seed = answered_seed(graph.id)
    await b.suggest_followups(seed.id)
    await b.answer(seed.id, force=True)
    assert store.descendant_ids(seed.id) == []


async def test_editing_root_restarts_graph_from_new_question():
    b, model = builder()
    graph = await b.build(make_paper())
    root = store.root(graph.id)
    b.edit_question(root.id, "How does CaMeL separate control and data flow?")
    root = await b.answer(root.id)

    assert root.answer == "Answer to: How does CaMeL separate control and data flow?"
    assert "(none: this is the root question)" in model.tasks[-1]
    assert [n.id for n in store.graph_nodes(graph.id)] == [root.id]  # everything below is gone
    assert store.get_graph(graph.id).headline.startswith("CaMeL")  # paper-level info kept
    assert len(await b.suggest_followups(root.id)) == 2


async def test_ask_adds_answered_user_question():
    b, _ = builder()
    graph = await b.build(make_paper())
    root = store.root(graph.id)
    node = await b.ask(root.id, "Did they only use AgentDojo?")
    assert node.origin == "user" and node.parent_id == root.id and node.status == "answered"


async def test_failed_answer_marks_node_error_and_can_retry():
    model = FakeModel(fail_on="core idea")
    b, _ = builder(model)
    graph = await b.build(make_paper())
    node = next(n for n in store.graph_nodes(graph.id) if "core idea" in n.question)
    assert node.status == "error"
    model.fail_on = None
    assert (await b.answer(node.id)).status == "answered"


def test_unknown_paper_raises():
    with pytest.raises(KeyError):
        asyncio.run(builder()[0].build("missing"))
