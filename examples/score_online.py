"""Re-score a frozen online BFCL run with the same reference checker."""

import hashlib
import json
import sys
from pathlib import Path

from examples.score_bfcl import BLIND, decode, reference, rows


def evaluate(wheel, public, directory, model):
    tasks, check = reference(wheel, public)
    prompts = rows(directory / "blind.jsonl", BLIND)
    log = (directory / (model + ".jsonl")).read_bytes()
    records = [json.loads(line) for line in log.splitlines()]
    groups = {}
    for prompt, entry in zip(prompts, records, strict=True):
        body = dict(model=model, messages=prompt["messages"], tools=prompt["tools"],
                    max_tokens=192, temperature=0, enable_thinking=False)
        data = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode()
        if entry["id"] != prompt["id"] or entry["request"] != hashlib.sha256(data).hexdigest():
            raise ValueError("Request mismatch")
        category, functions, truth, published = tasks[entry["id"]]
        stats = groups.setdefault(category, dict(n=0, errors=0, passed=0, strict=0, public=0,
                                                 tokens=0, ms=0, truncated=0, incorrect_calls=0))
        stats["n"] += 1
        stats["public"] += published
        stats["tokens"] += entry.get("tokens", 0)
        stats["ms"] += entry["ms"]
        stats["truncated"] += entry["status"] == "length"
        if entry["status"] not in ("stop", "length", "tool_calls") or entry.get("served") != model:
            stats["errors"] += 1
            continue
        try:
            calls = decode([{item["name"]: item["arguments"]} for item in entry["calls"]])
            valid = bool(calls) == (entry["status"] == "tool_calls") and (bool(calls) or entry["text"])
            passed = valid and (check(functions, calls, truth) if category == "multiple" else not calls)
        except (KeyError, TypeError, ValueError):
            passed = False
        stats["passed"] += int(passed)
        stats["strict"] += int(passed and entry["status"] != "length")
        stats["incorrect_calls"] += int(bool(entry.get("calls")) and not passed)
    return dict(model=model, blind=BLIND, events=hashlib.sha256(log).hexdigest(), scores=groups)


if __name__ == "__main__":
    report = evaluate(*map(Path, sys.argv[1:4]), sys.argv[4])
    print(json.dumps(report, indent=2))
    with (Path(sys.argv[3]) / (sys.argv[4] + ".summary.json")).open("x", encoding="utf8") as output:
        json.dump(report, output, indent=2)
