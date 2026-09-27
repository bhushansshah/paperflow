from __future__ import annotations

from typing import Protocol

from paperflow.llm.registry import ModelSpec
from paperflow.llm.types import LLMRequest, ProviderResponse


class LLMProvider(Protocol):
    """One adapter per provider. Adapters only translate; accounting/logging lives in LLMService."""

    name: str

    async def complete(self, spec: ModelSpec, request: LLMRequest) -> ProviderResponse: ...
