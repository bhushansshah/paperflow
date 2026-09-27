import pytest

from paperflow import config, db


@pytest.fixture(autouse=True)
def isolated_settings(tmp_path, monkeypatch):
    """Point every test at a throwaway SQLite DB and uploads dir, with no API keys."""
    for key in ("OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY"):
        monkeypatch.setenv(key, "")
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{tmp_path / 'test.db'}")
    monkeypatch.setenv("UPLOADS_DIR", str(tmp_path / "papers"))
    config.get_settings.cache_clear()
    db._engine = None
    yield
    config.get_settings.cache_clear()
    db._engine = None
