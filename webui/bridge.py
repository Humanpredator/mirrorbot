"""Runs the bot's own commands and buttons for the web UI.

A command is looked up in the handlers the bot registered, exactly like a
message from Telegram. So commands, options and menus added by a later upstream
update work here without any change.
"""

from asyncio import Lock, gather, sleep, wait_for
from contextvars import ContextVar
from functools import wraps
from inspect import isawaitable
from json import loads
from pathlib import Path
from re import MULTILINE, compile as re_compile
from shutil import rmtree
from time import time

from pyrogram import Client, ContinuePropagation, StopPropagation
from pyrogram.handlers import CallbackQueryHandler, MessageHandler

from bot import DOWNLOAD_DIR, bot_start_time, task_dict, task_dict_lock
from bot.core.config_manager import Config
from bot.core.telegram_manager import TgClient

from .messages import DATA_DIR, WEB_CHAT_ID, Store, WebCallback, WebMessage, owner_user

store = Store()

# the bot waits this long for a value after a "Set" button
INPUT_SECONDS = 60
_pressed = ContextVar("webui_pressed", default=None)


class BridgeError(Exception):
    """Shown to the user as it is."""


# ---------------------------------------------------------------- startup


def install():
    rmtree(DATA_DIR, ignore_errors=True)
    _answer_for_web_chat()
    _watch_for_input()


def ready():
    client = TgClient.bot
    if client is None or not client.dispatcher.groups.get(0) or client.me is None:
        return False
    if store.client is None:
        store.client = client
        store.owner = owner_user(client, Config.OWNER_ID)
    return True


def _patch(name, answer):
    original = getattr(Client, name)

    @wraps(original)
    async def method(self, chat_id=None, *args, **kwargs):
        if chat_id != WEB_CHAT_ID:
            return await original(self, chat_id, *args, **kwargs)
        return await answer(*args, **kwargs)

    setattr(Client, name, method)


def _answer_for_web_chat():
    """A few modules call the client with a chat id instead of using the
    message. Those calls are answered here when the chat is the web UI."""

    def find(mid):
        # Telegram also returns an "empty" message for an unknown id
        message = store.get(mid)
        if message is None:
            message = WebMessage(store, mid, hidden=True)
            message.empty = True
        return message

    async def get_messages(message_ids=None, *_, **__):
        if isinstance(message_ids, int):
            return find(message_ids)
        return [find(mid) for mid in message_ids]

    async def send_message(text="", *_, reply_markup=None, **__):
        return store.add(text, buttons=reply_markup)

    async def edit_message_text(message_id=None, text="", *_, reply_markup=None, **__):
        if message := store.get(message_id):
            return await message.edit(text, reply_markup)
        # written before a restart, the page doesn't have it any more
        return store.add(text, buttons=reply_markup)

    async def delete_messages(message_ids=None, *_, **__):
        ids = [message_ids] if isinstance(message_ids, int) else message_ids
        for mid in ids:
            store.remove(mid)
        return len(ids)

    for name, answer in {
        "get_messages": get_messages,
        "send_message": send_message,
        "edit_message_text": edit_message_text,
        "delete_messages": delete_messages,
    }.items():
        _patch(name, answer)


def _watch_for_input():
    """Settings menus register a temporary handler while they wait for a value.
    Mark the menu that asked, so the page can show an input field in it."""
    add, remove = Client.add_handler, Client.remove_handler

    @wraps(add)
    def add_handler(self, handler, group=0):
        result = add(self, handler, group)
        message = _pressed.get()
        if group < 0 and message is not None and isinstance(handler, MessageHandler):
            message.set_awaiting(INPUT_SECONDS)
        return result

    @wraps(remove)
    def remove_handler(self, handler, group=0):
        result = remove(self, handler, group)
        message = _pressed.get()
        if group < 0 and message is not None and isinstance(handler, MessageHandler):
            message.set_awaiting(0)
        return result

    Client.add_handler, Client.remove_handler = add_handler, remove_handler


# --------------------------------------------------------------- commands


def _command_filters(flt):
    if hasattr(flt, "commands"):
        yield flt
    for side in ("base", "other"):
        if child := getattr(flt, side, None):
            yield from _command_filters(child)


def _registered():
    """Every command name the bot answers to -> the other names of it."""
    names = {}
    for handler in TgClient.bot.dispatcher.groups.get(0, []):
        if isinstance(handler, MessageHandler) and handler.filters is not None:
            for flt in _command_filters(handler.filters):
                for name in flt.commands:
                    names[name] = set(flt.commands)
    return names


