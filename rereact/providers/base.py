"""Provider protocol and in-memory implementations for testing."""

from __future__ import annotations

import json
import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Protocol, runtime_checkable

from ..errors import ProviderError
from ..types import ToolSpec


@dataclass(frozen=True, slots=True)
class Usage:
    prompt_tokens: int = 0
    completion_tokens: int = 0

    @property
    def total(self) -> int:
        return self.prompt_tokens + self.completion_tokens

    def __add__(self, other: Usage) -> Usage:
        return Usage(
            self.prompt_tokens + other.prompt_tokens,
            self.completion_tokens + other.completion_tokens,
        )


@dataclass(frozen=True, slots=True)
class ToolCall:
    name: str
    arguments: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class Completion:
    text: str = ""
    tool_calls: tuple[ToolCall, ...] = ()
    usage: Usage = field(default_factory=Usage)
    model_id: str = ""
    raw: Any = None

    def json(self) -> Any:
        """Parse the text as JSON, tolerating fenced code blocks.

        Small models wrap JSON in ``` fences and add prose around it far more
        often than large ones, so this is deliberately forgiving.
        """
        return parse_json_loose(self.text)


@runtime_checkable
class Provider(Protocol):
    """Minimal model interface the kernel depends on."""

    model_id: str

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
        ...


_FENCE = re.compile(r"```(?:json|JSON)?\s*(.*?)```", re.DOTALL)


def parse_json_loose(text: str) -> Any:
    """Extract a JSON value from model output.

    Tries, in order: the whole string, any fenced block, then the first
    balanced ``{...}`` or ``[...]`` span.
    """
    text = (text or "").strip()
    if not text:
        raise ProviderError("empty response")

    try:
        return json.loads(text)
    except json.JSONDecodeError:
        pass

    for block in _FENCE.findall(text):
        try:
            return json.loads(block.strip())
        except json.JSONDecodeError:
            continue

    for opener, closer in (("{", "}"), ("[", "]")):
        start = text.find(opener)
        if start < 0:
            continue
        depth = 0
        in_str = False
        escape = False
        for i in range(start, len(text)):
            ch = text[i]
            if in_str:
                if escape:
                    escape = False
                elif ch == "\\":
                    escape = True
                elif ch == '"':
                    in_str = False
                continue
            if ch == '"':
                in_str = True
            elif ch == opener:
                depth += 1
            elif ch == closer:
                depth -= 1
                if depth == 0:
                    try:
                        return json.loads(text[start : i + 1])
                    except json.JSONDecodeError:
                        break
    raise ProviderError(f"no JSON found in response: {text[:200]!r}")


class EchoProvider:
    """Returns a fixed string. Useful as a stand-in in smoke tests."""

    def __init__(self, text: str = "", model_id: str = "echo") -> None:
        self.text = text
        self.model_id = model_id
        self.calls = 0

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
        self.calls += 1
        return Completion(
            text=self.text,
            usage=Usage(len(prompt) // 4, len(self.text) // 4),
            model_id=self.model_id,
        )


class ScriptedProvider:
    """Deterministic fake driven by a rule list or a callable.

    Lets the test suite exercise real control flow -- including a model that
    reliably fails one node type and succeeds at another -- without a network.
    """

    def __init__(
        self,
        rules: Sequence[tuple[str, str]] | Callable[[str], str] | None = None,
        *,
        model_id: str = "scripted",
        default: str = "",
    ) -> None:
        self.model_id = model_id
        self.default = default
        self.calls = 0
        self.prompts: list[str] = []
        if callable(rules):
            self._fn: Callable[[str], str] | None = rules
            self._rules: list[tuple[str, str]] = []
        else:
            self._fn = None
            self._rules = list(rules or [])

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
        self.calls += 1
        self.prompts.append(prompt)
        if self._fn is not None:
            text = self._fn(prompt)
        else:
            text = self.default
            for needle, reply in self._rules:
                if needle in prompt:
                    text = reply
                    break
        return Completion(
            text=text,
            usage=Usage(len(prompt) // 4, len(text) // 4),
            model_id=self.model_id,
        )
