# Web UI

A web page for the bot: downloads, search, RSS, settings, system and every
command. It runs next to the bot, and Telegram keeps working as before.

## Turn it on

1. Set up the bot as in the main README. It still needs `BOT_TOKEN`,
   `TELEGRAM_API`, `TELEGRAM_HASH` and `OWNER_ID`.
2. Choose a username and a password in `config.py`:

   ```python
   WEBUI_USERNAME = "your name"
   WEBUI_PASSWORD = "at least 8 characters"
   ```

3. Start it, and open `http://your-server:8088`:

   ```
   docker compose up -d --build
   ```

On Windows or Mac with Docker Desktop, use this instead, and open
`http://localhost:8088` on the same computer:

```
docker compose -f docker-compose.yml -f docker-compose.override.yml -f webui/docker-desktop.yml up -d --build
```

Without Docker Compose, run `bash webui/start.sh` instead of `bash start.sh`:

```
docker run --net=host mltb bash webui/start.sh
```

| Setting | Default | |
| --- | --- | --- |
| `WEBUI_USERNAME` | `admin` | |
| `WEBUI_PASSWORD` | none | Without it the web UI is off and the bot runs as usual |
| `WEBUI_PORT` | `8088` | |
| `WEBUI_HOST` | `0.0.0.0` | `127.0.0.1` if only a proxy on the same machine should reach it |

They can also be environment variables. Changing the username or the password
signs every browser out.

## Keep it safe

Whoever signs in has the owner's rights, including the shell. Use a long
password, and put HTTPS in front of the port (a reverse proxy or a tunnel),
because plain `http://` sends the password unprotected.

## Good to know

- Files sent "To Telegram" without a chat go to your private chat with the bot.
  Open that chat and press Start once.
- "Choose files first" for torrents needs `BASE_URL`. Set it to the address of
  this page, or press "Turn on" next to that option. No second port is needed.
- With "Put everything in one folder", several files or links become one task.
- Settings > Bot shows which passwords and keys are saved, but never what they are.
- Settings and feeds need `DATABASE_URL` to survive a restart.
- "Use This Chat" on the RSS page shows new feed items on the Downloads page.

## Updates from upstream

Everything here is in files the original project doesn't have: `webui/`,
`docker-compose.override.yml` and `.github/workflows/sync-upstream.yml`. So its
updates merge without conflicts, as long as you don't edit its own files.

`sync-upstream.yml` merges them into the fork every day, after testing the web
UI against the updated bot. If something doesn't fit, it changes nothing and
opens an issue.

GitHub turns this off in forks at first. Turn on **Issues** in the repository's
settings, then open the **Actions** tab, enable workflows and "Sync with
upstream". GitHub also pauses scheduled workflows after 60 days without activity
in the repository; the same page turns them on again.

By hand it is:

```
git pull --no-rebase https://github.com/anasty17/mirror-leech-telegram-bot.git master
```

**`UPSTREAM_REPO` must be your fork, not the original project.** At every start
the bot makes its folder identical to that repository. The web UI survives a
wrong value, because `start.sh` puts it back, but you would run the original
project instead of your fork.

## How it works

`python3 -m webui` starts the bot and a small web server in one process. The
page's commands and button presses go through the handlers the bot registered
for Telegram, so commands and menus added by an update appear by themselves.

Tests: `python -m pytest webui/tests`
