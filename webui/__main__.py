"""Starts the bot as usual, with the web UI running next to it.

python3 -m webui   (instead of python3 -m bot)
"""

import os
import runpy
import shutil
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BACKUP = os.getenv("WEBUI_BACKUP", "/tmp/webui-backup")


def keep_webui_on_restart():
    """The bot's restart command runs update.py and then `-m bot`. Send it back
    here instead, and put this folder back if the update removed it."""
    execl = os.execl

    def execl_webui(path, *args):
        if args[-2:] == ("-m", "bot"):
            here = os.path.join(ROOT, "webui")
            if not os.path.exists(os.path.join(here, "__main__.py")):
                shutil.copytree(BACKUP, here, dirs_exist_ok=True)
            args = (*args[:-1], "webui")
        execl(path, *args)

    os.execl = execl_webui


def start_webui():
    from bot import LOGGER, bot_loop

    # a problem in the web UI must never stop the bot itself
    try:
        from .settings import load

        settings = load()
        if settings.problem:
            LOGGER.error(f"Web UI is off: {settings.problem}")
            return None
        from . import bridge, server

        bridge.install()
        return bot_loop.create_task(server.run(settings))
    except Exception:
        LOGGER.exception("Web UI could not start, the bot continues without it")
        return None


if __name__ == "__main__":
    keep_webui_on_restart()
    task = start_webui()
    sys.argv = sys.argv[:1]
    runpy.run_module("bot", run_name="__main__", alter_sys=True)
