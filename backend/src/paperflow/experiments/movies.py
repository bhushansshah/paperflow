"""Growth "movies" for experiment D1 (node placement).

A movie is the sequence of changes a graph went through while it was built, in order:

    appear  [ids]   boxes appear (root; seed questions; one "Suggest follow-ups" result; one "Ask")
    answer  [id]    a box gets its answer, so it grows taller (final status: answered | not_in_paper)

Layout strategies are compared by replaying the same movies (experiments/d1).

- real movies are rebuilt from the database: box creation times plus the logged answer calls,
  so they contain every click, whether it came from the UI, the CLI or a script;
- scripted movies replay the *same final tree* in another order, as a depth-first,
  breadth-first or random reader would have grown it. They cost nothing and add variety.

Every movie is validated: it must follow the app's rules (children appear only under an
answered box; a box is answered only after it appeared) and end in exactly the final graph.

    uv run python -m paperflow.experiments.movies [--out ../experiments/d1/data] [--random-seeds 1]
"""

from __future__ import annotations

import argparse
import json
import random
import re
from dataclasses import asdict, dataclass
from pathlib import Path

from sqlmodel import select

from paperflow.db import Graph, LLMCall, Node, get_session
from paperflow.graph import store
from paperflow.graph.builder import available_actions
from paperflow.ingest.store import get_paper

# Boxes added under the same parent within this many seconds belong to one click.
APPEAR_GAP_S = 2.0
POLICIES = ("dfs", "bfs", "random")
DEFAULT_OUT = Path(__file__).resolve().parents[4] / "experiments" / "d1" / "data"


@dataclass
class Event:
    type: str  # "appear" | "answer"
    ids: list[str]
    t: float | None = None  # seconds since the graph was created (real movies only)


class InvalidMovie(Exception):
    pass


# --- graph snapshot ----------------------------------------------------------------------


def graph_record(graph_id: str) -> dict:
    """The final graph: everything needed to render and measure each box."""
    graph = store.get_graph(graph_id)
    paper = get_paper(graph.paper_id)
    nodes = sorted(store.graph_nodes(graph_id), key=lambda n: (n.depth, n.parent_id or "", n.position))
    kids: dict[str, list[Node]] = {}
    for n in nodes:
        if n.parent_id:
            kids.setdefault(n.parent_id, []).append(n)
    return {
        "graph_id": graph.id,
        "slug": slug(paper.filename if paper else graph.id),
        "paper_title": paper.title if paper else None,
        "paper_type": graph.selected_type,
        "headline": graph.headline,
        "model": graph.model_alias,
        "max_depth": graph.max_depth,
        "nodes": [
            {
                "id": n.id, "parent_id": n.parent_id, "depth": n.depth, "position": n.position,
                "origin": n.origin, "status": n.status, "question": n.question, "answer": n.answer,
                "quotes": [{k: q[k] for k in ("text", "page", "verified")} for q in n.quotes],
                "states": box_states(n, graph, children=kids.get(n.id, [])),
            }
            for n in nodes
        ],
    }


def box_states(node: Node, graph: Graph, *, children: list[Node]) -> dict[str, dict]:
    """The looks a card takes while its graph grows (new card design), with what each shows.

    Only answered questions are cards (answered or not in paper; the root from the start).
    C   the card without a follow-up section
    CF  the card with its follow-up section: one dot per suggested follow-up (seed questions
        under the root, LLM follow-ups elsewhere) and the box showing one of them
    Buttons come from the backend's own `available_actions`, so they match the app exactly.
    Unanswered questions get no looks: they are dots inside their parent's card.
    """
    if node.origin != "root" and node.status not in ("answered", "not_in_paper"):
        return {}
    dots = sorted((c for c in children if c.origin in ("template", "llm")), key=lambda c: c.position)

    def look(with_dots: bool) -> dict:
        n = node.model_copy(update={"answer_outdated": False})
        out = {"status": node.status, "has_followups": with_dots,
               "actions": available_actions(n, graph, with_dots)}
        if with_dots:
            out["dots"] = [{"id": d.id, "question": d.question, "status": d.status} for d in dots]
        return out

    states = {"C": look(False)}
    if dots:
        states["CF"] = look(True)
    return states


def slug(filename: str) -> str:
    stem = Path(filename).stem.lower()
    return re.sub(r"[^a-z0-9]+", "-", stem).strip("-")[:40]


