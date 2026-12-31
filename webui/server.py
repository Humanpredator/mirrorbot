"""The web server: login, a small JSON API and the pages."""

from asyncio import CancelledError, TimeoutError, create_task, sleep, wait_for
from contextlib import nullcontext
from hashlib import scrypt, sha256
from hmac import compare_digest, new as hmac_new
from json import dumps
from os import path as ospath
from secrets import token_urlsafe
from socket import AF_INET, AF_INET6, create_server
from time import time
from urllib.parse import quote

from fastapi import FastAPI, Request
from fastapi.responses import (
    FileResponse,
    JSONResponse,
    RedirectResponse,
    StreamingResponse,
)
from fastapi.staticfiles import StaticFiles
from uvicorn import Config as UvicornConfig, Server as UvicornServer

from bot import LOGGER
from bot.core.config_manager import Config

from . import bridge

STATIC = ospath.join(ospath.dirname(ospath.abspath(__file__)), "static")
COOKIE = "webui"
SESSION_SECONDS = 30 * 24 * 3600
TRIES, TRY_SECONDS = 8, 300
PUBLIC = {"/api/login", "/api/session"}
HEADERS = {
    "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; "
    "object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
}


class Login:
    def __init__(self, username, password):
        self.username = username.encode()
        self.password = password.encode()
        # changing the name, the password or the bot signs every browser out
        self.key = scrypt(
            self.password,
            salt=sha256(f"webui:{username}:{Config.BOT_TOKEN}".encode()).digest(),
            n=2**14,
            r=8,
            p=1,
        )
        self.failed = {}

    def _sign(self, value):
        return hmac_new(self.key, value.encode(), sha256).hexdigest()

    def new_session(self):
        value = f"{int(time()) + SESSION_SECONDS}.{token_urlsafe(9)}"
        return f"{value}.{self._sign(value)}"

    def valid(self, cookie):
        value, _, signature = (cookie or "").rpartition(".")
        if not value or not compare_digest(
            signature.encode(), self._sign(value).encode()
        ):
            return False
        return int(value.split(".", 1)[0]) > time()

    def blocked(self, address):
        recent = [t for t in self.failed.get(address, []) if t > time() - TRY_SECONDS]
        if recent:
            self.failed[address] = recent
        else:
            self.failed.pop(address, None)
        return len(recent) >= TRIES

    def check(self, address, username, password):
        # both are always compared, so the time taken says nothing
        name_ok = compare_digest(username.strip().encode(), self.username)
        password_ok = compare_digest(password.encode(), self.password)
        if name_ok and password_ok:
            self.failed.pop(address, None)
            return True
        self.failed.setdefault(address, []).append(time())
        return False


def _error(text, status=400):
    return JSONResponse({"error": text}, status)


async def _body(request):
    try:
        data = await request.json()
    except ValueError:
        data = None
    return data if isinstance(data, dict) else {}


