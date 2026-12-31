"""Settings of the web UI, read from the environment or from config.py."""

from dataclasses import dataclass
from importlib import import_module
from os import getenv

MIN_PASSWORD = 8


@dataclass
class Settings:
    username: str = "admin"
    password: str = ""
    host: str = "0.0.0.0"
    port: int = 8088

    @property
    def problem(self):
        """Why the web UI can't start, or an empty string."""
        if not self.password:
            return "WEBUI_PASSWORD is not set"
        if len(self.password) < MIN_PASSWORD:
            return f"WEBUI_PASSWORD needs at least {MIN_PASSWORD} characters"
        return ""


def load():
    try:
        config = import_module("config")
    except ModuleNotFoundError:
        config = None

    def read(key, default):
        value = getenv(key) or getattr(config, key, None)
        return default if value in (None, "") else str(value).strip()

    try:
        port = int(read("WEBUI_PORT", Settings.port))
    except ValueError:
        port = Settings.port
    return Settings(
        username=read("WEBUI_USERNAME", Settings.username),
        password=read("WEBUI_PASSWORD", ""),
        host=read("WEBUI_HOST", Settings.host),
        port=port,
    )