# --- real movies ---------------------------------------------------------------------------


def real_movie(graph_id: str) -> list[Event]:
    nodes = store.graph_nodes(graph_id)
    by_id = {n.id: n for n in nodes}
    t0 = min(n.created_at for n in nodes)
    secs = lambda dt: (dt - t0).total_seconds()  # noqa: E731

    events: list[Event] = []
    # Appear: boxes under the same parent created close together came from one click.
    by_parent: dict[str | None, list[Node]] = {}
    for n in nodes:
        by_parent.setdefault(n.parent_id, []).append(n)
    for siblings in by_parent.values():
        siblings.sort(key=lambda n: n.created_at)
        group: list[Node] = []
        for n in siblings:
            if group and secs(n.created_at) - secs(group[-1].created_at) > APPEAR_GAP_S:
                events.append(Event("appear", [g.id for g in group], secs(group[0].created_at)))
                group = []
            group.append(n)
        if group:
            events.append(Event("appear", [g.id for g in group], secs(group[0].created_at)))

    # Answer: each successful answer call. The root is answered by the root call itself.
    root = next(n for n in nodes if n.parent_id is None)
    events.append(Event("answer", [root.id], secs(root.created_at)))
    with get_session() as session:
        calls = session.exec(
            select(LLMCall).where(
                LLMCall.graph_id == graph_id, LLMCall.operation == "answer_node", LLMCall.status == "ok",
            )
        ).all()
    for c in calls:
        if c.node_id in by_id:  # skip answers of boxes deleted since
            events.append(Event("answer", [c.node_id], secs(c.created_at)))

    # Same instant: a box appears before it is answered.
    events.sort(key=lambda e: (e.t, e.type != "appear"))
    return events


# --- scripted movies ---------------------------------------------------------------------


def scripted_movie(graph: dict, policy: str, seed: int = 0) -> list[Event]:
    """Replay the final tree as a reader following `policy` would have grown it.

    Every policy opens like the app does: the root, then the seed questions, all answered.
    Afterwards, each answered box's children are revealed as the app would add them: the
    LLM follow-ups together (one "Suggest follow-ups" click), each user question on its own
    (an "Ask", which is answered immediately).
    """
    if policy not in POLICIES:
        raise ValueError(f"unknown policy {policy!r}")
    nodes = {n["id"]: n for n in graph["nodes"]}
    kids: dict[str, list[dict]] = {}
    for n in graph["nodes"]:
        if n["parent_id"]:
            kids.setdefault(n["parent_id"], []).append(n)
    for lst in kids.values():
        lst.sort(key=lambda n: n["position"])
    answered_finally = lambda nid: nodes[nid]["status"] != "suggested"  # noqa: E731

    def groups(nid: str) -> list[list[str]]:
        """Clicks that add `nid`'s children: generated ones together, each Ask separately."""
        ch = kids.get(nid, [])
        generated = [c["id"] for c in ch if c["origin"] in ("template", "llm")]
        return ([generated] if generated else []) + [[c["id"]] for c in ch if c["origin"] == "user"]

    events: list[Event] = []
    answered: set[str] = set()

    def appear(ids: list[str]) -> None:
        events.append(Event("appear", ids))
        for i in ids:  # an Ask is answered as part of the same click
            if nodes[i]["origin"] == "user":
                answer(i)

    def answer(nid: str) -> None:
        if nid not in answered and answered_finally(nid):
            events.append(Event("answer", [nid]))
            answered.add(nid)

    root = next(n["id"] for n in graph["nodes"] if n["parent_id"] is None)
    appear([root])
    answer(root)
    for g in groups(root):
        appear(g)
    for c in kids.get(root, []):
        answer(c["id"])
    expanded = {root}

    def expand(nid: str) -> None:
        for g in groups(nid):
            appear(g)
        expanded.add(nid)

    if policy == "dfs":
        def visit(nid: str) -> None:
            for c in kids.get(nid, []):
                answer(c["id"])
                if kids.get(c["id"]):
                    expand(c["id"])
                    visit(c["id"])
        visit(root)
    elif policy == "bfs":
        queue = [c["id"] for c in kids.get(root, [])]
        while queue:
            nid = queue.pop(0)
            if not kids.get(nid):
                continue
            expand(nid)
            for c in kids[nid]:
                answer(c["id"])
                queue.append(c["id"])
    else:  # random: at each step pick any action the app would allow
        rng = random.Random(seed)
        visible = {root, *(c["id"] for c in kids.get(root, []))}
        while True:
            actions = [("answer", n) for n in sorted(visible) if n not in answered and answered_finally(n)]
            actions += [("expand", n) for n in sorted(visible)
                        if n in answered and n not in expanded and kids.get(n)]
            if not actions:
                break
            kind, nid = rng.choice(actions)
            if kind == "answer":
                answer(nid)
            else:
                expand(nid)
                visible.update(c["id"] for c in kids[nid])
    return events


