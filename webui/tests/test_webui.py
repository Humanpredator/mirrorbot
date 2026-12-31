"""Run after every sync with upstream: python -m pytest webui/tests

They use the bot's real commands and menus, only Telegram is missing.
"""

import os
import re
from asyncio import create_task, sleep, wait_for
from functools import wraps
from pathlib import Path

import pytest
from httpx import ASGITransport, AsyncClient
from pyrogram import Client, enums
from pyrogram.types import User

from bot import bot_loop
from bot.core.config_manager import Config
from bot.core.telegram_manager import TgClient
from webui import __main__ as launcher
from webui import bridge, server
from webui.markup import HtmlText, safe_html
from webui.messages import Upload
from webui.settings import Settings

ROOT = Path(__file__).resolve().parents[2]
PASSWORD = "only-for-tests"
OWNER = {"username": "me", "password": PASSWORD}
bridge.install()


def on_bot_loop(test):
    """The bot starts its work on its own event loop, so the tests run there."""

    @wraps(test)
    def run(*args, **kwargs):
        return bot_loop.run_until_complete(wait_for(test(*args, **kwargs), 30))

    return run


@pytest.fixture
@on_bot_loop
async def bot(monkeypatch):
    from bot.core.handlers import add_handlers

    client = Client("test", 1, "x", bot_token="1:x", in_memory=True, parse_mode=enums.ParseMode.HTML)
    client.me = User(id=1, is_self=True, is_bot=True, first_name="Bot", username="test_bot")
    monkeypatch.setattr(Config, "OWNER_ID", 111)
    monkeypatch.setattr(TgClient, "bot", client)
    monkeypatch.setattr(TgClient, "NAME", "test_bot")
    monkeypatch.setattr(TgClient, "ID", "1")
    bridge.store.__init__()
    add_handlers()
    for _ in range(100):
        if bridge.ready() and "ping" in bridge._registered():
            break
        await sleep(0.02)
    assert bridge.ready()
    return client


@pytest.fixture
def page():
    app = server.create_app(Settings(**OWNER))
    transport = ASGITransport(app=app, raise_app_exceptions=False)
    client = AsyncClient(transport=transport, base_url="http://test")
    yield client
    bot_loop.run_until_complete(client.aclose())


async def until(check, seconds=5):
    async def loop():
        while not (found := check()):
            await sleep(0.02)
        return found

    return await wait_for(loop(), seconds)


def replies(root):
    return [m for m in bridge.store.messages.values() if m._root == root and not m._mine]


@on_bot_loop
async def test_every_command_of_the_bot_is_listed(bot):
    names = {name for c in bridge.commands() for name in (c["command"], *c["aliases"])}
    assert names == set(bridge._registered())
    assert len(names) > 40


@on_bot_loop
async def test_commands_used_by_the_pages_exist(bot):
    names = {c["name"] for c in bridge.commands()}
    source = (ROOT / "webui/static/options.js").read_text(encoding="utf-8")
    used = set(re.findall(r'(?:cloud|telegram): "(\w+)"', source))
    assert used
    assert used | {"us", "bs", "rss", "cancelall", "restart", "stats", "log"} <= names | {
        a for c in bridge.commands() for a in c["aliases"]
    }


@on_bot_loop
async def test_command_answers(bot):
    root = await bridge.run("help")
    assert await until(lambda: replies(root))
    with pytest.raises(bridge.BridgeError):
        await bridge.run("no_such_command")


@on_bot_loop
async def test_setting_is_asked_for_and_saved(bot):
    from bot import user_data

    root = await bridge.run("us")
    menu = (await until(lambda: replies(root)))[0]

    async def press(label):
        cells = await until(
            lambda: [b for row in menu._buttons for b in row if b["text"] == label]
        )
        return create_task(bridge.press(cells[0]["data"], menu.id))

    await press("Leech")
    await press("Leech Split Size")
    waiting = await press("Set")
    await until(lambda: menu._awaiting)
    await bridge.answer("500mb")
    await until(lambda: user_data.get(111, {}).get("LEECH_SPLIT_SIZE") == 500 * 1024**2)
    await wait_for(waiting, 5)
    await until(lambda: not menu._awaiting)
    with pytest.raises(bridge.BridgeError):
        await bridge.answer("too late")


