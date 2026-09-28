"""Versioned prompt templates in backend/prompts/<name>.<version>.md, filled with $placeholders."""

from __future__ import annotations

from string import Template

import yaml

from paperflow.config import get_settings


def render(name: str, version: str, **values: object) -> str:
    path = get_settings().prompts_dir / f"{name}.{version}.md"
    return Template(path.read_text()).substitute(**values).strip()


def seed_questions(paper_types: list[str]) -> list[str]:
    seeds = yaml.safe_load((get_settings().prompts_dir / "seed_questions.yaml").read_text()) or {}
    questions: list[str] = []
    for t in paper_types:
        questions.extend(seeds.get(t) or [])
    return questions
