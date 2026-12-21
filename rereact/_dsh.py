"""One process per coding session, with multiplexed JSON lines over private pipes."""

from __future__ import annotations

import itertools
import json
import os
import shutil
import subprocess
import threading
from concurrent.futures import Future
from concurrent.futures import TimeoutError as FutureTimeout
from contextlib import suppress
from pathlib import Path
from typing import Any, TextIO

from .providers.base import Completion, ToolCall
from .types import ToolSpec, Verdict

_HOST = Path(__file__).with_name("dsh") / "host.mjs"
_INSTALL = "Install Node.js 22+ and run npm ci --ignore-scripts in rereact/dsh."


def child_env() -> dict[str, str]:
    allowed = {
        "PATH",
        "PATHEXT",
        "SYSTEMROOT",
        "WINDIR",
        "COMSPEC",
        "TEMP",
        "TMP",
        "TMPDIR",
        "HOME",
        "USERPROFILE",
        "LANG",
        "LC_ALL",
        "VIRTUAL_ENV",
    }
    return {key: value for key, value in os.environ.items() if key.upper() in allowed}


class _Host:
    def __init__(self, root: Path, write: bool):
        node = shutil.which("node")
        if not node:
            raise RuntimeError(_INSTALL)
        command = [node, str(_HOST), str(root)]
        if write:
            command.append("--write")
        self.process = subprocess.Popen(
            command,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            encoding="utf-8",
            env=child_env(),
        )
        self._ids = itertools.count()
        self._pending: dict[int, Future] = {}
        self._lock = threading.Lock()
        self._reader = threading.Thread(
            target=self._read,
            args=(self.process.stdout, self._pending, self._lock),
            name="rereact-dsh",
            daemon=True,
        )
        self._reader.start()

    @staticmethod
    def _read(stream: TextIO, pending: dict[int, Future], lock: threading.Lock) -> None:
        failure = f"DSH host stopped. {_INSTALL}"
        try:
            for line in stream:
                response = json.loads(line)
                with lock:
                    request = pending.pop(response["id"])
                if "error" in response:
                    request.set_exception(RuntimeError(response["error"]))
                else:
                    request.set_result(response.get("result"))
        except (OSError, KeyError, ValueError, TypeError):
            failure = "Invalid reply from the DSH host"
        finally:
            with lock:
                for request in pending.values():
                    request.set_exception(RuntimeError(failure))
                pending.clear()

    def request(self, op: str, **fields: Any) -> Any:
        request: Future = Future()
        with self._lock:
            stream = self.process.stdin
            if not stream or stream.closed or not self._reader.is_alive():
                raise RuntimeError("DSH host closed")
            identifier = next(self._ids)
            line = json.dumps({"id": identifier, "op": op, **fields}, allow_nan=False)
            self._pending[identifier] = request
            try:
                stream.write(line + "\n")
                stream.flush()
            except OSError:
                self._pending.pop(identifier, None)
                raise
        try:
            return request.result(timeout=25)
        except FutureTimeout as error:
            self.process.kill()
            raise RuntimeError(f"DSH {op} timed out") from error

    def close(self) -> None:
        with self._lock, suppress(OSError):
            self.process.stdin.close()
        try:
            self.process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()
        self._reader.join()
        self.process.stdout.close()


class DshEditor:
    """An owned DSH agent, session log and workspace editor."""

    def __init__(self, root: Path, *, write: bool = False):
        self.root = root.resolve(strict=True)
        if not self.root.is_dir():
            raise ValueError("Expected a workspace directory")
        self.write = write
        self._host = _Host(self.root, write)
        try:
            description = self._host.request("describe")
            self.session_id = description["sessionId"]
            schema = description["schema"]
            params = schema["parameters"]
            fields = params["properties"]
            fields["path"]["description"] = "Workspace-relative path. Use . for the root."
            commands = ["view", "create", "str_replace"] if write else ["view"]
            fields["command"]["enum"] = commands
            fields.pop("insert_line")
            if not write:
                for key in ("file_text", "old_str", "new_str"):
                    fields.pop(key)
            self.tool = ToolSpec(
                schema["name"], "Workspace editor. Commands " + ", ".join(commands), params
            )
        except BaseException:
            self.close()
            raise

    def __enter__(self) -> DshEditor:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def close(self) -> None:
        self._host.close()

    def start(self, task: str) -> str:
        return self._host.request("start", task=task)

    def answer(self, response: Completion) -> list[str]:
        return self._host.request(
            "answer",
            text=response.text,
            model=response.model_id or "unknown",
            calls=[
                {"name": call.name, "arguments": dict(call.arguments)}
                for call in response.tool_calls
            ],
        )

    def advance(
        self, pending: list[str], delivered: list[str], feedback: str, *, check_failed=False
    ) -> tuple[str, dict[str, Verdict]]:
        messages = self._host.request(
            "advance",
            pending=pending,
            delivered=delivered,
            feedback=feedback,
            check={"ok": False} if check_failed else None,
        )
        notice = messages.pop() if feedback else ""
        relays = {}
        for message in messages:
            result = json.loads(message)
            relays[result["callId"]] = self._verdict(result)
        if set(relays) != set(delivered):
            raise RuntimeError("DSH delivered an unexpected set of views")
        return notice, relays

    def finish(self, verified: bool) -> None:
        self._host.request("finish", check={"ok": True} if verified else None)

    def cancel(self) -> None:
        with suppress(RuntimeError, OSError):
            self._host.request("cancel")

    def events(self) -> list[dict]:
        return self._host.request("events")

    def execute(self, call: ToolCall, call_id: str | None = None) -> Verdict:
        if call_id is None:
            reply = self._host.request("edit", args=dict(call.arguments), name=call.name)
        else:
            reply = self._host.request("execute", callId=call_id)
        return self._verdict(reply)

    @staticmethod
    def _verdict(reply: dict) -> Verdict:
        if not reply["ok"]:
            return Verdict.failed(reply["text"])
        version = reply.get("version")
        return Verdict.passed(reply["text"], evidence=(version,) if version else ())
