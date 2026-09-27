from __future__ import annotations

from typing import Any

from google import genai
from google.genai import types

from paperflow.llm.registry import ModelSpec
from paperflow.llm.types import LLMRequest, ProviderResponse, Usage


class GeminiProvider:
    name = "gemini"

    def __init__(self, api_key: str):
        self._client = genai.Client(api_key=api_key)

    async def complete(self, spec: ModelSpec, request: LLMRequest) -> ProviderResponse:
        system = "\n\n".join(m.content for m in request.messages if m.role == "system")
        # Gemini caches repeated prefixes implicitly, so the cache flag needs no translation.
        contents = [
            types.Content(
                role="model" if m.role == "assistant" else "user",
                parts=[types.Part(text=m.content)],
            )
            for m in request.messages
            if m.role != "system"
        ]
        config: dict[str, Any] = {"max_output_tokens": request.max_output_tokens}
        if system:
            config["system_instruction"] = system
        if request.temperature is not None and spec.supports_temperature:
            config["temperature"] = request.temperature
        if request.json_mode:
            config["response_mime_type"] = "application/json"
        config.update(request.extra)

        resp = await self._client.aio.models.generate_content(
            model=spec.model_id,
            contents=contents,
            config=types.GenerateContentConfig(**config),
        )
        um = resp.usage_metadata
        thoughts = (um.thoughts_token_count or 0) if um else 0
        finish = None
        if resp.candidates and resp.candidates[0].finish_reason is not None:
            finish = str(resp.candidates[0].finish_reason.value)
        return ProviderResponse(
            text=resp.text or "",
            usage=Usage(
                input_tokens=(um.prompt_token_count or 0) if um else 0,
                # Thinking tokens are billed as output.
                output_tokens=((um.candidates_token_count or 0) if um else 0) + thoughts,
                cached_input_tokens=(um.cached_content_token_count or 0) if um else 0,
                reasoning_tokens=thoughts,
            ),
            finish_reason=finish,
            model_reported=resp.model_version,
            raw=resp.model_dump(mode="json", exclude_none=True),
        )
