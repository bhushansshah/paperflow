"""OpenAI and OpenRouter adapters (OpenRouter speaks the OpenAI Chat Completions API)."""

from __future__ import annotations

from typing import Any

from openai import AsyncOpenAI

from paperflow.llm.registry import ModelSpec
from paperflow.llm.types import LLMRequest, Message, ProviderResponse, Usage

OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1"
# OpenRouter only honours explicit cache_control breakpoints for these vendors;
# other models cache automatically (or not at all).
_OPENROUTER_EXPLICIT_CACHE_PREFIXES = ("anthropic/", "google/")


class OpenAIProvider:
    name = "openai"

    def __init__(self, api_key: str, base_url: str | None = None):
        self._client = AsyncOpenAI(api_key=api_key, base_url=base_url)

    def _message(self, spec: ModelSpec, m: Message) -> dict[str, Any]:
        # OpenAI caches long prefixes automatically; the cache flag needs no translation.
        return {"role": m.role, "content": m.content}

    def _params(self, spec: ModelSpec, request: LLMRequest) -> dict[str, Any]:
        params: dict[str, Any] = {"max_completion_tokens": request.max_output_tokens}
        if request.json_mode:
            params["response_format"] = {"type": "json_object"}
        if request.cache_key:
            params["prompt_cache_key"] = request.cache_key
        return params

    async def complete(self, spec: ModelSpec, request: LLMRequest) -> ProviderResponse:
        params = self._params(spec, request)
        if request.temperature is not None and spec.supports_temperature:
            params["temperature"] = request.temperature
        params.update(request.extra)

        resp = await self._client.chat.completions.create(
            model=spec.model_id,
            messages=[self._message(spec, m) for m in request.messages],
            **params,
        )
        choice = resp.choices[0]
        return ProviderResponse(
            text=choice.message.content or "",
            usage=_usage(resp.usage),
            finish_reason=choice.finish_reason,
            model_reported=resp.model,
            provider_cost_usd=_reported_cost(resp.usage),
            raw=resp.model_dump(mode="json"),
        )


class OpenRouterProvider(OpenAIProvider):
    name = "openrouter"

    def __init__(self, api_key: str):
        super().__init__(api_key=api_key, base_url=OPENROUTER_BASE_URL)

    def _message(self, spec: ModelSpec, m: Message) -> dict[str, Any]:
        if m.cache and spec.model_id.startswith(_OPENROUTER_EXPLICIT_CACHE_PREFIXES):
            return {
                "role": m.role,
                "content": [
                    {"type": "text", "text": m.content, "cache_control": {"type": "ephemeral"}}
                ],
            }
        return {"role": m.role, "content": m.content}

    def _params(self, spec: ModelSpec, request: LLMRequest) -> dict[str, Any]:
        # JSON mode support varies by upstream model on OpenRouter, so we rely on the
        # prompt + validation instead. Ask OpenRouter to include billed cost in usage.
        return {
            "max_tokens": request.max_output_tokens,
            "extra_body": {"usage": {"include": True}},
        }


def _usage(u: Any) -> Usage:
    if u is None:
        return Usage()
    prompt_details = u.prompt_tokens_details
    completion_details = u.completion_tokens_details
    return Usage(
        input_tokens=u.prompt_tokens or 0,
        output_tokens=u.completion_tokens or 0,
        cached_input_tokens=(prompt_details.cached_tokens or 0) if prompt_details else 0,
        cache_write_tokens=(prompt_details.cache_write_tokens or 0) if prompt_details else 0,
        reasoning_tokens=(completion_details.reasoning_tokens or 0) if completion_details else 0,
    )


def _reported_cost(u: Any) -> float | None:
    # OpenRouter adds a non-standard `cost` field (USD) to usage.
    cost = getattr(u, "cost", None) if u is not None else None
    return float(cost) if cost is not None else None
