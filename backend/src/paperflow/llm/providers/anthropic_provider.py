from __future__ import annotations

from typing import Any

from anthropic import AsyncAnthropic

from paperflow.llm.registry import ModelSpec
from paperflow.llm.types import LLMRequest, Message, ProviderResponse, Usage

_EPHEMERAL = {"type": "ephemeral"}


class AnthropicProvider:
    name = "anthropic"

    def __init__(self, api_key: str):
        self._client = AsyncAnthropic(api_key=api_key)

    async def complete(self, spec: ModelSpec, request: LLMRequest) -> ProviderResponse:
        system_msgs = [m for m in request.messages if m.role == "system"]
        chat_msgs = [m for m in request.messages if m.role != "system"]

        params: dict[str, Any] = {
            "model": spec.model_id,
            "max_tokens": request.max_output_tokens,
            "messages": [{"role": m.role, "content": [_block(m)]} for m in chat_msgs],
        }
        if system_msgs:
            params["system"] = [_block(m) for m in system_msgs]
        # Current Claude SDK/models do not take `temperature`; JSON is enforced by the
        # prompt + validation (native structured output is available via output_config).
        params.update(request.extra)

        resp = await self._client.messages.create(**params)
        u = resp.usage
        cache_read = u.cache_read_input_tokens or 0
        cache_write = u.cache_creation_input_tokens or 0
        return ProviderResponse(
            text="".join(b.text for b in resp.content if b.type == "text"),
            usage=Usage(
                # Anthropic's input_tokens excludes cache reads/writes; normalize to the total.
                input_tokens=u.input_tokens + cache_read + cache_write,
                output_tokens=u.output_tokens,
                cached_input_tokens=cache_read,
                cache_write_tokens=cache_write,
            ),
            finish_reason=resp.stop_reason,
            model_reported=resp.model,
            raw=resp.model_dump(mode="json"),
        )


def _block(m: Message) -> dict[str, Any]:
    block: dict[str, Any] = {"type": "text", "text": m.content}
    if m.cache:
        block["cache_control"] = _EPHEMERAL
    return block