# --- validation ------------------------------------------------------------------------------


def validate(graph: dict, events: list[Event]) -> None:
    """Raise InvalidMovie unless the movie obeys the app's rules and ends in the final graph."""
    nodes = {n["id"]: n for n in graph["nodes"]}
    visible: set[str] = set()
    answered: set[str] = set()
    for i, e in enumerate(events):
        for nid in e.ids:
            if nid not in nodes:
                raise InvalidMovie(f"event {i}: unknown box {nid}")
            parent = nodes[nid]["parent_id"]
            if e.type == "appear":
                if nid in visible:
                    raise InvalidMovie(f"event {i}: box {nid[:8]} appears twice")
                if parent is not None and parent not in answered:
                    raise InvalidMovie(f"event {i}: box {nid[:8]} appears under an unanswered parent")
                visible.add(nid)
            elif e.type == "answer":
                if nid not in visible:
                    raise InvalidMovie(f"event {i}: box {nid[:8]} answered before it appeared")
                answered.add(nid)
            else:
                raise InvalidMovie(f"event {i}: unknown type {e.type}")
        if e.type == "appear" and len({nodes[n]["parent_id"] for n in e.ids}) != 1:
            raise InvalidMovie(f"event {i}: one click added boxes under different parents")
    if visible != set(nodes):
        raise InvalidMovie(f"{len(set(nodes) - visible)} boxes never appear")
    expected = {nid for nid, n in nodes.items() if n["status"] != "suggested"}
    if answered != expected:
        raise InvalidMovie(f"answered boxes differ from the final graph ({len(answered ^ expected)} boxes)")


# --- export ------------------------------------------------------------------------------------


def export(out: Path, random_seeds: int = 1, skip: tuple[str, ...] = ()) -> list[dict]:
    """Write graphs/<slug>.json and movies/<slug>__<policy>.json; return a summary row per movie."""
    (out / "graphs").mkdir(parents=True, exist_ok=True)
    (out / "movies").mkdir(parents=True, exist_ok=True)
    with get_session() as session:
        graph_ids = [g.id for g in session.exec(select(Graph).order_by(Graph.created_at)).all()]

    summary = []
    for gid in graph_ids:
        graph = graph_record(gid)
        if graph["slug"] in skip:
            continue
        (out / "graphs" / f"{graph['slug']}.json").write_text(json.dumps(graph, indent=1))
        movies = [("real", 0, real_movie(gid))]
        movies += [(p, 0, scripted_movie(graph, p)) for p in ("dfs", "bfs")]
        movies += [(f"random{s}", s, scripted_movie(graph, "random", s)) for s in range(random_seeds)]
        for name, seed, events in movies:
            validate(graph, events)
            movie = {"graph": graph["slug"], "graph_id": gid, "policy": name, "seed": seed,
                     "events": [asdict(e) for e in events]}
            (out / "movies" / f"{graph['slug']}__{name}.json").write_text(json.dumps(movie, indent=1))
            summary.append({
                "graph": graph["slug"], "policy": name, "boxes": len(graph["nodes"]), "events": len(events),
                "appear": sum(e.type == "appear" for e in events),
                "answer": sum(e.type == "answer" for e in events),
            })
    return summary


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    parser.add_argument("--random-seeds", type=int, default=1, help="random-reader movies per graph")
    parser.add_argument("--skip", action="append", default=[], help="graph slug to leave out (repeatable)")
    args = parser.parse_args()
    rows = export(args.out, args.random_seeds, tuple(args.skip))
    print(f"{'graph':42} {'movie':8} {'boxes':>5} {'events':>6} {'appear':>6} {'answer':>6}")
    for r in rows:
        print(f"{r['graph']:42} {r['policy']:8} {r['boxes']:5} {r['events']:6} {r['appear']:6} {r['answer']:6}")
    print(f"\n{len(rows)} movies written to {args.out}")


if __name__ == "__main__":
    main()
