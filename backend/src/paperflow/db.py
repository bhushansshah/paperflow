"""SQLite storage. Interaction-event tables for the user study will be added later."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from sqlalchemy import JSON, Column, inspect, text
from sqlmodel import Field, Session, SQLModel, create_engine

from paperflow.config import get_settings


def _now() -> datetime:
    return datetime.now(UTC)


def new_id() -> str:
    return uuid.uuid4().hex


class Paper(SQLModel, table=True):
    id: str = Field(primary_key=True)  # sha256 of the PDF bytes, so re-uploads dedupe
    filename: str
    title: str | None = None
    n_pages: int
    n_chars: int
    # [{"page": 1, "text": "..."}, ...]
    pages: list[dict[str, Any]] = Field(sa_column=Column(JSON))
    created_at: datetime = Field(default_factory=_now)


class Graph(SQLModel, table=True):
    id: str = Field(default_factory=new_id, primary_key=True)
    paper_id: str = Field(index=True)
    model_alias: str
    headline: str | None = None
    paper_types: list[str] = Field(default_factory=list, sa_column=Column(JSON))
    # The type whose seed questions were used. Chosen by the user when the paper has several.
    selected_type: str | None = None
    max_depth: int
    prompt_version: str
    created_at: datetime = Field(default_factory=_now)
    updated_at: datetime = Field(default_factory=_now)


class Node(SQLModel, table=True):
    """A question in the diagram. `suggested` nodes have a question but no answer yet."""

    id: str = Field(default_factory=new_id, primary_key=True)
    graph_id: str = Field(index=True)
    parent_id: str | None = Field(default=None, index=True)
    depth: int  # root = 0
    position: int = 0  # order among siblings
    question: str
    status: str  # suggested | answered | not_in_paper | error
    origin: str  # root | template | llm | user
    answer: str | None = None
    # Set when the question was edited after it was answered; "Answer" re-answers it.
    answer_outdated: bool = False
    # [{"text", "page", "claimed_page", "verified", "score"}]; empty when no quote supports the answer
    quotes: list[dict[str, Any]] = Field(default_factory=list, sa_column=Column(JSON))
    error: str | None = None
    llm_call_id: str | None = None
    created_at: datetime = Field(default_factory=_now)
    updated_at: datetime = Field(default_factory=_now)


class LLMCall(SQLModel, table=True):
    """One row per provider request (each retry is its own row)."""

    id: str = Field(default_factory=new_id, primary_key=True)
    created_at: datetime = Field(default_factory=_now, index=True)

    # What was called
    model_alias: str = Field(index=True)
    provider: str
    model_id: str
    model_reported: str | None = None

    # Why it was called (see CallContext)
    operation: str = Field(index=True)
    prompt_name: str | None = None
    prompt_version: str | None = None
    paper_id: str | None = Field(default=None, index=True)
    graph_id: str | None = Field(default=None, index=True)
    node_id: str | None = None
    run_id: str | None = Field(default=None, index=True)
    attempt: int = 1

    # Outcome
    status: str  # ok | error | invalid_output
    error: str | None = None
    finish_reason: str | None = None
    latency_ms: int

    # Tokens (normalized, see llm.types.Usage)
    input_tokens: int = 0
    output_tokens: int = 0
    cached_input_tokens: int = 0
    cache_write_tokens: int = 0
    reasoning_tokens: int = 0

    # Cost
    cost_usd: float | None = None
    cost_source: str = "unknown"  # provider | pricing_table | unknown
    # Price table used at call time, so old rows stay correct after models.yaml changes.
    pricing_snapshot: dict[str, Any] | None = Field(default=None, sa_column=Column(JSON))

    # Payloads
    request_json: dict[str, Any] | None = Field(default=None, sa_column=Column(JSON))
    response_text: str | None = None
    response_raw: dict[str, Any] | None = Field(default=None, sa_column=Column(JSON))


_engine = None


def get_engine():
    global _engine
    if _engine is None:
        url = get_settings().database_url
        if url.startswith("sqlite:///"):
            Path(url.removeprefix("sqlite:///")).parent.mkdir(parents=True, exist_ok=True)
        _engine = create_engine(url)
        SQLModel.metadata.create_all(_engine)
        _add_missing_columns(_engine)
    return _engine


def _add_missing_columns(engine) -> None:
    """Minimal migration: add columns introduced after a table was created.

    create_all() only creates missing tables, so new model fields would otherwise break
    existing databases. Columns are added as nullable, with their scalar default if any.
    """
    inspector = inspect(engine)
    with engine.begin() as conn:
        for table in SQLModel.metadata.sorted_tables:
            if not inspector.has_table(table.name):
                continue
            existing = {c["name"] for c in inspector.get_columns(table.name)}
            for column in table.columns:
                if column.name in existing:
                    continue
                ddl = f'ALTER TABLE "{table.name}" ADD COLUMN "{column.name}" {column.type.compile(engine.dialect)}'
                default = column.default.arg if column.default is not None and column.default.is_scalar else None
                if default is not None:
                    ddl += f" DEFAULT {int(default) if isinstance(default, bool) else repr(default)}"
                conn.execute(text(ddl))


def get_session() -> Session:
    # Objects are used after the session closes (API responses, CLI output), so keep them loaded.
    return Session(get_engine(), expire_on_commit=False)
