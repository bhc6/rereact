"""Domain-free loop for a chat-completions provider and host-owned tools."""

from __future__ import annotations

import json
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

from .errors import ProviderError
from .providers.base import Completion, ToolCall
from .providers.openai_compat import OpenAICompatProvider
from .types import ToolSpec


@dataclass
class AgentLoop:
    """The host validates, approves and executes each call. Errors stop the loop."""

    provider: OpenAICompatProvider
    tools: Sequence[ToolSpec] = ()
    execute: Callable[[ToolCall], str] | None = None
    messages: list[dict[str, Any]] = field(default_factory=list)

    def run(self, task: str, *, max_steps: int = 32) -> Completion:
        if max_steps < 1 or not task.strip():
            raise ValueError("Expected a task and positive step budget")
        allowed = {tool.name for tool in self.tools}
        if len(allowed) != len(self.tools) or (allowed and self.execute is None):
            raise ValueError("Tools need distinct names and a host executor")
        self.messages.append({"role": "user", "content": task})
        for step in range(max_steps):
            answer = self.provider.chat(self.messages, tools=self.tools)
            choice = answer.raw["choices"][0]
            message = choice["message"]
            calls = message.get("tool_calls") or []
            if choice.get("finish_reason") in ("length", "content_filter"):
                raise ProviderError("Incomplete model response")
            if not calls:
                self.messages.append(dict(message))
                return answer
            if step + 1 == max_steps:
                raise ProviderError("Tool step budget exhausted")
            pending = []
            ids = set()
            for call in calls:
                identifier = call.get("id")
                function = call.get("function") or {}
                name = function.get("name")
                if (not isinstance(identifier, str) or not identifier or identifier in ids
                        or name not in allowed or call.get("type") != "function"):
                    raise ProviderError("Invalid or unavailable tool")
                ids.add(identifier)
                try:
                    arguments = json.loads(function["arguments"])
                except (KeyError, ValueError, TypeError) as error:
                    raise ProviderError("Invalid tool arguments") from error
                if not isinstance(arguments, Mapping):
                    raise ProviderError("Expected an object for tool arguments")
                pending.append((identifier, ToolCall(name, arguments)))
            self.messages.append(dict(message))
            for index, (identifier, tool_call) in enumerate(pending):
                try:
                    result = self.execute(tool_call)
                    if not isinstance(result, str):
                        raise TypeError("Host tool results must be text")
                except BaseException:
                    for skipped, _ in pending[index:]:
                        self.messages.append({"role": "tool", "tool_call_id": skipped,
                                              "content": "No confirmed result. Do not retry automatically."})
                    raise
                self.messages.append({"role": "tool", "tool_call_id": identifier, "content": result})
        raise ProviderError("Tool step budget exhausted")
