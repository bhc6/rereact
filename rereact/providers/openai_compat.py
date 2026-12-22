"""OpenAI-compatible chat completions provider.

Covers Ollama, vLLM, llama.cpp's server, LM Studio, OpenRouter and the OpenAI
API itself -- they all speak ``POST /chat/completions``. Uses only the standard
library so the core package has no required dependencies.
"""

from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Mapping, Sequence
from typing import Any

from ..errors import ProviderError
from ..types import ToolSpec
from .base import Completion, ToolCall, Usage

_RETRYABLE_STATUS = frozenset({408, 409, 425, 429, 500, 502, 503, 504})


def _without_credentials(url: str) -> str:
    """The URL with any ``user:password@`` part removed, for display.

    Every error raised below quotes a URL, and those messages are logged,
    printed, and written into saved benchmark rows. A base URL carrying
    credentials in its authority would put them in all of them.

    Parsing can itself fail on a malformed URL, and that failure message
    quotes the offending text -- which is exactly what needs guarding. So a
    parse failure falls back to the scheme alone rather than to the input.
    """
    try:
        parts = urllib.parse.urlsplit(url)
        host = parts.hostname or ""
        if parts.port:
            host = f"{host}:{parts.port}"
        return urllib.parse.urlunsplit((parts.scheme, host, parts.path, "", ""))
    except ValueError:
        scheme = url.split("://", 1)[0] if "://" in url else "?"
        return f"{scheme}://<unparseable url>"


class OpenAICompatProvider:
    """Chat-completions client.

    Parameters
    ----------
    model_id:
        Model name as the server knows it, e.g. ``qwen3.5:2b``.
    base_url:
        Endpoint root. Defaults to ``http://localhost:11434/v1`` (Ollama).
    api_key:
        Sent as a bearer token when present. Local servers ignore it.
    """

    def __init__(
        self,
        model_id: str,
        *,
        base_url: str | None = None,
        api_key: str | None = None,
        timeout: float = 120.0,
        max_retries: int = 2,
        default_max_tokens: int | None = 1024,
        extra_body: Mapping[str, Any] | None = None,
    ) -> None:
        self.model_id = model_id
        self.base_url = (
            base_url or os.environ.get("REREACT_BASE_URL") or "http://localhost:11434/v1"
        ).rstrip("/")
        self.api_key = api_key or os.environ.get("REREACT_API_KEY") or ""
        self.timeout = timeout
        self.max_retries = max_retries
        self.default_max_tokens = default_max_tokens
        self.extra_body = dict(extra_body or {})
        # Computed once: the only form of the URL that error text may show.
        self._safe_url = _without_credentials(self.base_url)
        self.calls = 0
        self.usage = Usage()

    def complete(
        self,
        prompt: str,
        *,
        system: str | None = None,
        tools: Sequence[ToolSpec] = (),
        temperature: float = 0.0,
        max_tokens: int | None = None,
        stop: Sequence[str] = (),
    ) -> Completion:
        messages: list[dict[str, Any]] = []
        if system:
            messages.append({"role": "system", "content": system})
        messages.append({"role": "user", "content": prompt})
        return self.chat(messages, tools=tools, temperature=temperature, max_tokens=max_tokens, stop=stop)

    def chat(
        self,
        messages: Sequence[Mapping[str, Any]],
        *,
        tools: Sequence[ToolSpec] = (),
        temperature: float = 0.0,
        max_tokens: int | None = None,
        stop: Sequence[str] = (),
    ) -> Completion:
        """Submit host-owned history with original tool IDs and results."""

        payload: dict[str, Any] = {
            "model": self.model_id,
            "messages": list(messages),
            "temperature": temperature,
        }
        limit = max_tokens if max_tokens is not None else self.default_max_tokens
        if limit is not None:
            payload["max_tokens"] = limit
        if stop:
            payload["stop"] = list(stop)
        if tools:
            payload["tools"] = [t.to_openai_tool() for t in tools]
            payload["tool_choice"] = "auto"
        payload.update(self.extra_body)

        data = self._post("/chat/completions", payload)
        return self._parse(data)

    # -- transport ------------------------------------------------------

    def _post(self, path: str, payload: Mapping[str, Any]) -> dict[str, Any]:
        url = f"{self.base_url}{path}"
        shown = f"{self._safe_url}{path}"
        body = json.dumps(payload).encode("utf-8")
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"

        last: Exception | None = None
        for attempt in range(self.max_retries + 1):
            req = urllib.request.Request(url, data=body, headers=headers, method="POST")
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                    self.calls += 1
                    return json.loads(resp.read().decode("utf-8"))
            except urllib.error.HTTPError as exc:
                detail = exc.read().decode("utf-8", "replace")[:400]
                last = ProviderError(f"HTTP {exc.code} from {shown}: {detail}")
                if exc.code not in _RETRYABLE_STATUS:
                    raise last from exc
            except (urllib.error.URLError, TimeoutError, OSError) as exc:
                last = ProviderError(f"request to {shown} failed: {exc}")
            except json.JSONDecodeError as exc:
                raise ProviderError(f"invalid JSON from {shown}: {exc}") from exc

            if attempt < self.max_retries:
                time.sleep(min(2.0**attempt, 8.0))

        raise last or ProviderError(f"request to {shown} failed")

    def _parse(self, data: Mapping[str, Any]) -> Completion:
        choices = data.get("choices") or []
        if not choices:
            raise ProviderError(f"response had no choices: {str(data)[:200]}")
        message = choices[0].get("message") or {}

        calls: list[ToolCall] = []
        for tc in message.get("tool_calls") or []:
            fn = tc.get("function") or {}
            name = fn.get("name")
            if not name:
                continue
            raw_args = fn.get("arguments") or "{}"
            if isinstance(raw_args, str):
                try:
                    args = json.loads(raw_args)
                except json.JSONDecodeError:
                    args = {"_raw": raw_args}
            else:
                args = dict(raw_args)
            calls.append(ToolCall(name=name, arguments=args))

        raw_usage = data.get("usage") or {}
        usage = Usage(
            prompt_tokens=int(raw_usage.get("prompt_tokens", 0) or 0),
            completion_tokens=int(raw_usage.get("completion_tokens", 0) or 0),
        )
        self.usage = self.usage + usage

        return Completion(
            text=(message.get("content") or "").strip(),
            tool_calls=tuple(calls),
            usage=usage,
            model_id=data.get("model", self.model_id),
            raw=data,
        )
