"""Turns the HTML the bot writes for Telegram into HTML safe to show in a page.

File names, torrent titles and web pages end up inside bot messages, so only a
short list of tags is kept and everything else becomes plain text.
"""

from html import escape, unescape
from html.parser import HTMLParser
from re import IGNORECASE, compile as re_compile

from pyrogram.types.messages_and_media.message import Str

TAGS = {
    "b": "b",
    "strong": "b",
    "i": "i",
    "em": "i",
    "u": "u",
    "ins": "u",
    "s": "s",
    "strike": "s",
    "del": "s",
    "code": "code",
    "pre": "pre",
    "blockquote": "blockquote",
}
SCHEMES = ("http://", "https://", "magnet:", "tg://", "mailto:")
STYLES = {"danger", "success", "primary"}

# Telegram only knows these. "&copy=1" inside a link must stay as it is.
_BARE_AMP = re_compile(
    r"&(?!(?:lt|gt|amp|quot|apos|nbsp|#\d+|#x[0-9a-f]+);)", IGNORECASE
)
_TAG = re_compile(
    r"</?(?:b|strong|i|em|u|ins|s|strike|del|code|pre|blockquote|a|br|tg-[a-z]+|spoiler)"
    r"(?:\s[^<>]*)?/?>",
    IGNORECASE,
)


class _Cleaner(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.out = []
        self.open = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "br":
            self.out.append("<br>")
        elif tag in TAGS:
            self._start(tag, f"<{TAGS[tag]}>", f"</{TAGS[tag]}>")
        elif tag == "a":
            href = (attrs.get("href") or "").strip()
            # "tg://user" only names a person and opens nothing in a browser
            if href.lower().startswith(SCHEMES) and not href.startswith("tg://user"):
                self._start(
                    tag,
                    f'<a href="{escape(href)}" target="_blank" rel="noopener noreferrer">',
                    "</a>",
                )
        elif tag == "tg-button" and attrs.get("data"):
            style = attrs.get("style") if attrs.get("style") in STYLES else "default"
            self._start(
                tag,
                f'<button type="button" class="chip {style}" data-press="{escape(attrs["data"])}">',
                "</button>",
            )

    def handle_startendtag(self, tag, attrs):
        if tag == "br":
            self.out.append("<br>")

    def handle_endtag(self, tag):
        if tag not in [name for name, _ in self.open]:
            return
        while self.open:
            name, end = self.open.pop()
            self.out.append(end)
            if name == tag:
                break

    def handle_data(self, data):
        self.out.append(escape(data))

    def _start(self, tag, start, end):
        self.out.append(start)
        self.open.append((tag, end))

    def finish(self):
        self.close()
        while self.open:
            self.out.append(self.open.pop()[1])
        return "".join(self.out)


def safe_html(text):
    cleaner = _Cleaner()
    cleaner.feed(_BARE_AMP.sub("&amp;", text))
    return cleaner.finish()


def plain_text(text):
    """The text as Telegram would return it: no tags, entities decoded."""
    return unescape(_BARE_AMP.sub("&amp;", _TAG.sub("", text)))


class HtmlText(Str):
    """What `message.text` is for the bot: plain text that remembers its HTML."""

    def __new__(cls, html=""):
        text = super().__new__(cls, plain_text(html))
        text._html = html
        return text

    @property
    def html(self):
        return self._html
