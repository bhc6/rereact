"""Post-score read coverage of the original lines changed by a reference patch."""

import json
import re
import sys
from pathlib import Path

from swe_flask import dataset, digest


def changed_lines(patch):
    path = line = None
    targets = set()
    for text in patch.splitlines():
        if text.startswith("diff --git "):
            path = line = None
        elif line is None and text.startswith("--- a/"):
            path = text[6:]
        elif match := re.match(r"^@@ -(\d+)", text):
            line = int(match[1])
        elif path and line is not None:
            if text.startswith("-"):
                targets.add((path, line))
                line += 1
            elif text.startswith("+"):
                targets.add((path, max(1, line - 1)))
            elif text.startswith(" "):
                line += 1
    return targets


def read_lines(log, pi):
    calls = {}
    for raw in log.read_bytes().splitlines():
        event = json.loads(raw)
        if pi:
            if event["type"] == "tool_execution_start" and event["toolName"] == "read":
                calls[event["toolCallId"]] = event["args"]
            if (event["type"] != "tool_execution_end" or event.get("isError") is not False or
                    event["toolCallId"] not in calls):
                continue
            params = calls[event["toolCallId"]]
            body = "\n".join(part.get("text", "") for part in event["result"]["content"])
            body = re.split(r"\n\n\[(?:\d+ more lines|Showing lines)", body)[0]
            start = params.get("offset", 1)
            for number in range(start, start + len(body.splitlines())):
                yield params["path"], number
        else:
            if event["type"] == "tool_call" and event["tool"] == "read":
                calls[event["callId"]] = event["input"]
            if (event["type"] != "tool_result" or event["status"] != "completed" or
                    event["callId"] not in calls):
                continue
            for number in re.findall(r"^(\d+): ", event["result"], re.MULTILINE):
                yield calls[event["callId"]]["file_path"], int(number)


def measure(directory):
    runs = directory / "runs"
    audit = json.loads((runs / "audit.json").read_bytes())
    assert digest(runs / "events.json") == audit["events"]
    events = json.loads((runs / "events.json").read_bytes())
    references = {row["instance_id"]: changed_lines(row["patch"]) for row in dataset()}
    totals = {}
    for event in events:
        log = runs / (event["key"] + ".jsonl")
        assert digest(log) == event["transcript"]
        target = references[event["id"]]
        assert target
        observed = set(read_lines(log, event["arm"].startswith("pi-")))
        counts = totals.setdefault(event["arm"], {"tasks": 0, "file": 0, "range": 0})
        counts["tasks"] += 1
        counts["file"] += bool({path for path, _ in target} & {path for path, _ in observed})
        counts["range"] += bool(target & observed)
    return totals


if __name__ == "__main__":
    for folder in sys.argv[1:]:
        print(folder, measure(Path(folder)))
