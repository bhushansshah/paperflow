"""Developer CLI: compare models, ingest papers, inspect logged calls.

    uv run paperflow models
    uv run paperflow ingest paper.pdf
    uv run paperflow ask "What is this paper doing?" --pdf paper.pdf -m claude-sonnet -m gpt-sol
    uv run paperflow calls
    uv run paperflow graph --help
"""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Annotated

import typer
from rich.console import Console
from rich.table import Table
from sqlalchemy import func
from sqlmodel import select

from paperflow.config import get_settings
from paperflow.db import LLMCall, get_session, new_id
from paperflow.ingest.pdf import paper_prompt_text
from paperflow.ingest.store import ingest_pdf
from paperflow.graph.cli import graph_app
from paperflow.llm import CallContext, LLMRequest, LLMResponse, Message, get_llm_service

app = typer.Typer(no_args_is_help=True, add_completion=False)
app.add_typer(graph_app, name="graph")
console = Console()


@app.command()
def models() -> None:
    """List registered models and whether their API key is configured."""
    service = get_llm_service()
    table = Table("alias", "provider", "model id", "$/1M in", "$/1M out", "$/1M cached", "key")
    for spec in service.registry.all():
        p = spec.pricing
        table.add_row(
            spec.alias, spec.provider, spec.model_id,
            _num(p.input), _num(p.output), _num(p.cached_input),
            "[green]yes[/]" if service.has_key(spec) else "[red]missing[/]",
        )
    console.print(table)


@app.command()
def ingest(
    pdf: Annotated[Path, typer.Argument(exists=True, dir_okay=False)],
    force: bool = typer.Option(False, "--force", help="Re-extract even if already stored"),
) -> None:
    """Extract a PDF and store it. Prints the paper id."""
    paper = ingest_pdf(pdf.read_bytes(), pdf.name, force=force)
    console.print(f"[bold]{paper.title or pdf.name}[/]")
    console.print(f"id: {paper.id}\npages: {paper.n_pages}\nchars: {paper.n_chars:,} (~{paper.n_chars // 4:,} tokens)")


@app.command()
def ask(
    prompt: str,
    model: Annotated[list[str] | None, typer.Option("--model", "-m", help="Model alias; repeat to compare. Defaults to DEFAULT_MODEL")] = None,
    pdf: Annotated[Path | None, typer.Option(exists=True, dir_okay=False, help="Include this paper as context")] = None,
    max_tokens: int = 1024,
    show: bool = typer.Option(True, help="Print each model's answer"),
) -> None:
    """Send one prompt to one or more models concurrently and compare cost/tokens/latency."""
    model = model or [get_settings().default_model]
    messages = [Message(role="system", content="You are an expert research assistant helping a reader understand an academic paper.")]
    paper_id = None
    if pdf:
        paper = ingest_pdf(pdf.read_bytes(), pdf.name)
        paper_id = paper.id
        messages.append(Message(role="user", content=f"<paper>\n{paper_prompt_text(paper.pages)}\n</paper>", cache=True))
    messages.append(Message(role="user", content=prompt))

    request = LLMRequest(messages=messages, max_output_tokens=max_tokens, cache_key=paper_id)
    context = CallContext(operation="cli_ask", paper_id=paper_id, run_id=new_id())
    results = asyncio.run(_run_all(model, request, context))

    table = Table("model", "status", "in tok", "cached", "out tok", "cost $", "latency s")
    for alias, res in zip(model, results, strict=True):
        if isinstance(res, Exception):
            table.add_row(alias, f"[red]{type(res).__name__}[/]", "", "", "", "", "")
            console.print(f"[red]{alias}: {res}[/]")
            continue
        u = res.usage
        table.add_row(
            alias, "ok", f"{u.input_tokens:,}", f"{u.cached_input_tokens:,}", f"{u.output_tokens:,}",
            _cost(res.cost_usd), f"{res.latency_ms / 1000:.1f}",
        )
        if show:
            console.rule(f"[bold]{alias}[/] ({res.model_id})")
            console.print(res.text)
    console.rule()
    console.print(table)


async def _run_all(aliases: list[str], request: LLMRequest, context: CallContext) -> list[LLMResponse | Exception]:
    service = get_llm_service()
    return await asyncio.gather(
        *(service.complete(a, request, context) for a in aliases), return_exceptions=True
    )


@app.command()
def calls(limit: int = 20, run: str | None = None) -> None:
    """Show recent LLM calls and per-model totals."""
    with get_session() as session:
        q = select(LLMCall).order_by(LLMCall.created_at.desc()).limit(limit)
        if run:
            q = q.where(LLMCall.run_id == run)
        rows = session.exec(q).all()
        table = Table("time", "model", "operation", "status", "in", "cached", "out", "cost $", "latency s")
        for r in rows:
            table.add_row(
                r.created_at.strftime("%m-%d %H:%M:%S"), r.model_alias, r.operation, r.status,
                f"{r.input_tokens:,}", f"{r.cached_input_tokens:,}", f"{r.output_tokens:,}",
                _cost(r.cost_usd), f"{r.latency_ms / 1000:.1f}",
            )
        console.print(table)

        totals = session.exec(
            select(
                LLMCall.model_alias, func.count(), func.sum(LLMCall.input_tokens),
                func.sum(LLMCall.output_tokens), func.sum(LLMCall.cost_usd), func.avg(LLMCall.latency_ms),
            ).group_by(LLMCall.model_alias)
        ).all()
        t = Table("model", "calls", "in tok", "out tok", "total $", "avg latency s", title="Totals")
        for alias, n, tin, tout, cost, lat in totals:
            t.add_row(alias, str(n), f"{tin or 0:,}", f"{tout or 0:,}", _cost(cost), f"{(lat or 0) / 1000:.1f}")
        console.print(t)


def _num(v: float | None) -> str:
    return "?" if v is None else f"{v:g}"


def _cost(v: float | None) -> str:
    return "?" if v is None else f"{v:.5f}"


if __name__ == "__main__":
    app()