@on_bot_loop
async def test_private_file_is_saved(bot, tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    root = await bridge.run("bs")
    menu = (await until(lambda: replies(root)))[0]
    waiting = create_task(bridge.press("botset private", menu.id))
    await until(lambda: menu._awaiting)
    upload = bridge.store.new_file("cookies.txt")
    Path(upload.path).write_bytes(b"secret")
    await bridge.answer(upload=upload)
    saved = tmp_path / "cookies.txt"
    await until(lambda: saved.exists() and saved.read_bytes() == b"secret")
    await wait_for(waiting, 5)
    await until(lambda: not menu._awaiting)


@on_bot_loop
async def test_variables_are_saved_and_secrets_stay_hidden(bot):
    def find(name):
        return next(
            i for g in bridge.variables() for i in g["items"] if i["name"] == name
        )

    assert {i["name"] for g in bridge.variables() for i in g["items"]} == set(
        Config.get_all()
    )
    assert {"General", "Queueing system"} <= {g["title"] for g in bridge.variables()}
    assert find("STREAMWISH_API")["secret"] and not find("SEARCH_API_LINK")["secret"]
    await bridge.set_variable("STATUS_LIMIT", "7")
    assert Config.STATUS_LIMIT == find("STATUS_LIMIT")["value"] == 7
    await bridge.set_variable("GOFILE_API_KEY", "top-secret")
    assert Config.GOFILE_API_KEY == "top-secret"
    assert find("GOFILE_API_KEY")["value"] is None and find("GOFILE_API_KEY")["set"]
    await bridge.set_variable("GOFILE_API_KEY", "")
    assert not Config.GOFILE_API_KEY
    with pytest.raises(bridge.BridgeError):
        await bridge.set_variable("STATUS_LIMIT", "seven")
    assert Config.STATUS_LIMIT == 7
    with pytest.raises(bridge.BridgeError):
        await bridge.set_variable("BOT_TOKEN", "x")
    await bridge.set_variable("STATUS_LIMIT", "4")
    assert not bridge.store.messages


@on_bot_loop
async def test_several_files_belong_to_one_command(bot):
    uploads = [bridge.store.new_file(f"{n}.txt") for n in "abc"]
    root = await bridge.run("ping", uploads)
    message = bridge.store.get(root)
    first = message.reply_to_message_id
    # the bot finds the next file by counting on, see run_multi
    found = await bot.get_messages(message.chat.id, [first, first + 1, first + 2])
    assert [m.document.file_name for m in found] == ["a.txt", "b.txt", "c.txt"]
    assert {m._root for m in found} == {root}
    assert message.public()["about"] == "a.txt, b.txt, c.txt"


@on_bot_loop
async def test_files_of_a_torrent_can_be_chosen(bot, monkeypatch):
    from types import SimpleNamespace

    from bot.core.torrent_manager import TorrentManager

    chosen = {}

    class Aria2:
        async def getFiles(self, gid):
            return [
                {"index": str(i), "path": f"/d/pack/{n}", "length": "10",
                 "completedLength": "0", "selected": "true"}
                for i, n in enumerate(("a.mkv", "b.nfo"), 1)
            ]

        async def getOption(self, gid):
            return {"dir": "/d"}

        async def changeOption(self, gid, options):
            chosen.update(options)
            return "OK"

    monkeypatch.setattr(TorrentManager, "aria2", Aria2())
    monkeypatch.setattr(TorrentManager, "qbittorrent", SimpleNamespace())
    tree = (await bridge.selection("ab12cd34"))["files"]
    assert [f["name"] for f in tree[0]["children"]] == ["a.mkv", "b.nfo"]
    tree[0]["children"][1]["selected"] = False
    await bridge.selection("ab12cd34", tree)
    assert chosen == {"select-file": "1"}


@on_bot_loop
async def test_page_needs_the_password(bot, page):
    assert (await page.get("/api/commands")).status_code == 401
    # what a form on another site could send
    assert (await page.post("/api/login", json=OWNER)).status_code == 403
    page.headers["X-WebUI"] = "1"
    assert (await page.post("/api/login", json=OWNER)).status_code == 200
    assert (await page.get("/api/commands")).status_code == 200
    cookie = page.cookies["webui"]
    page.cookies.clear()
    assert (await page.get("/api/commands", headers={"Cookie": "webui=9" + cookie})).status_code == 401


@on_bot_loop
async def test_wrong_passwords_are_locked_out(page, monkeypatch):
    async def no_wait(_):
        return None

    monkeypatch.setattr(server, "sleep", no_wait)
    page.headers["X-WebUI"] = "1"
    codes = [
        (await page.post("/api/login", json=who)).status_code
        for who in [{**OWNER, "username": "admin"}, {**OWNER, "password": "wrong"}]
        * (server.TRIES // 2)
        + [OWNER]
    ]
    assert codes == [401] * server.TRIES + [429]


@on_bot_loop
async def test_uploaded_file_comes_back_as_a_download(bot, page):
    page.headers["X-WebUI"] = "1"
    await page.post("/api/login", json=OWNER)
    sent = (await page.put("/api/upload", params={"name": "../<b>é.html"}, content=b"<script>")).json()
    assert sent["name"] == "<b>é.html" and sent["size"] == 8
    got = await page.get(f"/api/files/{sent['id']}")
    assert got.content == b"<script>"
    assert got.headers["content-disposition"].startswith("attachment")
    bridge.store.drop_file(bridge.store.files[sent["id"]])


def test_long_names_fit_a_linux_file_system():
    upload = Upload("த" * 300 + ".mkv")
    assert upload.name.endswith("த.mkv") and len(upload.name.encode()) <= 200
    upload.remove()


@pytest.mark.parametrize(
    "bad",
    [
        "<script>alert(1)</script>",
        '<img src=x onerror="alert(1)">',
        '<a href="javascript:alert(1)">x</a>',
        '<b onclick="alert(1)">x</b>',
        '<a href="https://x.y/&quot; onclick=&quot;alert(1)">x</a>',
    ],
)
def test_only_harmless_html_is_shown(bad):
    out = safe_html(bad)
    assert not re.search(r"<(?!/?(?:a|b)\b)|<[^>]*\son\w+=(?=[^&])|href=\"javascript", re.sub(r'"[^"]*"', '""', out))
    assert "javascript:" not in out


def test_bot_reads_plain_text():
    text = HtmlText("<b>Name</b> &lt;1&gt; https://x.y/?a=1&copy=2")
    assert text == "Name <1> https://x.y/?a=1&copy=2"


def test_restart_comes_back_with_the_web_ui(monkeypatch):
    calls = []
    monkeypatch.setattr(os, "execl", lambda *args: calls.append(args))
    launcher.keep_webui_on_restart()
    os.execl("python3", "python3", "-m", "bot")
    os.execl("ls", "ls", "-l")
    assert calls == [("python3", "python3", "-m", "webui"), ("ls", "ls", "-l")]
    # and that is still how the bot restarts
    source = "".join(p.read_text(encoding="utf-8") for p in (ROOT / "bot").rglob("*.py"))
    assert re.search(r'osexecl\(executable, executable, "-m", "bot"\)', source)
