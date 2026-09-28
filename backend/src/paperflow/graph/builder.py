"""Question-tree graph builder. The user drives growth one node at a time.

- build():             root call ("What is this paper doing?") -> headline, summary, paper types.
                       With one type, continues with start(); with several, the user picks one.
- start():             adds the chosen type's seed questions under the root and answers them in parallel.
- answer():            answers an unanswered node (or one whose question was edited).
- suggest_followups(): adds 2-3 unanswered follow-up questions under an answered node that has none.
                       Runs one at a time per graph, so each call sees every question already present.
- ask():               adds a user-written question under a node and answers it.
- edit_question():     changes a question; an existing answer is marked outdated.

Actions that do not apply to a node (e.g. anything on a `not_in_paper` node) raise
ActionNotAllowed; the UI hides those buttons.
"""

from __future__ import annotations

import asyncio
import re

from rapidfuzz import fuzz

from paperflow.config import get_settings
from paperflow.db import Graph, Node, Paper
from paperflow.graph import prompts, store
from paperflow.graph.schemas import AnswerOutput, FollowUpOutput, PaperType, Quote, RootOutput
from paperflow.ingest.pdf import locate_quote, paper_prompt_text
from paperflow.ingest.store import get_paper
from paperflow.llm import CallContext, LLMRequest, LLMService, Message, get_llm_service

ROOT_QUESTION = "What is this paper doing?"
PAPER_TYPES: tuple[str, ...] = PaperType.__args__
MAX_QUOTES = 2
MIN_FOLLOW_UPS, MAX_FOLLOW_UPS = 2, 3
# Near-identical wording only; duplicates in meaning are handled by the prompt.
DUPLICATE_SIMILARITY = 88


class ActionNotAllowed(Exception):
    """The requested action does not apply to this node or graph in its current state."""


