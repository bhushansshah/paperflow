"""What the LLM must return for each graph operation (validated with Pydantic, decision M2).

Limits like "at most 2 quotes" are stated in the prompt and enforced by truncation
afterwards, rather than as schema constraints, so a slightly-over answer does not
cost a retry.
"""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field

PaperType = Literal["method", "benchmark", "survey"]


class Quote(BaseModel):
    text: str = Field(description="A short passage copied verbatim from the paper")
    page: int = Field(description="Page number from the nearest preceding [Page N] marker")


class RootOutput(BaseModel):
    headline: str = Field(description="One sentence stating what the paper does")
    summary: str
    paper_types: list[PaperType] = Field(min_length=1)
    quotes: list[Quote] = Field(default_factory=list)


class AnswerOutput(BaseModel):
    in_paper: bool
    answer: str
    quotes: list[Quote] = Field(default_factory=list)


class FollowUpOutput(BaseModel):
    questions: list[str]
