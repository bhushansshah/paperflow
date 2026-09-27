"""LLMService: the single entry point for model calls.

It resolves a model alias, dispatches to the right adapter, measures latency,
computes cost, and writes one LLMCall row per provider request.
"""

from __future__ import annotations

import hashlib
import time
from collections.abc import Callable
from functools import lru_cache
from typing import Any

from pydantic import BaseModel, ValidationError
from sqlmodel import Session

from paperflow.config import Settings, get_settings
from paperflow.db import LLMCall, get_session
from paperflow.llm.providers.base import LLMProvider
from paperflow.llm.registry import ModelRegistry, ModelSpec
from paperflow.llm.structured import parse_as, repair_message, schema_instructions
from paperflow.llm.types import (
    CallContext,
    LLMRequest,
    LLMResponse,
    Message,
    ProviderResponse,
)

# Cached messages (the paper text) are stored once in the papers table; logging them on
# every call would bloat the DB, so they are replaced by a hash reference above this size.
_LOG_INLINE_LIMIT = 4000


class MissingAPIKeyError(RuntimeError):
    pass


class StructuredResponse[T: BaseModel](BaseModel):
    data: T
    response: LLMResponse  # the successful attempt
    attempts: int
    total_cost_usd: float | None
    total_latency_ms: int


class LLMService:
    def __init__(
        self,
        registry: ModelRegistry,
        settings: Settings | None = None,
        providers: dict[str, LLMProvider] | None = None,
        session_factory: Callable[[], Session] = get_session,
    ):
        self.registry = registry
        self._settings = settings or get_settings()
        self._providers: dict[str, LLMProvider] = dict(providers or {})
        self._session_factory = session_factory

    def _provider(self, spec: ModelSpec) -> LLMProvider:
        if spec.provider in self._providers:
            return self._providers[spec.provider]
        key = self._settings.api_key_for(spec.provider)
        if not key:
            raise MissingAPIKeyError(
                f"No API key for provider '{spec.provider}'. "
                f"Set {spec.provider.upper()}_API_KEY in backend/.env"
            )
        self._providers[spec.provider] = _build_provider(spec.provider, key)
        return self._providers[spec.provider]

    def has_key(self, spec: ModelSpec) -> bool:
        return spec.provider in self._providers or bool(self._settings.api_key_for(spec.provider))

    async def complete(
        self,
        model: str,
        request: LLMRequest,
        context: CallContext | None = None,
        *,
        attempt: int = 1,
    ) -> LLMResponse:
        spec = self.registry.get(model)
        context = context or CallContext()
        provider = self._provider(spec)

        start = time.perf_counter()
        try:
            result = await provider.complete(spec, request)
        except Exception as exc:
            self._log(spec, request, context, attempt, None, _elapsed_ms(start), error=exc)
            raise
        latency_ms = _elapsed_ms(start)

        cost, source = _cost(spec, result)
        call_id = self._log(spec, request, context, attempt, result, latency_ms, cost=cost, cost_source=source)
        return LLMResponse(
            call_id=call_id,
            model_alias=spec.alias,
            provider=spec.provider,
            model_id=spec.model_id,
            text=result.text,
            usage=result.usage,
            cost_usd=cost,
            cost_source=source,
            latency_ms=latency_ms,
            finish_reason=result.finish_reason,
        )

    async def complete_structured[T: BaseModel](
        self,
        model: str,
        request: LLMRequest,
        schema: type[T],
        context: CallContext | None = None,
        *,
        max_repairs: int = 1,
    ) -> StructuredResponse[T]:
        """Call the model and validate its output against `schema`, retrying with the error."""
        messages = list(request.messages)
        # Schema goes at the END so the cacheable prefix (system + paper) stays identical
        # across different operations.
        last = messages[-1]
        messages[-1] = last.model_copy(update={"content": f"{last.content}\n\n{schema_instructions(schema)}"})
        req = request.model_copy(update={"messages": messages, "json_mode": True})

        responses: list[LLMResponse] = []
        for attempt in range(1, max_repairs + 2):
            resp = await self.complete(model, req, context, attempt=attempt)
            responses.append(resp)
            try:
                data = parse_as(schema, resp.text)
            except (ValidationError, ValueError) as exc:
                self._mark_invalid(resp.call_id, exc)
                if attempt > max_repairs:
                    raise
                req = req.model_copy(update={"messages": [
                    *req.messages,
                    Message(role="assistant", content=resp.text),
                    Message(role="user", content=repair_message(exc)),
                ]})
                continue
            costs = [r.cost_usd for r in responses]
            return StructuredResponse[schema](
                data=data,
                response=resp,
                attempts=attempt,
                total_cost_usd=None if None in costs else sum(costs),
                total_latency_ms=sum(r.latency_ms for r in responses),
            )
        raise AssertionError("unreachable")

    # --- logging ---------------------------------------------------------------

    def _log(
        self,
        spec: ModelSpec,
        request: LLMRequest,
        context: CallContext,
        attempt: int,
        result: ProviderResponse | None,
        latency_ms: int,
        *,
        cost: float | None = None,
        cost_source: str = "unknown",
        error: Exception | None = None,
    ) -> str:
        usage = result.usage if result else None
        row = LLMCall(
            model_alias=spec.alias,
            provider=spec.provider,
            model_id=spec.model_id,
            model_reported=result.model_reported if result else None,
            **context.model_dump(),
            attempt=attempt,
            status="ok" if error is None else "error",
            error=f"{type(error).__name__}: {error}" if error else None,
            finish_reason=result.finish_reason if result else None,
            latency_ms=latency_ms,
            **(usage.model_dump() if usage else {}),
            cost_usd=cost,
            cost_source=cost_source,
            pricing_snapshot=spec.pricing.model_dump(),
            request_json=_loggable_request(request),
            response_text=result.text if result else None,
            response_raw=result.raw if result else None,
        )
        with self._session_factory() as session:
            session.add(row)
            session.commit()
            return row.id

    def _mark_invalid(self, call_id: str, exc: Exception) -> None:
        with self._session_factory() as session:
            row = session.get(LLMCall, call_id)
            if row:
                row.status = "invalid_output"
                row.error = f"{type(exc).__name__}: {exc}"[:4000]
                session.add(row)
                session.commit()


