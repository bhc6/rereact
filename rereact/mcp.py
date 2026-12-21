"""Expose ReReAct to any MCP-speaking harness as a tool.

**Why a plugin.** What is novel here is the control flow --
capability-bounded recursion with verified leaves. What is not novel, and is
enormous, is everything around it: tool ecosystems, file editing, terminal
integration, permission models, session history, a UI people already trust.
Rebuilding that to show off a scheduler would be a bad trade, and the result
would be worse at the boring parts that decide whether anyone uses it.

So ReReAct plugs in where it is strongest. A mainstream harness keeps doing
what it is good at -- talking to the user, holding the session, running tools --
and hands off the one thing it has no mechanism for: *this subtask is too big
for the model I want to use; make it reliable*. The harness gets back a
verified result plus the tree that produced it.

This is stdio JSON-RPC with no dependencies, so it runs anywhere Python does::

    {"mcpServers": {"rereact": {"command": "python", "args": ["-m", "rereact.mcp"]}}}

The three tools mirror the three honest things the harness can say:

* ``rereact_solve``     -- do this, and tell me how it went
* ``rereact_capability`` -- what has this model actually proven it can do
* ``rereact_explain``   -- why did it make those choices
"""

from __future__ import annotations

import json
import os
import sys
import traceback
from typing import Any

from .capability import CapabilityTable, Ladder, ModelTier
from .concurrency import Parallelism, PersistentCache
from .domains.ledger import LedgerDomain
from .domains.textops import FieldSpec, TextOpsDomain, TextOpsState
from .harness import Harness
from .policy import Budget, RetryPolicy
from .providers import OpenAICompatProvider

PROTOCOL = "2024-11-05"

_DOMAINS = {"textops": TextOpsDomain, "ledger": LedgerDomain}


# -- tool schemas -------------------------------------------------------

TOOLS = [
    {
        "name": "rereact_solve",
        "description": (
            "Solve a task by recursive decomposition with verified leaves. "
            "Use this when a subtask is too big or too error-prone for one "
            "model call: extracting many fields from a long document, "
            "multi-step arithmetic over a report, anything where a single "
            "pass would plausibly get most of it right and quietly get some "
            "of it wrong. Returns the answer, a per-node execution tree, and "
            "the verifier's verdict on every leaf -- so a 'success' here means "
            "code checked it, not that a model said so."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "task": {
                    "type": "string",
                    "description": "What to accomplish, in one sentence.",
                },
                "document": {
                    "type": "string",
                    "description": "The text to work over.",
                },
                "fields": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "name": {"type": "string"},
                            "description": {"type": "string"},
                            "grounded": {
                                "type": "boolean",
                                "description": (
                                    "Require the value to appear verbatim in "
                                    "the source. Defaults true; this is the "
                                    "check a model cannot talk its way past."
                                ),
                            },
                        },
                        "required": ["name", "description"],
                    },
                    "description": "What to extract. One entry per field.",
                },
                "model": {
                    "type": "string",
                    "description": (
                        "Base model id. Deliberately small is the point -- the "
                        "harness earns reliability from structure, not size."
                    ),
                },
                "escalate_to": {
                    "type": "string",
                    "description": (
                        "Optional stronger model, used only when splitting has "
                        "been tried and the node still fails."
                    ),
                },
                "max_depth": {"type": "integer"},
                "max_calls": {"type": "integer"},
            },
            "required": ["task", "document", "fields"],
        },
    },
    {
        "name": "rereact_capability",
        "description": (
            "Report what each model has actually proven it can do, per node "
            "type, from verified outcomes only -- never self-assessment. Use "
            "this to decide which model to route work to, or to see whether a "
            "cheap model has earned a task yet."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": {
                    "type": "string",
                    "description": "Capability table file. Defaults to the "
                    "one this server has been accumulating.",
                }
            },
        },
    },
    {
        "name": "rereact_explain",
        "description": (
            "Explain the decisions in the last run: where it split rather "
            "than escalated, which leaves failed verification and why, what "
            "the cache and batching saved. Use after rereact_solve when the "
            "result is surprising."
        ),
        "inputSchema": {"type": "object", "properties": {}},
    },
]


# -- server -------------------------------------------------------------


