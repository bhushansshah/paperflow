"""`paperflow graph ...` commands for building and inspecting graphs from the terminal.

Ids can be shortened to any unique prefix (the tree view shows the first 8 characters).
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import Coroutine
from pathlib import Path
from typing import Annotated, Any, NoReturn

import click
import typer
from rich.console import Console
from rich.markup import escape
from rich.table import Table
from rich.tree import Tree
from sqlmodel import select

from paperflow.db import Graph, Node, get_session, new_id
from paperflow.graph import store
from paperflow.graph.builder import ActionNotAllowed, GraphBuilder
from paperflow.ingest.store import get_paper, ingest_pdf

graph_app = typer.Typer(no_args_is_help=True, help="Build and inspect paper graphs.")
console = Console()

_STATUS_ICON = {
    "answered": "[green]●[/]",
    "suggested": "[dim]○[/]",
    "not_in_paper": "[yellow]∅[/]",
    "error": "[red]✗[/]",
}


@graph_app.command()
def build(
    pdf: Annotated[Path, typer.Argument(exists=True, dir_okay=False)],
    paper_type: Annotated[str | None, typer.Option("--type", help="Skip type detection choice: method|benchmark|survey")] = None,
    model: Annotated[str | None, typer.Option("--model", "-m", help="Model alias (default: DEFAULT_MODEL)")] = None,
    max_depth: int = 6,
    brief: bool = typer.Option(False, help="Show questions only"),
) -> None:
    """Build a new graph: root summary, then the chosen type's seed questions, answered."""
    paper = ingest_pdf(pdf.read_bytes(), pdf.name)
    builder = GraphBuilder(model=model, max_depth=max_depth, run_id=new_id())

    # One event loop for the whole flow: the SDK clients' connection pools are tied to
    # the loop they were first used in.
    async def flow() -> str:
        with console.status(f"Building graph with {builder.model}…"):
            graph = await builder.build(paper.id, paper_type)
        if not graph.selected_type:
            # Several types detected: the user chooses (in the UI this is a picker).
            _print_graph(graph.id, brief=brief)
            choice = await asyncio.to_thread(
                typer.prompt,
                f"\nThis paper looks like: {', '.join(graph.paper_types)}. Which type should the graph follow?",
                type=click.Choice(graph.paper_types), default=graph.paper_types[0],
            )
            with console.status("Answering seed questions…"):
                await builder.start(graph.id, choice)
        return graph.id

    _print_graph(_run(flow()), brief=brief)


@graph_app.command()
def start(graph: str, paper_type: str) -> None:
    """Choose the paper type for a graph whose paper had several, and answer its seed questions."""
    graph_id = store.resolve_id(graph, Graph)
    with console.status("Answering seed questions…"):
        _run(_builder_for(graph_id).start(graph_id, paper_type))
    _print_graph(graph_id)


@graph_app.command()
def answer(node: str, force: bool = typer.Option(False, "--force", help="Regenerate an existing answer")) -> None:
    """[Answer] button: answer an unanswered or edited node. A new answer replaces the node's subtree."""
    node_id = store.resolve_id(node, Node)
    graph_id = store.get_node(node_id).graph_id
    with console.status("Answering…"):
        _run(_builder_for(graph_id).answer(node_id, force=force))
    _print_graph(graph_id, focus=node_id)


@graph_app.command()
def followups(node: str) -> None:
    """[Suggest follow-ups] button: add 2-3 unanswered follow-up questions under an answered node."""
    node_id = store.resolve_id(node, Node)
    graph_id = store.get_node(node_id).graph_id
    with console.status("Suggesting follow-ups…"):
        _run(_builder_for(graph_id).suggest_followups(node_id))
    _print_graph(graph_id, focus=node_id)


@graph_app.command()
def ask(node: str, question: str) -> None:
    """Add your own question under a node and answer it."""
    parent_id = store.resolve_id(node, Node)
    graph_id = store.get_node(parent_id).graph_id
    with console.status("Answering…"):
        _run(_builder_for(graph_id).ask(parent_id, question))
    _print_graph(graph_id, focus=parent_id)


@graph_app.command()
def edit(node: str, question: str) -> None:
    """Change a node's question (root included). The answer is marked outdated; answering
    again replaces everything below the node."""
    node_id = store.resolve_id(node, Node)
    graph_id = store.get_node(node_id).graph_id
    try:
        _builder_for(graph_id).edit_question(node_id, question)
    except ActionNotAllowed as exc:
        _not_allowed(exc)
    _print_graph(graph_id, focus=node_id)


