from __future__ import annotations

from functools import lru_cache
from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict

BACKEND_DIR = Path(__file__).resolve().parents[2]


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=BACKEND_DIR / ".env", extra="ignore")

    openai_api_key: str | None = None
    anthropic_api_key: str | None = None
    gemini_api_key: str | None = None
    openrouter_api_key: str | None = None

    database_url: str = f"sqlite:///{BACKEND_DIR / 'data' / 'paperflow.db'}"
    models_file: Path = BACKEND_DIR / "models.yaml"
    uploads_dir: Path = BACKEND_DIR / "data" / "papers"
    prompts_dir: Path = BACKEND_DIR / "prompts"
    default_model: str = "gpt-5.4-mini"

    def api_key_for(self, provider: str) -> str | None:
        return {
            "openai": self.openai_api_key,
            "anthropic": self.anthropic_api_key,
            "gemini": self.gemini_api_key,
            "openrouter": self.openrouter_api_key,
            "fake": "not-needed",
        }.get(provider)


@lru_cache
def get_settings() -> Settings:
    return Settings()
