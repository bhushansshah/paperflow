"""SQLite storage. Graph/node/interaction tables will be added alongside the graph builder."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from sqlalchemy import JSON, Column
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
    return _engine


def get_session() -> Session:
    return Session(get_engine())