_HELP_LINE = re_compile(r"^/(\S+?)(?: or /(\S+?))?(?: \[(.+?)\])?: *(.+)$", MULTILINE)


def commands():
    """All commands, in the order of the bot's own list."""
    from bot.helper.ext_utils.help_messages import help_string
    from bot.helper.telegram_helper.bot_commands import BotCommands

    suffix = Config.CMD_SUFFIX or ""
    registered = _registered()
    help_lines = {}
    for name, alias, argument, text in _HELP_LINE.findall(help_string):
        for key in filter(None, (name, alias)):
            help_lines[key] = (argument, text)

    groups = [
        value if isinstance(value, list) else [value]
        for key, value in vars(BotCommands).items()
        if not key.startswith("_") and isinstance(value, (str, list))
    ]
    listed = {name for names in groups for name in names}
    groups += [
        sorted(names, key=len, reverse=True)
        for names in {frozenset(n) for n in registered.values()}
        if not names & listed
    ]

    result = []
    for names in groups:
        if not any(name in registered for name in names):
            continue
        argument, text = next(
            (help_lines[n] for n in names if n in help_lines), ("", "")
        )
        result.append(
            {
                # without the suffix, so the page can always say "mirror"
                "name": names[0].removesuffix(suffix),
                "command": names[0],
                "aliases": names[1:],
                "argument": argument,
                "help": text,
            }
        )
    return result


async def _dispatch(update, kind, temporary=True, permanent=True):
    """What pyrogram's dispatcher does with an update from Telegram."""
    client = TgClient.bot
    handled = False
    try:
        for number, group in list(client.dispatcher.groups.items()):
            if number < 0 and not temporary or number >= 0 and not permanent:
                continue
            for handler in group:
                if not isinstance(handler, kind) or _other_menu(handler, update):
                    continue
                if not await handler.check(client, update):
                    continue
                handled = True
                try:
                    await handler.callback(client, update)
                except ContinuePropagation:
                    continue
                break
    except StopPropagation:
        pass
    return handled


def _other_menu(handler, update):
    """Two tasks can ask at the same time, for example for a video quality.
    Their handlers accept each other's buttons, so match them by message."""
    options = getattr(handler.callback, "keywords", None) or {}
    menu = getattr(options.get("obj"), "_reply_to", None)
    pressed = getattr(update, "message", None)
    return (
        isinstance(menu, WebMessage) and pressed is not None and menu.id != pressed.id
    )


async def run(text, uploads=(), reply=""):
    """Run a command. `uploads` or `reply` is what the command replies to. With
    several uploads the command needs "-i", the bot then goes to the next one."""
    text = text.strip()
    if not text:
        raise BridgeError("Write a command first.")
    name, _, rest = text.lstrip("/").partition(" ")
    first, newline, lines = name.partition("\n")
    registered = _registered()
    if first not in registered:
        first += Config.CMD_SUFFIX or ""
    if first not in registered:
        raise BridgeError(f"The bot has no command called “{first}”.")
    text = f"/{first}{newline}{lines}" + (f" {rest}" if rest else "")

    reply = reply.strip()
    targets = [store.add(user=store.owner, upload=u, hidden=True) for u in uploads]
    if reply and not targets:
        targets = [store.add(_escape(reply), user=store.owner, hidden=True)]
    message = store.add(_escape(text), user=store.owner)
    if targets:
        message.reply_to_message = targets[0]
        message.reply_to_message_id = targets[0].id
        message._about = (
            ", ".join(u.name for u in uploads)[:300]
            or f"{len(reply.splitlines())} links"
        )
        for target in targets:
            # what the bot answers to it belongs to this command
            target._root = message.id
        store.changed(message)
    # a menu that waits for a value must not swallow the command
    if not await _dispatch(message, MessageHandler, temporary=False):
        store.remove(message.id)
        raise BridgeError("The bot did not accept this command.")
    return message.id


async def press(data, message_id=None):
    """Press a button. Without a message it belongs to the task list."""
    if message_id is None:
        message = store.add(user=store.owner, hidden=True)
    elif (message := store.get(message_id)) is None:
        raise BridgeError("This menu is closed. Open it again.")
    token = _pressed.set(message)
    try:
        handled = await _dispatch(
            WebCallback(store, message, data), CallbackQueryHandler
        )
    finally:
        _pressed.reset(token)
    if not handled:
        raise BridgeError("This button has expired. Run the command again.")


async def answer(text="", upload=None):
    """The value a settings menu is waiting for."""
    message = store.add(
        _escape(text.strip()), user=store.owner, upload=upload, hidden=True
    )
    if not await _dispatch(message, MessageHandler, permanent=False):
        store.remove(message.id)
        raise BridgeError("The bot stopped waiting for this. Press the button again.")
    return message.id