def _builder_for(graph_id: str) -> GraphBuilder:
    return GraphBuilder(model=store.get_graph(graph_id).model_alias, run_id=new_id())


def _run[T](coro: Coroutine[Any, Any, T]) -> T:
    try:
        return asyncio.run(coro)
    except ActionNotAllowed as exc:
        _not_allowed(exc)


def _not_allowed(exc: Exception) -> NoReturn:
    console.print(f"[yellow]Nothing to do: {exc}[/]")
    raise typer.Exit(1)


@graph_app.command()
def show(
    graph: str,
    brief: bool = typer.Option(False, help="Show questions only"),
    as_json: bool = typer.Option(False, "--json", help="Print the graph as JSON"),
) -> None:
    """Print a graph as a tree, with quote checks and total cost."""
    graph_id = store.resolve_id(graph, Graph)
    if as_json:
        print(json.dumps(store.graph_to_dict(graph_id), indent=2))
    else:
        _print_graph(graph_id, brief=brief)


@graph_app.command("list")
def list_graphs() -> None:
    """List all graphs."""
    with get_session() as session:
        graphs = session.exec(select(Graph).order_by(Graph.created_at.desc())).all()
    table = Table("id", "created", "paper", "model", "type", "nodes", "cost $")
    for g in graphs:
        paper = get_paper(g.paper_id)
        usage = store.graph_usage(g.id)
        table.add_row(
            g.id[:8], g.created_at.strftime("%m-%d %H:%M"), escape((paper.title or paper.filename)[:50]),
            g.model_alias, g.selected_type or f"choose: {', '.join(g.paper_types)}",
            str(len(store.graph_nodes(g.id))), f"{usage['cost_usd']:.4f}",
        )
    console.print(table)


# --- rendering -------------------------------------------------------------------


def _print_graph(graph_id: str, *, brief: bool = False, focus: str | None = None) -> None:
    graph = store.get_graph(graph_id)
    paper = get_paper(graph.paper_id)
    nodes = store.graph_nodes(graph_id)
    by_parent: dict[str | None, list[Node]] = {}
    for n in nodes:
        by_parent.setdefault(n.parent_id, []).append(n)

    title = escape(paper.title or paper.filename)
    tree = Tree(f"[bold]{title}[/]\n[italic]{escape(graph.headline or '')}[/]\n"
                f"[dim]graph {graph.id[:8]} · {graph.model_alias} · detected: {', '.join(graph.paper_types)} · "
                f"following: {graph.selected_type or 'not chosen yet'}[/]")

    def add(parent_tree: Tree, node: Node) -> None:
        label = f"{_STATUS_ICON.get(node.status, '?')} [dim]{node.id[:8]}[/] [bold]{escape(node.question)}[/]"
        if node.id == focus:
            label += " [magenta]◀[/]"
        if node.answer_outdated:
            label += " [yellow](question edited — answer outdated)[/]"
        if not brief and node.answer:
            label += f"\n{escape(node.answer)}"
            for q in node.quotes:
                check = "[green]✓[/]" if q["verified"] else "[red]✗ not found in paper[/]"
                label += f"\n[cyan]“{escape(q['text'])}”[/] [dim](p. {q['page']})[/] {check}"
        if node.error:
            label += f"\n[red]{escape(node.error[:300])}[/]"
        branch = parent_tree.add(label)
        for child in by_parent.get(node.id, []):
            add(branch, child)

    for root in by_parent.get(None, []):
        add(tree, root)
    console.print(tree)

    counts = {s: sum(n.status == s for n in nodes) for s in _STATUS_ICON}
    usage = store.graph_usage(graph_id)
    console.print(
        f"\n[green]●[/] answered {counts['answered']}  [dim]○[/] suggested {counts['suggested']}  "
        f"[yellow]∅[/] not in paper {counts['not_in_paper']}  [red]✗[/] error {counts['error']}\n"
        f"LLM calls: {usage['calls']} · tokens in {usage['input_tokens']:,} "
        f"(cached {usage['cached_input_tokens']:,}) / out {usage['output_tokens']:,} · "
        f"cost ${usage['cost_usd']:.4f} · summed latency {usage['total_latency_ms'] / 1000:.1f}s"
    )
