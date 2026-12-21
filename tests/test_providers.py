"""The OpenAI-compatible provider: URL display, retries, and parsing.

The display tests matter more than they look. Every error this provider raises
quotes a URL, and those messages are logged, printed to the terminal, and
written verbatim into saved benchmark rows. Anything secret in the base URL
would be in all three.
"""

from __future__ import annotations

import pytest

from rereact.errors import ProviderError
from rereact.providers.openai_compat import (
    OpenAICompatProvider,
    _without_credentials,
)

# A stand-in for the userinfo part of a URL. Not a real value anywhere.
USERINFO = "alice:hunter2"


@pytest.mark.parametrize(
    ("given", "expected"),
    [
        (f"https://{USERINFO}@example.com/v1", "https://example.com/v1"),
        (f"https://{USERINFO}@example.com:8443/v1", "https://example.com:8443/v1"),
        ("https://example.com/v1", "https://example.com/v1"),
        ("http://localhost:11434/v1", "http://localhost:11434/v1"),
        ("https://example.com/v1?debug=1", "https://example.com/v1"),
    ],
)
def test_the_displayed_url_drops_the_userinfo(given, expected):
    assert _without_credentials(given) == expected


def test_userinfo_never_appears_in_the_displayed_url():
    shown = _without_credentials(f"https://{USERINFO}@example.com/v1")
    assert "hunter2" not in shown
    assert "alice" not in shown
    assert "@" not in shown


def test_an_unparseable_url_falls_back_to_the_scheme():
    """Parsing failures quote the offending text, which is the thing being
    guarded. So a failure must not fall back to the input string."""
    bad = f"https://{USERINFO}@example.com:notaport/v1"
    shown = _without_credentials(bad)
    assert "hunter2" not in shown
    assert shown == "https://<unparseable url>"


def test_a_failed_request_reports_the_safe_url(monkeypatch):
    import urllib.error

    provider = OpenAICompatProvider(
        "m",
        base_url=f"https://{USERINFO}@example.invalid/v1",
        api_key="k",
        max_retries=0,
    )

    def boom(*args, **kwargs):
        raise urllib.error.URLError("no route to host")

    monkeypatch.setattr("urllib.request.urlopen", boom)
    with pytest.raises(ProviderError) as caught:
        provider.complete("hi", max_tokens=1)

    message = str(caught.value)
    assert "hunter2" not in message
    assert "example.invalid" in message, "the host is still useful to report"


def test_the_request_still_goes_to_the_real_url(monkeypatch):
    """Redaction is for display only. Stripping the authority from the URL the
    request actually uses would break endpoints that need it."""
    sent: list[str] = []

    class Response:
        def read(self):
            return b'{"choices":[{"message":{"content":"ok"}}]}'

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    def capture(req, **kwargs):
        sent.append(req.full_url)
        return Response()

    monkeypatch.setattr("urllib.request.urlopen", capture)
    provider = OpenAICompatProvider(
        "m", base_url=f"https://{USERINFO}@example.com/v1", api_key="k"
    )
    assert provider.complete("hi").text == "ok"
    assert sent == [f"https://{USERINFO}@example.com/v1/chat/completions"]


def test_the_api_key_travels_in_a_header_not_the_url(monkeypatch):
    seen: dict[str, str] = {}

    class Response:
        def read(self):
            return b'{"choices":[{"message":{"content":"ok"}}]}'

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    def capture(req, **kwargs):
        seen.update(req.headers)
        seen["__url__"] = req.full_url
        return Response()

    monkeypatch.setattr("urllib.request.urlopen", capture)
    provider = OpenAICompatProvider("m", base_url="https://example.com/v1", api_key="k")
    provider.complete("hi")

    assert seen.get("Authorization") == "Bearer k"
    assert "k" not in seen["__url__"].split("//", 1)[1].split("/")[0]


def test_a_non_retryable_status_raises_at_once(monkeypatch):
    import urllib.error

    calls = {"n": 0}

    def boom(*args, **kwargs):
        calls["n"] += 1
        raise urllib.error.HTTPError(
            "https://example.com/v1", 400, "Bad Request", {}, None
        )

    monkeypatch.setattr("urllib.request.urlopen", boom)
    provider = OpenAICompatProvider(
        "m", base_url="https://example.com/v1", api_key="k", max_retries=3
    )
    with pytest.raises(ProviderError):
        provider.complete("hi")
    assert calls["n"] == 1, "a 400 is the caller's fault; retrying wastes budget"
