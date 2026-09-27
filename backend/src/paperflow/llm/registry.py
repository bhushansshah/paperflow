"""Model registry: short aliases -> provider, model id and pricing (loaded from models.yaml)."""

from __future__ import annotations

from pathlib import Path
from typing import Literal

import yaml
from pydantic import BaseModel

from paperflow.llm.types import Usage

ProviderName = Literal["openai", "openrouter", "anthropic", "gemini", "fake"]


class Pricing(BaseModel):
    """USD per 1M tokens. A missing field means 'unknown', not 'free'."""

    input: float | None = None
    output: float | None = None
    cached_input: float | None = None
    cache_write: float | None = None

    def cost(self, usage: Usage) -> float | None:
        if self.input is None or self.output is None:
            return None
        cached_rate = self.cached_input if self.cached_input is not None else self.input
        write_rate = self.cache_write if self.cache_write is not None else self.input
        total = (
            usage.uncached_input_tokens * self.input
            + usage.cached_input_tokens * cached_rate
            + usage.cache_write_tokens * write_rate
            + usage.output_tokens * self.output
        )
        return total / 1_000_000


class ModelSpec(BaseModel):
    alias: str
    provider: ProviderName
    model_id: str
    pricing: Pricing = Pricing()
    context_window: int | None = None
    supports_temperature: bool = True
    notes: str | None = None


class ModelRegistry:
    def __init__(self, models: dict[str, ModelSpec]):
        self._models = models

    @classmethod
    def from_yaml(cls, path: Path) -> ModelRegistry:
        data = yaml.safe_load(path.read_text()) or {}
        models = {
            alias: ModelSpec(alias=alias, **spec)
            for alias, spec in (data.get("models") or {}).items()
        }
        return cls(models)

    def get(self, alias: str) -> ModelSpec:
        try:
            return self._models[alias]
        except KeyError:
            known = ", ".join(sorted(self._models))
            raise KeyError(f"Unknown model alias '{alias}'. Known: {known}") from None

    def all(self) -> list[ModelSpec]:
        return list(self._models.values())
