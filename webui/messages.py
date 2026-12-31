"""Stand-ins for Telegram messages.

The bot's commands get a `WebMessage` instead of a message from Telegram. What
they reply, edit or delete is kept in the `Store` and sent to open pages.
"""

from asyncio import Queue, QueueFull, to_thread
from collections import OrderedDict
from datetime import datetime
from inspect import isawaitable
from io import IOBase
from itertools import count
from mimetypes import guess_type
from os import link as hard_link, makedirs, path as ospath
from secrets import token_urlsafe
from shutil import copyfile, copyfileobj, rmtree
from time import time

from pyrogram.enums import ChatType, MessageMediaType
from pyrogram.types import CallbackQuery, Chat, Document, Message, Photo, User

from .markup import HtmlText, safe_html

# Not a chat Telegram could have: anything that isn't answered here fails
# with an error instead of reaching a real chat.
WEB_CHAT_ID = -99_000_000_001
DATA_DIR = ospath.join(ospath.dirname(ospath.abspath(__file__)), "data")
MAX_MESSAGES = 600
GONE = "Telegram says: [400 MESSAGE_ID_INVALID] - The message was removed"


def _file_name(name):
    """Only the last part of a path, short enough for a Linux file name."""
    name = "".join(c for c in name.replace("\\", "/") if c.isprintable())
    stem, ext = ospath.splitext(ospath.basename(name).strip(". "))
    ext = ext if len(ext.encode()) <= 20 else ""
    stem = stem.encode()[: 200 - len(ext.encode())].decode(errors="ignore")
    return f"{stem}{ext}" or "file"


class Upload:
    """A file kept on disk: sent by the user, or produced by a command."""

    def __init__(self, name):
        self.id = token_urlsafe(16)
        self.name = _file_name(name)
        self.mime = guess_type(self.name)[0] or "application/octet-stream"
        if self.name.lower().endswith(".torrent"):
            self.mime = "application/x-bittorrent"
        self.dir = ospath.join(DATA_DIR, self.id)
        # the name on disk doesn't matter, so names the disk refuses still work
        self.path = ospath.join(self.dir, "file")
        makedirs(self.dir, exist_ok=True)

    @property
    def size(self):
        return ospath.getsize(self.path) if ospath.exists(self.path) else 0

    @property
    def is_image(self):
        return self.mime in {"image/jpeg", "image/png", "image/webp", "image/gif"}

    def remove(self):
        rmtree(self.dir, ignore_errors=True)

    def public(self):
        return {
            "id": self.id,
            "name": self.name,
            "size": self.size,
            "image": self.is_image,
        }


class Store:
    def __init__(self):
        self.messages = OrderedDict()
        self.files = {}
        self.listeners = set()
        self.owner = None
        self.client = None
        # ids stay unique over restarts and never meet Telegram's or the
        # watch folder's
        self._ids = count(int(time() * 1000) * 10)

    # events

    def subscribe(self):
        queue = Queue(maxsize=2000)
        self.listeners.add(queue)
        return queue

    def unsubscribe(self, queue):
        self.listeners.discard(queue)

    def emit(self, kind, data):
        for queue in list(self.listeners):
            try:
                queue.put_nowait({"type": kind, "data": data})
            except QueueFull:
                # that page stopped reading: it reloads everything on reconnect
                self.listeners.discard(queue)

    # messages

    def add(self, html="", user=None, reply_to=None, **options):
        message = WebMessage(self, next(self._ids), html, user, reply_to, **options)
        self.messages[message.id] = message
        while len(self.messages) > MAX_MESSAGES:
            self.remove(next(iter(self.messages)))
        self.changed(message)
        return message

    def get(self, mid):
        return self.messages.get(mid)

    def changed(self, message):
        if not message._hidden and message.id in self.messages:
            self.emit("message", message.public())

    def remove(self, mid):
        message = self.messages.pop(mid, None)
        if message is None:
            return
        if message._upload:
            self.files.pop(message._upload.id, None)
            message._upload.remove()
        if not message._hidden:
            self.emit("removed", {"id": mid})

    def remove_thread(self, root):
        for mid, message in list(self.messages.items()):
            if message._root == root:
                self.remove(mid)

    def snapshot(self):
        return [m.public() for m in self.messages.values() if not m._hidden]

    # files

    def new_file(self, name):
        upload = Upload(name)
        self.files[upload.id] = upload
        return upload

    def drop_file(self, upload):
        self.files.pop(upload.id, None)
        upload.remove()


def _buttons(markup):
    rows = []
    for row in getattr(markup, "inline_keyboard", None) or []:
        cells = []
        for button in row:
            style = getattr(getattr(button, "style", None), "name", "DEFAULT").lower()
            data = button.callback_data
            if isinstance(data, bytes):
                data = data.decode(errors="replace")
            cells.append(
                {
                    "text": str(button.text),
                    "url": button.url or None,
                    "data": data,
                    "style": style,
                }
            )
        rows.append(cells)
    return rows


