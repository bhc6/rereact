"""Model providers.

Two seams let an existing stack plug into the kernel:

* :class:`Provider` -- anything that turns a prompt into text or a tool call.
  Wrap an OpenAI-compatible endpoint, Ollama, or an SDK call here.
* the domain pack's ``execute`` -- hand the node off to any agent library you
  already run (smolagents, an MCP client, your own loop). The kernel only
  requires a :class:`~rereact.types.NodeResult` back.
"""

from .base import (
    Completion,
    EchoProvider,
    Provider,
    ScriptedProvider,
    ToolCall,
    Usage,
)
from .openai_compat import OpenAICompatProvider

__all__ = [
    "Completion",
    "EchoProvider",
    "OpenAICompatProvider",
    "Provider",
    "ScriptedProvider",
    "ToolCall",
    "Usage",
]