def _build_provider(name: str, api_key: str) -> LLMProvider:
    # Imported lazily so a missing optional SDK only matters when that provider is used.
    if name == "openai":
        from paperflow.llm.providers.openai_compat import OpenAIProvider
        return OpenAIProvider(api_key)
    if name == "openrouter":
        from paperflow.llm.providers.openai_compat import OpenRouterProvider
        return OpenRouterProvider(api_key)
    if name == "anthropic":
        from paperflow.llm.providers.anthropic_provider import AnthropicProvider
        return AnthropicProvider(api_key)
    if name == "gemini":
        from paperflow.llm.providers.gemini_provider import GeminiProvider
        return GeminiProvider(api_key)
    if name == "fake":
        from paperflow.llm.providers.fake import FakeProvider
        return FakeProvider()
    raise ValueError(f"Unknown provider '{name}'")


def _cost(spec: ModelSpec, result: ProviderResponse) -> tuple[float | None, str]:
    if result.provider_cost_usd is not None:
        return result.provider_cost_usd, "provider"
    cost = spec.pricing.cost(result.usage)
    return (cost, "pricing_table") if cost is not None else (None, "unknown")


def _loggable_request(request: LLMRequest) -> dict[str, Any]:
    data = request.model_dump()
    for m in data["messages"]:
        if m["cache"] and len(m["content"]) > _LOG_INLINE_LIMIT:
            digest = hashlib.sha256(m["content"].encode()).hexdigest()[:16]
            m["content"] = f"<<cached content: {len(m['content'])} chars, sha256:{digest}>>"
    return data


def _elapsed_ms(start: float) -> int:
    return int((time.perf_counter() - start) * 1000)


@lru_cache
def get_llm_service() -> LLMService:
    settings = get_settings()
    return LLMService(ModelRegistry.from_yaml(settings.models_file), settings)