class WebMessage(Message):
    def __init__(
        self,
        store,
        mid,
        html="",
        user=None,
        reply_to=None,
        buttons=None,
        kind="text",
        upload=None,
        hidden=False,
    ):
        super().__init__(
            client=store.client,
            id=mid,
            from_user=user,
            chat=Chat(client=store.client, id=WEB_CHAT_ID, type=ChatType.PRIVATE),
            date=datetime.now(),
        )
        self._store = store
        self._kind = kind
        self._hidden = hidden
        self._upload = upload
        self._mine = user is not None
        self._awaiting = 0
        self._about = ""
        self._told_telegram = False
        self._buttons = _buttons(buttons)
        self._root = reply_to._root if reply_to is not None else mid
        self.reply_to_message = reply_to
        self.reply_to_message_id = reply_to.id if reply_to is not None else None
        self.reply_markup = buttons
        self._set_text(html)
        if upload is not None and self._mine:
            self._attach(upload)

    __hash__ = object.__hash__

    def __eq__(self, other):
        return self is other

    @property
    def link(self):
        return ""

    def _set_text(self, html):
        self._html = str(html)
        self.text = HtmlText(self._html) if self._html else None

    def _attach(self, upload):
        self.media = MessageMediaType.DOCUMENT
        self.document = Document(
            client=self._client,
            file_id=upload.id,
            file_unique_id=upload.id,
            file_name=upload.name,
            mime_type=upload.mime,
            file_size=upload.size,
        )
        if upload.is_image:
            self.media = MessageMediaType.PHOTO
            self.photo = Photo(
                client=self._client,
                file_id=upload.id,
                file_unique_id=upload.id,
                width=0,
                height=0,
                file_size=upload.size,
                date=self.date,
            )

    def public(self):
        return {
            "id": self.id,
            "root": self._root,
            "mine": self._mine,
            "kind": self._kind,
            "html": safe_html(self._html),
            "buttons": self._buttons,
            "file": self._upload.public() if self._upload else None,
            "awaiting": self._awaiting,
            "about": self._about,
            "time": int(self.date.timestamp()),
        }

    def set_awaiting(self, seconds):
        self._awaiting = int(time() + seconds) if seconds else 0
        self._store.changed(self)

    # what the bot calls

    async def reply(self, text=None, reply_markup=None, **_):
        return self._store.add(text or "", reply_to=self, buttons=reply_markup)

    reply_text = reply

    async def reply_rich(self, rich_message=None, reply_markup=None, **_):
        return self._store.add(
            getattr(rich_message, "html", None) or "",
            reply_to=self,
            buttons=reply_markup,
            kind="status",
        )

    async def edit(self, text=None, reply_markup=None, rich_message=None, **_):
        if self.id not in self._store.messages:
            raise ValueError(GONE)
        html = text if rich_message is None else rich_message.html
        self._set_text(html or "")
        self._buttons = _buttons(reply_markup)
        self.reply_markup = reply_markup
        self._store.changed(self)
        return self

    edit_text = edit

    async def edit_reply_markup(self, reply_markup=None, **_):
        return await self.edit(self._html, reply_markup)

    async def delete(self, *_, **__):
        self._store.remove(self.id)
        return True

    async def download(self, file_name="", progress=None, progress_args=(), **_):
        from bot import DOWNLOAD_DIR

        upload = self._upload
        if upload is None or not ospath.exists(upload.path):
            raise ValueError(
                "The uploaded file is no longer available, upload it again"
            )
        target = file_name or DOWNLOAD_DIR
        if target.endswith(("/", "\\")) or ospath.isdir(target):
            target = ospath.join(target, upload.name)
        target = ospath.abspath(target)

        def place():
            makedirs(ospath.dirname(target), exist_ok=True)
            try:
                hard_link(upload.path, target)
            except OSError:
                copyfile(upload.path, target)

        size = upload.size
        await to_thread(place)
        if self._hidden:
            # used once: don't keep a second copy next to the task's own
            self._store.drop_file(upload)
        if progress is not None:
            result = progress(size, size, *progress_args)
            if isawaitable(result):
                await result
        return target

    async def reply_document(self, document=None, caption="", **options):
        # `progress` is only passed when a leech task uploads its result
        if "progress" in options:
            return await self._to_telegram(
                "send_document", document=document, caption=caption, **options
            )
        if isinstance(document, IOBase):
            upload = self._store.new_file(getattr(document, "name", "file.txt"))

            def save():
                document.seek(0)
                with open(upload.path, "wb") as target:
                    copyfileobj(document, target)

            # the bot closes the file as soon as this returns
            save()
        else:
            upload = self._store.new_file(str(document))
            await to_thread(copyfile, document, upload.path)
        return self._store.add(caption or "", reply_to=self, upload=upload)

    async def reply_photo(self, photo=None, **options):
        return await self._to_telegram("send_photo", photo=photo, **options)

    async def reply_video(self, video=None, **options):
        return await self._to_telegram("send_video", video=video, **options)

    async def reply_audio(self, audio=None, **options):
        return await self._to_telegram("send_audio", audio=audio, **options)

    async def reply_media_group(self, media=None, **options):
        return await self._to_telegram("send_media_group", media=media, **options)

    async def _to_telegram(self, method, **options):
        """Leech without a destination: the files go to the owner's private
        chat with the bot, like when the command is sent there."""
        from bot.core.config_manager import Config

        sent = await getattr(self._client, method)(chat_id=Config.OWNER_ID, **options)
        if not self._told_telegram:
            self._told_telegram = True
            await self.reply(
                "Files are sent to your private chat with the bot on Telegram."
            )
        return sent


class WebCallback(CallbackQuery):
    """A button press."""

    def __init__(self, store, message, data):
        super().__init__(
            client=store.client,
            id=token_urlsafe(8),
            from_user=store.owner,
            chat_instance="webui",
            message=message,
            data=data,
        )
        self._store = store

    async def answer(self, text=None, show_alert=False, **_):
        if text:
            self._store.emit("notice", {"text": str(text), "alert": bool(show_alert)})
        return True


def owner_user(client, owner_id):
    return User(client=client, id=owner_id, first_name="Web UI", is_bot=False)