def create_app(settings):
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    login = Login(settings.username, settings.password)
    store = bridge.store

    @app.middleware("http")
    async def guard(request: Request, call_next):
        path = request.url.path
        response = None
        if path.startswith("/api/"):
            # other sites can't add this header, so they can't use the cookie
            if request.method != "GET" and request.headers.get("x-webui") != "1":
                response = _error("Not allowed", 403)
            elif path not in PUBLIC:
                if not login.valid(request.cookies.get(COOKIE)):
                    response = _error("Sign in first", 401)
                elif not bridge.ready():
                    response = _error("The bot is still starting", 503)
        if response is None:
            response = await call_next(request)
        response.headers.update(HEADERS)
        if not path.startswith("/api/files/"):
            response.headers.setdefault("Cache-Control", "no-cache")
        return response

    @app.exception_handler(bridge.BridgeError)
    async def bridge_error(_, error):
        return _error(str(error))

    @app.exception_handler(Exception)
    async def other_error(_, error):
        return _error(f"{type(error).__name__}: {error}", 500)

    @app.get("/")
    async def index():
        return FileResponse(ospath.join(STATIC, "index.html"))

    @app.get("/api/session")
    async def session(request: Request):
        return {
            "signed_in": login.valid(request.cookies.get(COOKIE)),
            "ready": bridge.ready(),
        }

    @app.post("/api/login")
    async def sign_in(request: Request):
        address = request.client.host if request.client else ""
        if login.blocked(address):
            return _error("Too many wrong tries. Try again in 5 minutes.", 429)
        data = await _body(request)
        username = str(data.get("username") or "")
        password = str(data.get("password") or "")
        if not login.check(address, username, password):
            LOGGER.warning(f"Web UI: failed sign-in from {address}")
            await sleep(1)
            return _error("Wrong username or password", 401)
        response = JSONResponse({"ok": True})
        response.set_cookie(
            COOKIE,
            login.new_session(),
            max_age=SESSION_SECONDS,
            httponly=True,
            samesite="strict",
            secure=request.url.scheme == "https",
        )
        return response

    @app.post("/api/logout")
    async def sign_out():
        response = JSONResponse({"ok": True})
        response.delete_cookie(COOKIE)
        return response

    @app.get("/api/commands")
    async def commands():
        return {
            "commands": bridge.commands(),
            "features": bridge.features(),
            "username": settings.username,
        }

    @app.get("/api/events")
    async def events():
        async def stream():
            queue = store.subscribe()
            try:
                hello = {
                    "messages": store.snapshot(),
                    "tasks": await bridge.tasks(),
                    "machine": bridge.machine(),
                }
                yield _event("hello", hello)
                while queue in store.listeners:
                    try:
                        event = await wait_for(queue.get(), 15)
                        yield _event(event["type"], event["data"])
                    except TimeoutError:
                        yield ": still here\n\n"
            finally:
                store.unsubscribe(queue)

        return StreamingResponse(
            stream(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
        )

    @app.post("/api/run")
    async def run(request: Request):
        data = await _body(request)
        mid = await bridge.run(
            str(data.get("text") or ""),
            [_upload(file_id) for file_id in data.get("uploads") or []],
            str(data.get("reply") or ""),
        )
        return {"id": mid}

    @app.post("/api/press")
    async def press(request: Request):
        data = await _body(request)
        await bridge.press(str(data.get("data") or ""), data.get("message"))
        return {"ok": True}

    @app.post("/api/answer")
    async def answer(request: Request):
        data = await _body(request)
        await bridge.answer(str(data.get("text") or ""), _upload(data.get("upload")))
        return {"ok": True}

    @app.get("/api/variables")
    async def variables():
        return {"groups": bridge.variables()}

    @app.post("/api/variables")
    async def set_variable(request: Request):
        data = await _body(request)
        await bridge.set_variable(
            str(data.get("name") or ""), str(data.get("value") or "")
        )
        return {"groups": bridge.variables()}

    @app.get("/api/selection/{gid}")
    async def selection(gid: str):
        return await bridge.selection(gid)

    @app.post("/api/selection/{gid}")
    async def select(gid: str, request: Request):
        files = (await _body(request)).get("files")
        if not isinstance(files, list):
            return _error("Nothing was chosen")
        return await bridge.selection(gid, files)

    @app.get("/app/files")
    async def files_link(gid: str = ""):
        # where the bot's own "Select Files" links lead, when BASE_URL is this page
        return RedirectResponse(f"/#files={quote(gid)}")

    @app.post("/api/dismiss")
    async def dismiss(request: Request):
        for root in (await _body(request)).get("roots") or []:
            store.remove_thread(root)
        return {"ok": True}

    def _upload(file_id):
        if not file_id:
            return None
        if (upload := store.files.get(file_id)) is None:
            raise bridge.BridgeError("The uploaded file is gone. Upload it again.")
        return upload

    @app.put("/api/upload")
    async def upload_file(request: Request, name: str = "file"):
        upload = store.new_file(name)
        try:
            # small writes, so the event loop is never held up for long
            with open(upload.path, "wb") as target:
                async for chunk in request.stream():
                    target.write(chunk)
        except BaseException:
            store.drop_file(upload)
            raise
        return upload.public()

    @app.get("/api/files/{file_id}")
    async def download_file(file_id: str):
        upload = store.files.get(file_id)
        if upload is None or not ospath.exists(upload.path):
            return _error("This file is gone", 404)
        # only pictures are shown by the browser, the rest is downloaded
        kind = "inline" if upload.is_image else "attachment"
        return FileResponse(
            upload.path,
            media_type=upload.mime if upload.is_image else "application/octet-stream",
            headers={
                "Content-Disposition": f"{kind}; filename*=UTF-8''{quote(upload.name)}",
                "Cache-Control": "private, max-age=3600",
            },
        )

    app.mount("/static", StaticFiles(directory=STATIC), name="static")
    return app


def _event(kind, data):
    return f"event: {kind}\ndata: {dumps(data, default=str)}\n\n"


async def _publish_tasks():
    """Send the task list to open pages. Does nothing while no page is open."""
    store = bridge.store
    while True:
        await sleep(2)
        if not store.listeners or not bridge.ready():
            continue
        try:
            store.emit("tasks", await bridge.tasks())
            store.emit("machine", bridge.machine())
        except Exception:
            LOGGER.exception("Web UI: could not read the task list")


class Server(UvicornServer):
    # Ctrl+C and stop signals stay with the bot
    def capture_signals(self):
        return nullcontext()


async def run(settings):
    try:
        # opened here, because uvicorn ends the whole program if this fails
        family = AF_INET6 if ":" in settings.host else AF_INET
        sock = create_server((settings.host, settings.port), family=family)
    except OSError as error:
        LOGGER.error(f"Web UI is off: can't open port {settings.port}: {error}")
        return
    publisher = create_task(_publish_tasks())
    try:
        server = Server(
            UvicornConfig(
                create_app(settings),
                log_config=None,
                access_log=False,
                lifespan="off",
                timeout_graceful_shutdown=2,
            )
        )
        LOGGER.info(f"Web UI is on, port {settings.port}")
        await server.serve(sockets=[sock])
    except CancelledError:
        raise
    except BaseException:
        LOGGER.exception("Web UI stopped, the bot continues without it")
    finally:
        publisher.cancel()
        sock.close()
