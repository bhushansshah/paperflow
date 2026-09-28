"""Offline provider for tests and frontend development. Costs nothing, needs no key."""

from __future__ import annotations

from collections import deque
from collections.abc import Callable

from paperflow.llm.registry import ModelSpec
from paperflow.llm.types import LLMRequest, ProviderResponse, Usage


class FakeProvider:
    name = "fake"

    def __init__(self, scripted: list[str] | Callable[[LLMRequest], str] | None = None):
        # Either a function that produces each reply, or replies returned in order;
        # once those run out it echoes the last message.
        self._respond = scripted if callable(scripted) else None
        self._scripted = deque(scripted if isinstance(scripted, list) else [])

    async def complete(self, spec: ModelSpec, request: LLMRequest) -> ProviderResponse:
        prompt = "\n".join(m.content for m in request.messages)
        if self._respond:
            text = self._respond(request)
        elif self._scripted:
            text = self._scripted.popleft()
        else:
            text = "FAKE RESPONSE to: " + request.messages[-1].content[:200]
        return ProviderResponse(
            text=text,
            usage=Usage(input_tokens=len(prompt) // 4, output_tokens=len(text) // 4),
            finish_reason="stop",
            model_reported=spec.model_id,
        )