# -------------------------------------------------------------- variables

_SECRET = re_compile(
    r"TOKEN|KEY|PASS|HASH|SESSION|SECRET|PROXY|SERVERS|CLIENT_ID|ACCOUNT_ID|_API$"
)
# the bot's own menu doesn't let these be changed either
_FIXED = {"DATABASE_URL", "DATABASE_NAME", "OWNER_ID", "BOT_TOKEN"}
_SECTION = re_compile(r"^# (.+)$|^([A-Z][A-Z0-9_]+) *=", MULTILINE)
_SAMPLE = Path(__file__).parent.parent / "config_sample.py"
_settings = Lock()


def _sections():
    """The names in config_sample.py, under the comments they stand below."""
    title, groups = "General", {}
    try:
        with open(_SAMPLE, encoding="utf-8") as sample:
            found = _SECTION.findall(sample.read())
    except OSError:
        found = []
    for comment, name in found:
        if comment:
            title = comment.split(" (")[0]
            title = {"REQUIRED CONFIG": "Required", "OPTIONAL CONFIG": "General"}.get(
                title, title
            )
        else:
            groups.setdefault(title, []).append(name)
    return groups


def variables():
    """Every variable of the bot. Passwords and keys never leave the server."""
    values = Config.get_all()
    groups = _sections()
    named = {name for names in groups.values() for name in names}
    groups["Other"] = [name for name in values if name not in named]
    result = []
    for title, names in groups.items():
        items = []
        for name in names:
            if name not in values:
                continue
            value = values[name]
            secret = bool(
                name == "DATABASE_URL"
                or _SECRET.search(name)
                or isinstance(value, str)
                and "://" in value
                and "@" in value
            )
            shown = value if isinstance(value, (bool, int, str)) else repr(value)
            items.append(
                {
                    "name": name,
                    "kind": type(value).__name__,
                    "secret": secret,
                    "set": bool(value),
                    "value": None if secret else shown if value or value == 0 else "",
                    "fixed": name in _FIXED,
                }
            )
        if items:
            result.append({"title": title, "items": items})
    return result


async def _until(check, seconds=10):
    end = time() + seconds
    while not check():
        if time() > end:
            raise BridgeError("The bot didn't answer in time. Try again.")
        await sleep(0.05)


async def set_variable(name, value):
    """Change a variable through the bot's own menu, so it also does what
    belongs to the change. An empty value brings back the default."""
    if name not in Config.get_all() or name in _FIXED:
        raise BridgeError(f"{name} can't be changed here.")
    async with _settings:
        menu = store.add(hidden=True)
        try:
            if value.strip():
                await press("botset edit var", menu.id)
                await _until(lambda: "State: edit" in menu._html)
                await press(f"botset botvar {name}", menu.id)
                await _until(lambda: menu._awaiting)
                sent = await answer(value)
                try:
                    # the bot only goes back to its list after it saved
                    await _until(lambda: "Config Variables" in menu._html, 5)
                except BridgeError:
                    raise BridgeError(
                        f"{name} was not saved. The bot doesn't accept this value."
                    ) from None
                finally:
                    store.remove(sent)
                    await _until(lambda: not menu._awaiting)
                    await press("botset view var", menu.id)
                    await _until(lambda: "State: view" in menu._html)
            else:
                await press(f"botset resetvar {name}", menu.id)
                await _until(lambda: menu._html)
        finally:
            store.remove(menu.id)


# ------------------------------------------------------- files of a torrent


class _SelectorRequest:
    """What the bot's file selection page would send for this download."""

    def __init__(self, gid, files):
        pin = "".join([c for c in gid if c.isdigit()][:4])
        self.method = "GET" if files is None else "POST"
        self.query_params = {"gid": gid, "pin": pin, "mode": "selection"}
        self._files = files

    async def json(self):
        return self._files


async def selection(gid, files=None):
    """The files of a torrent or nzb, or, with `files`, choose among them."""
    from web import wserver
    from bot.core.torrent_manager import TorrentManager

    # that page normally runs as its own program with its own connections
    wserver.aria2 = TorrentManager.aria2
    wserver.qbittorrent = TorrentManager.qbittorrent
    answer = loads((await wserver.handle_torrent(_SelectorRequest(gid, files))).body)
    if answer.get("error"):
        raise BridgeError(f"{answer['error']}: {answer.get('message', '')}")
    return {"files": answer["files"]}


def _escape(text):
    # typed by the user: plain text, not HTML
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


# ------------------------------------------------------------------ tasks


