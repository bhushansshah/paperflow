import pytest
from pydantic import BaseModel, ValidationError
from sqlmodel import select

from paperflow.config import BACKEND_DIR
from paperflow.db import LLMCall, get_session
from paperflow.llm import CallContext, LLMRequest, LLMService, Message, MissingAPIKeyError
from paperflow.llm.providers.fake import FakeProvider
from paperflow.llm.registry import ModelRegistry, ModelSpec, Pricing
from paperflow.llm.structured import extract_json
from paperflow.llm.types import Usage


class Summary(BaseModel):
    summary: str
    paper_type: str


def make_service(scripted: list[str] | None = None) -> LLMService:
    registry = ModelRegistry({
        "fake": ModelSpec(alias="fake", provider="fake", model_id="fake-echo",
                          pricing=Pricing(input=1.0, output=2.0, cached_input=0.1)),
        "claude-sonnet": ModelSpec(alias="claude-sonnet", provider="anthropic", model_id="x"),
    })
    return LLMService(registry, providers={"fake": FakeProvider(scripted)})


def request(text: str = "What is this paper doing?") -> LLMRequest:
    return LLMRequest(messages=[
        Message(role="user", content="PAPER " * 2000, cache=True),
        Message(role="user", content=text),
    ])


def test_models_yaml_loads():
    registry = ModelRegistry.from_yaml(BACKEND_DIR / "models.yaml")
    providers = {s.provider for s in registry.all()}
    assert {"openai", "openrouter", "anthropic", "gemini"} <= providers


def test_pricing_accounts_for_cached_and_cache_write_tokens():
    pricing = Pricing(input=2.0, output=10.0, cached_input=0.2, cache_write=2.5)
    usage = Usage(input_tokens=1_000_000, cached_input_tokens=600_000, cache_write_tokens=100_000,
                  output_tokens=100_000)
    # 300k uncached * 2 + 600k * 0.2 + 100k * 2.5 + 100k * 10  (per 1M)
    assert pricing.cost(usage) == pytest.approx(0.6 + 0.12 + 0.25 + 1.0)


def test_unknown_pricing_is_none_not_zero():
    assert Pricing(input=1.0).cost(Usage(input_tokens=10, output_tokens=10)) is None


async def test_complete_logs_call_with_cost_and_context():
    service = make_service(["hello"])
    resp = await service.complete("fake", request(), CallContext(operation="root_summary", paper_id="p1"))

    assert resp.text == "hello"
    assert resp.cost_source == "pricing_table"
    with get_session() as s:
        row = s.get(LLMCall, resp.call_id)
    assert row.status == "ok"
    assert row.operation == "root_summary" and row.paper_id == "p1"
    assert row.input_tokens == resp.usage.input_tokens > 0
    assert row.cost_usd == pytest.approx(resp.cost_usd)
    # The long cached paper message is stored as a hash reference, not verbatim.
    assert row.request_json["messages"][0]["content"].startswith("<<cached content")


async def test_structured_output_repairs_invalid_json_once():
    service = make_service([
        "Sure! Here it is: {not json",
        '```json\n{"summary": "A defense against prompt injection", "paper_type": "method"}\n```',
    ])
    result = await service.complete_structured("fake", request(), Summary)

    assert result.data.paper_type == "method"
    assert result.attempts == 2
    with get_session() as s:
        statuses = sorted(r.status for r in s.exec(select(LLMCall)).all())
    assert statuses == ["invalid_output", "ok"]


async def test_structured_output_gives_up_after_max_repairs():
    service = make_service(["nope", "still nope"])
    with pytest.raises(ValidationError):
        await service.complete_structured("fake", request(), Summary, max_repairs=1)


async def test_missing_api_key_raises_clear_error():
    with pytest.raises(MissingAPIKeyError, match="ANTHROPIC_API_KEY"):
        await make_service().complete("claude-sonnet", request())


def test_extract_json_handles_fences_and_prose():
    assert extract_json('```json\n{"a": 1}\n```') == '{"a": 1}'
    assert extract_json('Here you go: {"a": 1} hope that helps') == '{"a": 1}'
