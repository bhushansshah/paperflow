"""Offline provider for tests and frontend development. Costs nothing, needs no key."""

from __future__ import annotations

from collections import deque

from paperflow.llm.registry import ModelSpec
from paperflow.llm.types import LLMRequest, ProviderResponse, Usage


class FakeProvider:
    name = "fake"

    def __init__(self, scripted: list[str] | None = None):
        # Scripted responses are returned in order; afterwards it echoes the last message.
        self._scripted = deque(scripted or [])

    async def complete(self, spec: ModelSpec, request: LLMRequest) -> ProviderResponse:
        prompt = "\n".join(m.content for m in request.messages)
        text = self._scripted.popleft() if self._scripted else (
            "FAKE RESPONSE to: " + request.messages[-1].content[:200]
        )
        return ProviderResponse(
            text=text,
            usage=Usage(input_tokens=len(prompt) // 4, output_tokens=len(text) // 4),
            finish_reason="stop",
            model_reported=spec.model_id,
        )