class Server:
    """Minimal MCP stdio server. One request at a time, which is all a tool
    server needs and keeps the failure modes obvious."""

    def __init__(self) -> None:
        self.capability = CapabilityTable(
            os.environ.get("REREACT_CAPABILITY_PATH", ".rereact-capability.json")
        )
        self.cache = PersistentCache(
            os.environ.get("REREACT_CACHE_PATH", ".rereact-cache.db")
        )
        self.last: Any = None

    # -- transport ------------------------------------------------------

    def run(self) -> int:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                request = json.loads(line)
            except json.JSONDecodeError:
                continue
            response = self.handle(request)
            if response is not None:
                sys.stdout.write(json.dumps(response) + "\n")
                sys.stdout.flush()
        return 0

    def handle(self, request: dict) -> dict | None:
        method = request.get("method")
        request_id = request.get("id")

        # Notifications have no id and take no reply.
        if request_id is None:
            return None

        try:
            if method == "initialize":
                result = {
                    "protocolVersion": PROTOCOL,
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "rereact", "version": _version()},
                }
            elif method == "tools/list":
                result = {"tools": TOOLS}
            elif method == "tools/call":
                params = request.get("params") or {}
                result = self.call(params.get("name", ""), params.get("arguments") or {})
            elif method == "ping":
                result = {}
            else:
                return _error(request_id, -32601, f"unknown method {method!r}")
        except Exception as exc:  # a tool server must not die on bad input
            # The client is another program across a trust boundary. A
            # traceback carries absolute paths, module layout and local
            # variable names, so it stays in the server's own logs, not the
            # reply. The exception type and message are enough for the caller
            # to tell a bad argument from a server fault.
            _log_error(exc)
            return _error(request_id, -32603, f"{type(exc).__name__}: {exc}")
        return {"jsonrpc": "2.0", "id": request_id, "result": result}

    # -- tools ----------------------------------------------------------

    def call(self, name: str, args: dict) -> dict:
        if name == "rereact_solve":
            return _text(self.solve(args))
        if name == "rereact_capability":
            return _text(self.capability_report(args))
        if name == "rereact_explain":
            return _text(self.explain())
        return _text(f"unknown tool {name!r}", error=True)

    def solve(self, args: dict) -> str:
        model = args.get("model") or os.environ.get("REREACT_MODEL")
        base = os.environ.get("REREACT_BASE_URL")
        key = os.environ.get("REREACT_API_KEY")
        if not model or not base:
            return (
                "Not configured. Set REREACT_BASE_URL and REREACT_MODEL (and "
                "REREACT_API_KEY if the endpoint needs one) in the MCP server's "
                "environment, or pass `model` explicitly."
            )

        fields = [
            FieldSpec(
                name=str(f["name"]),
                description=str(f.get("description", "")),
                grounded=bool(f.get("grounded", True)),
            )
            for f in args.get("fields") or []
        ]
        if not fields:
            return "No fields requested; nothing to extract."

        tiers = [(OpenAICompatProvider(model, base_url=base, api_key=key, timeout=120), 1.0)]
        if args.get("escalate_to"):
            tiers.append(
                (
                    OpenAICompatProvider(
                        str(args["escalate_to"]), base_url=base, api_key=key, timeout=120
                    ),
                    8.0,
                )
            )

        harness = Harness(
            domain=TextOpsDomain(),
            providers={p.model_id: p for p, _ in tiers},
            ladder=Ladder(tuple(ModelTier(p.model_id, c) for p, c in tiers)),
            budget=Budget(
                max_depth=int(args.get("max_depth", 6)),
                max_calls=int(args.get("max_calls", 200)),
            ),
            retry=RetryPolicy(max_attempts=3),
            capability=self.capability,
            parallelism=Parallelism(max_workers=8),
            cache=self.cache,
        )

        state = TextOpsState(document=str(args["document"]), fields=fields)
        report = harness.run(str(args["task"]), state)
        self.last = report
        self.capability.save()

        verified = sum(1 for leaf in report.leaves() if leaf.ok)
        total = sum(1 for _ in report.leaves())
        unresolved = list(report.result.unresolved)

        lines = [
            json.dumps(report.result.result, ensure_ascii=False, indent=2),
            "",
            f"verified {verified}/{total} leaves; {report.summary().splitlines()[0]}",
        ]
        if unresolved:
            # Surfacing this is the point: a harness that silently guesses is
            # the thing this one exists not to be.
            lines += ["", "UNRESOLVED (not guessed):"] + [f"  - {u}" for u in unresolved[:8]]
        return "\n".join(lines)

    def capability_report(self, args: dict) -> str:
        table = (
            CapabilityTable(args["path"]) if args.get("path") else self.capability
        )
        return table.report()

    def explain(self) -> str:
        if self.last is None:
            return "No run yet. Call rereact_solve first."
        report = self.last
        s = report.stats
        lines = [report.summary(), "", report.tree(), "", "decisions:"]
        for event in report.events:
            if event.kind in ("decide", "fallback", "escalate", "decompose-first", "batch"):
                lines.append(f"  [{event.kind}] {event.node_type}: {event.detail}")
        if s.cache_hits:
            lines.append(f"\ncache reused {s.cache_hits} leaf results")
        if s.calls_saved:
            lines.append(f"batching saved {s.calls_saved} model calls")
        return "\n".join(lines[:200])


# -- helpers ------------------------------------------------------------


def _text(body: str, *, error: bool = False) -> dict:
    return {"content": [{"type": "text", "text": body}], "isError": error}


def _log_error(exc: BaseException) -> None:
    """Write the traceback where the operator can see it: stderr.

    Never the reply. stdout carries the JSON-RPC stream, so anything written
    there would corrupt the protocol as well as leak paths.
    """
    traceback.print_exception(
        type(exc), exc, exc.__traceback__, limit=5, file=sys.stderr
    )
    sys.stderr.flush()


def _error(request_id: Any, code: int, message: str, data: Any = None) -> dict:
    err: dict[str, Any] = {"code": code, "message": message}
    if data is not None:
        err["data"] = data
    return {"jsonrpc": "2.0", "id": request_id, "error": err}


def _version() -> str:
    from . import __version__

    return __version__


def main(argv: list[str] | None = None) -> int:
    return Server().run()


if __name__ == "__main__":
    raise SystemExit(main())
