"""Structured output via 'schema in the prompt + Pydantic validation' (decision M2).

If a provider turns out to be unreliable with this, its adapter can switch to the
provider's native structured-output mode without callers changing.
"""

from __future__ import annotations

import json
import re

from pydantic import BaseModel, ValidationError

_FENCE = re.compile(r"```(?:json)?\s*(.*?)```", re.DOTALL)


def schema_instructions(schema: type[BaseModel]) -> str:
    return (
        "Respond with a single JSON object that conforms to this JSON Schema. "
        "Output only the JSON: no prose, no markdown code fences.\n\n"
        f"JSON Schema:\n{json.dumps(schema.model_json_schema(), indent=2)}"
    )


def extract_json(text: str) -> str:
    """Pull the JSON object out of a response that may include fences or stray prose."""
    text = text.strip()
    if m := _FENCE.search(text):
        text = m.group(1).strip()
    if text.startswith(("{", "[")):
        return text
    start, end = text.find("{"), text.rfind("}")
    if start != -1 and end > start:
        return text[start : end + 1]
    return text


def parse_as[T: BaseModel](schema: type[T], text: str) -> T:
    return schema.model_validate_json(extract_json(text))


def repair_message(error: ValidationError | ValueError) -> str:
    return (
        "Your previous response was not valid JSON for the required schema. "
        f"Error:\n{error}\n\nReturn the corrected JSON object only."
    )