class GraphBuilder:
    def __init__(
        self,
        llm: LLMService | None = None,
        model: str | None = None,
        *,
        prompt_version: str = "v2",
        max_words: int = 120,
        max_depth: int = 6,
        run_id: str | None = None,
    ):
        self.llm = llm or get_llm_service()
        self.model = model or get_settings().default_model
        self.prompt_version = prompt_version
        self.max_words = max_words
        self.max_depth = max_depth
        self.run_id = run_id
        self._paper_text: dict[str, str] = {}

    # --- operations ------------------------------------------------------------

    async def build(self, paper_id: str, paper_type: str | None = None) -> Graph:
        """Create the root. Also starts the graph if the type is known (given, or only one detected)."""
        paper = _require_paper(paper_id)
        graph = Graph(paper_id=paper.id, model_alias=self.model, max_depth=self.max_depth,
                      prompt_version=self.prompt_version)
        store.save(graph)

        task = prompts.render("root", self.prompt_version, max_words=self.max_words)
        out, call_id = await self._call(graph, paper, "root", task, RootOutput, operation="build_root")

        root = Node(
            graph_id=graph.id, depth=0, question=ROOT_QUESTION, status="answered", origin="root",
            answer=out.summary, quotes=_verify_quotes(paper, out.quotes), llm_call_id=call_id,
        )
        graph.headline = out.headline
        graph.paper_types = list(dict.fromkeys(out.paper_types))
        store.save(graph, root)

        if paper_type or len(graph.paper_types) == 1:
            await self.start(graph.id, paper_type or graph.paper_types[0])
        return store.get_graph(graph.id)

    async def start(self, graph_id: str, paper_type: str) -> list[Node]:
        """Add the seed questions for `paper_type` under the root and answer them in parallel."""
        graph = store.get_graph(graph_id)
        if graph.selected_type:
            raise ActionNotAllowed(f"Graph already started with type '{graph.selected_type}'")
        if paper_type not in PAPER_TYPES:
            raise ActionNotAllowed(f"Unknown paper type '{paper_type}'. Choose from: {', '.join(PAPER_TYPES)}")
        graph.selected_type = paper_type
        store.save(graph)

        root = store.root(graph_id)
        seeds = self._add_children(graph, root, prompts.seed_questions([paper_type]), origin="template")
        return list(await asyncio.gather(*(self.answer(n.id) for n in seeds)))

    async def answer(self, node_id: str, *, force: bool = False) -> Node:
        """Answer a node that has no answer yet (or an outdated one). `force` regenerates any answer."""
        node = store.get_node(node_id)
        if not force:
            if node.status == "not_in_paper":
                raise ActionNotAllowed("The paper does not answer this question")
            if node.status == "answered" and not node.answer_outdated:
                raise ActionNotAllowed("Node is already answered")
        graph = store.get_graph(node.graph_id)
        paper = _require_paper(graph.paper_id)

        task = prompts.render(
            "answer", self.prompt_version,
            path=_format_path(store.ancestors(node)),
            question=node.question,
            max_words=self.max_words,
        )
        try:
            out, call_id = await self._call(graph, paper, "answer", task, AnswerOutput,
                                            operation="answer_node", node_id=node.id)
        except Exception as exc:
            node.status, node.error = "error", f"{type(exc).__name__}: {exc}"[:2000]
            store.save(node)
            return node

        node.status = "answered" if out.in_paper else "not_in_paper"
        node.answer = out.answer
        node.answer_outdated = False
        node.quotes = _verify_quotes(paper, out.quotes)
        node.error = None
        node.llm_call_id = call_id
        store.save(node)
        return node

    async def suggest_followups(self, node_id: str) -> list[Node]:
        """Add 2-3 unanswered follow-up questions under an answered node without children."""
        node = store.get_node(node_id)
        if node.status != "answered":
            raise ActionNotAllowed(
                "The paper does not answer this question" if node.status == "not_in_paper"
                else "Answer this node first"
            )
        if node.answer_outdated:
            raise ActionNotAllowed("The question was edited; answer it again first")
        graph = store.get_graph(node.graph_id)
        if node.depth >= graph.max_depth:
            raise ActionNotAllowed(f"Maximum depth ({graph.max_depth}) reached")

        # One follow-up call at a time per graph: each call must see the questions the
        # previous one added, otherwise quick clicks on two nodes could suggest duplicates.
        async with _followup_lock(graph.id):
            if store.children(node.id):
                raise ActionNotAllowed("Node already has follow-up questions")
            paper = _require_paper(graph.paper_id)
            path = [*store.ancestors(node), node]
            path_ids = {n.id for n in path}
            elsewhere = [n.question for n in store.graph_nodes(graph.id) if n.id not in path_ids]
            task = prompts.render(
                "followups", self.prompt_version,
                path=_format_path(path),
                existing="\n".join(f"- {q}" for q in elsewhere) or "(none yet)",
                n_min=MIN_FOLLOW_UPS, n_max=MAX_FOLLOW_UPS,
            )
            out, _ = await self._call(graph, paper, "followups", task, FollowUpOutput,
                                      operation="suggest_followups", node_id=node.id)
            return self._add_children(graph, node, out.questions[:MAX_FOLLOW_UPS], origin="llm")

    async def ask(self, parent_id: str, question: str) -> Node:
        """Add the user's own question under a node and answer it."""
        parent = store.get_node(parent_id)
        graph = store.get_graph(parent.graph_id)
        node = Node(
            graph_id=graph.id, parent_id=parent.id, depth=parent.depth + 1,
            position=len(store.children(parent.id)), question=question.strip(),
            status="suggested", origin="user",
        )
        store.save(node)
        return await self.answer(node.id)

    def edit_question(self, node_id: str, question: str) -> Node:
        node = store.get_node(node_id)
        if node.origin == "root":
            raise ActionNotAllowed("The root question cannot be edited")
        node.question = question.strip()
        if node.answer is not None:
            node.answer_outdated = True
            if node.status == "not_in_paper":
                node.status = "answered"  # the new question may be answerable; re-answer decides
        store.save(node)
        return node

    # --- helpers ---------------------------------------------------------------

    def _add_children(self, graph: Graph, parent: Node, questions: list[str], *, origin: str) -> list[Node]:
        existing = [n.question for n in store.graph_nodes(graph.id)]
        start = len(store.children(parent.id))
        added: list[Node] = []
        for q in (q.strip() for q in questions):
            if not q or _is_duplicate(q, existing):
                continue
            existing.append(q)
            added.append(Node(
                graph_id=graph.id, parent_id=parent.id, depth=parent.depth + 1,
                position=start + len(added), question=q, status="suggested", origin=origin,
            ))
        store.save(*added)
        return added

    async def _call[T](self, graph: Graph, paper: Paper, prompt_name: str, task: str,
                       schema: type[T], *, operation: str, node_id: str | None = None) -> tuple[T, str]:
        if paper.id not in self._paper_text:
            self._paper_text[paper.id] = paper_prompt_text(paper.pages)
        request = LLMRequest(
            messages=[
                Message(role="system", content=prompts.render("system", self.prompt_version)),
                Message(role="user", content=f"<paper>\n{self._paper_text[paper.id]}\n</paper>", cache=True),
                Message(role="user", content=task),
            ],
            cache_key=paper.id,
        )
        context = CallContext(
            operation=operation, prompt_name=prompt_name, prompt_version=self.prompt_version,
            paper_id=paper.id, graph_id=graph.id, node_id=node_id, run_id=self.run_id,
        )
        result = await self.llm.complete_structured(graph.model_alias, request, schema, context)
        return result.data, result.response.call_id


_followup_locks: dict[str, tuple[asyncio.AbstractEventLoop, asyncio.Lock]] = {}


def _followup_lock(graph_id: str) -> asyncio.Lock:
    # asyncio locks belong to one event loop; recreate if the loop changed (CLI runs, tests).
    # In-process only: fine for a single backend worker.
    loop = asyncio.get_running_loop()
    entry = _followup_locks.get(graph_id)
    if entry is None or entry[0] is not loop:
        entry = _followup_locks[graph_id] = (loop, asyncio.Lock())
    return entry[1]


def _require_paper(paper_id: str) -> Paper:
    paper = get_paper(paper_id)
    if paper is None:
        raise KeyError(f"Paper '{paper_id}' not found; ingest it first")
    return paper


def _format_path(path: list[Node]) -> str:
    return "\n".join(
        f"{i}. Q: {n.question}\n   A: {n.answer or '(not answered)'}" for i, n in enumerate(path, 1)
    )


def _verify_quotes(paper: Paper, quotes: list[Quote]) -> list[dict]:
    """Check each quote against the extracted text (G4); unverified quotes are kept but flagged."""
    verified = []
    for q in quotes[:MAX_QUOTES]:
        match = locate_quote(paper.pages, q.text)
        verified.append({
            "text": q.text,
            "page": match["page"] if match else q.page,
            "claimed_page": q.page,
            "verified": match is not None,
            "score": match["score"] if match else None,
        })
    return verified


def _normalize(q: str) -> str:
    return re.sub(r"[^a-z0-9 ]", "", q.lower()).strip()


def _is_duplicate(question: str, existing: list[str]) -> bool:
    q = _normalize(question)
    return any(fuzz.ratio(q, _normalize(e)) >= DUPLICATE_SIMILARITY for e in existing)
