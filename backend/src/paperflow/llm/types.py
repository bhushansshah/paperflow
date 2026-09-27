"""Provider-neutral request/response types shared by every LLM adapter."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field

Role = Literal["system", "user", "assistant"]


class Message(BaseModel):
    role: Role
    content: str
    # Mark this message as a cacheable prefix (e.g. the full paper text).
    # Adapters translate it to the provider's caching mechanism, or ignore it
    # when caching is automatic (OpenAI, Gemini implicit caching).
    cache: bool = False


class LLMRequest(BaseModel):
    messages: list[Message]
    max_output_tokens: int = 4096
    # Not every model accepts temperature (reasoning models, newer Claude SDKs);
    # adapters drop it where unsupported.
    temperature: float | None = None
    # Ask the provider for JSON-only output where a cheap "JSON mode" exists.
    json_mode: bool = False
    # Stable key that helps providers route repeated prefixes to the same cache
    # (used by OpenAI's prompt_cache_key). Typically the paper id.
    cache_key: str | None = None
    # Provider-specific escape hatch, passed through untouched.
    extra: dict[str, Any] = Field(default_factory=dict)


class Usage(BaseModel):
    """Normalized token counts.

    input_tokens is the TOTAL prompt size, including cached and cache-write tokens,
    so the three input fields satisfy: cached + cache_write <= input.
    output_tokens is everything billed as output, including reasoning/thinking tokens.
    """

    input_tokens: int = 0
    output_tokens: int = 0
    cached_input_tokens: int = 0
    cache_write_tokens: int = 0
    reasoning_tokens: int = 0

    @property
    def uncached_input_tokens(self) -> int:
        return max(self.input_tokens - self.cached_input_tokens - self.cache_write_tokens, 0)


class ProviderResponse(BaseModel):
    """What an adapter returns: raw provider output, normalized."""

    text: str
    usage: Usage
    finish_reason: str | None = None
    # Model name as reported by the provider (may differ from the requested id).
    model_reported: str | None = None
    # Actual billed cost when the provider reports it (OpenRouter does).
    provider_cost_usd: float | None = None
    raw: dict[str, Any] = Field(default_factory=dict)


class CallContext(BaseModel):
    """Why a call was made. Stored with every logged call for later analysis."""

    operation: str = "adhoc"  # e.g. root_summary, expand_node, refine_node
    prompt_name: str | None = None
    prompt_version: str | None = None
    paper_id: str | None = None
    graph_id: str | None = None
    node_id: str | None = None
    run_id: str | None = None  # groups calls from one experiment / CLI invocation


class LLMResponse(BaseModel):
    """What the service returns to callers: provider output + accounting."""

    call_id: str
    model_alias: str
    provider: str
    model_id: str
    text: str
    usage: Usage
    cost_usd: float | None
    cost_source: Literal["provider", "pricing_table", "unknown"]
    latency_ms: int
    finish_reason: str | None = None