async def _read(task, name, default=None):
    """Every download tool has its own status class with its own gaps."""
    try:
        value = getattr(task, name)
        if callable(value):
            value = value()
        if isawaitable(value):
            value = await wait_for(value, 5)
        return default if value is None else value
    except Exception:
        return default


async def _task(task):
    from bot.helper.ext_utils.status_utils import MirrorStatus as S

    listener = task.listener
    status = str(await _read(task, "status", S.STATUS_DOWNLOAD))
    known = {v for k, v in vars(S).items() if k.startswith("STATUS_")}
    state = status if status in known else S.STATUS_DOWNLOAD
    tool = str(await _read(task, "tool", ""))
    try:
        percent = float(str(await _read(task, "progress", "0")).strip(" %"))
    except ValueError:
        percent = 0.0
    is_torrent = bool(getattr(listener, "is_torrent", False))
    is_qbit = bool(getattr(listener, "is_qbit", False))
    waiting = {S.STATUS_DOWNLOAD, S.STATUS_PAUSED, S.STATUS_QUEUEDL}
    queues = Config.QUEUE_ALL or Config.QUEUE_DOWNLOAD or Config.QUEUE_UPLOAD
    forced = getattr(listener, "force_upload", False)
    force = []
    if queues and status == S.STATUS_QUEUEDL:
        force = ["run", "fd"] + ([] if forced else ["fu"])
    elif queues and status != S.STATUS_UPLOAD and not forced:
        force = ["fu"]
    message = getattr(listener, "message", None)
    data = {
        "gid": str(await _read(task, "gid", "")),
        # a queued link has no name until it starts
        "name": str(
            await _read(task, "name", "")
            or getattr(listener, "name", "")
            or getattr(listener, "link", "")
        )[:300],
        "part": str(getattr(listener, "subname", "") or ""),
        "status": status,
        "state": state,
        "percent": max(0.0, min(percent, 100.0)),
        "progress": bool(getattr(listener, "progress", True))
        and state not in {S.STATUS_SEED, S.STATUS_QUEUEUP},
        "size": str(await _read(task, "size", "")),
        "done": str(await _read(task, "processed_bytes", "")),
        "speed": str(await _read(task, "speed", "")),
        "eta": str(await _read(task, "eta", "")),
        "tool": tool,
        "leech": bool(getattr(listener, "is_leech", False)),
        "clone": bool(getattr(listener, "is_clone", False)),
        # the command on the page this task belongs to
        "root": message._root if isinstance(message, WebMessage) else None,
        "select": bool(Config.BASE_URL)
        and state in waiting
        and (tool in {"qbittorrent", "sabnzbd"} or tool == "aria2" and is_torrent),
        "force": force,
    }
    if state == S.STATUS_DOWNLOAD and (is_torrent or is_qbit):
        data["seeders"] = str(await _read(task, "seeders_num", ""))
        data["leechers"] = str(await _read(task, "leechers_num", ""))
    if state == S.STATUS_SEED:
        data["speed"] = str(await _read(task, "seed_speed", ""))
        data["uploaded"] = str(await _read(task, "uploaded_bytes", ""))
        data["ratio"] = str(await _read(task, "ratio", ""))
        data["eta"] = str(await _read(task, "seeding_time", ""))
    return data


async def tasks():
    async with task_dict_lock:
        running = list(task_dict.values())
    return await gather(*(_task(task) for task in running))


_net = {}


def machine():
    from psutil import cpu_percent, disk_usage, net_io_counters, virtual_memory

    try:
        disk = disk_usage(DOWNLOAD_DIR)
    except OSError:
        disk = disk_usage("/")
    net, now = net_io_counters(), time()
    seconds = now - _net.get("time", now)
    down = up = 0
    if seconds > 0:
        down = max(0, net.bytes_recv - _net["down"]) / seconds
        up = max(0, net.bytes_sent - _net["up"]) / seconds
    _net.update(time=now, down=net.bytes_recv, up=net.bytes_sent)
    return {
        "cpu": cpu_percent(),
        "ram": virtual_memory().percent,
        "disk": disk.percent,
        "free": disk.free,
        "down": down,
        "up": up,
        "uptime": int(now - bot_start_time),
    }


def features():
    return {
        "bot": TgClient.NAME,
        "select": bool(Config.BASE_URL),
        "database": bool(Config.DATABASE_URL),
        "search": bool(Config.SEARCH_API_LINK or Config.SEARCH_PLUGINS),
        "nzbsearch": bool(Config.HYDRA_IP),
        "jdownloader": bool(Config.JD_EMAIL and Config.JD_PASS),
        "usenet": bool(Config.USENET_SERVERS),
    }
