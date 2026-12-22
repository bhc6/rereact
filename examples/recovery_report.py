"""Check the blind replays and export only aggregate measures and binary verdicts."""

import argparse
import hashlib
import json
import re
import statistics
from collections import Counter
from pathlib import Path

from examples.runtime_metrics import compare, unique_fields
from examples.runtime_report import bfcl, longbench
from examples.score_review import MODES


def read_run(directory, count):
    audit = json.loads((directory / "audit.json").read_bytes(), object_pairs_hook=unique_fields)
    raw = (directory / "events.jsonl").read_bytes()
    records = [json.loads(line, object_pairs_hook=unique_fields) for line in raw.splitlines()]
    if (len(records) != count or audit["verified"] != count or not raw.endswith(b"\n")
            or audit["events"] != hashlib.sha256(raw).hexdigest()):
        raise ValueError("Run audit mismatch")
    return audit, records


def evidence(directory, kind):
    modes = MODES[kind]
    audit, events = read_run(directory, 63 * len(modes))
    report = json.loads((directory / "summary.json").read_bytes(), object_pairs_hook=unique_fields)
    if (report["audit"] != audit or report["n"] != 63 or report["scores"]["off"]["original_choices_reproduced"] != 63
            or set(report["scores"]) != set(modes)):
        raise ValueError("Review audit mismatch")
    scores = {}
    for mode in modes:
        row = report["scores"][mode]
        bits = row["verdicts"]
        if len(bits) != 63 or set(bits) - {"0", "1"} or bits.count("1") != row["correct"]:
            raise ValueError("Invalid outcomes")
        scores[mode] = [bit == "1" for bit in bits]
        if mode != "off" and compare(list(zip(scores[mode], scores["off"], strict=True))) != row["vs_off"]:
            raise ValueError("Invalid paired score")
    if kind == "review":
        classification = {"zero": 0, "valid": 0, "invalid": 0, "length": 0}
        for event in events:
            for call in event["calls"][:-1]:
                output = call["text"].strip()
                if call["status"] == "length":
                    classification["length"] += 1
                elif output == "0":
                    classification["zero"] += 1
                elif output in set("123456"):
                    classification["valid"] += 1
                else:
                    classification["invalid"] += 1
        report["review_outputs"] = classification
    return report


COMPLETION = ["off", "targeted", "format", "auto"]
WEIGHTS = "9465e63a22add5354d9bb4b99e90117043c7124007664907259bd16d043bb031"


def tools(directory, suite=None):
    modes = COMPLETION if suite else ["off", "auto"]
    audit, events = read_run(directory, 32 * len(modes))
    if suite and (audit.get("modes") != modes or audit.get("suite") != suite or audit.get("weights") != WEIGHTS):
        raise ValueError("Invalid completion protocol")
    raw = (directory / "fixtures.json").read_bytes()
    tasks = json.loads(raw, object_pairs_hook=unique_fields)
    if (hashlib.sha256(raw).hexdigest() != audit["fixtures"] or len(tasks) != 32
            or len({task["value"] for task in tasks}) != len(tasks)):
        raise ValueError("Changed or repeated fixture")
    groups = {mode: [] for mode in modes}
    metrics = ("strict", "contains", "observed") if suite else ("strict", "contains")
    for position, record in enumerate(events):
        index = position // len(modes)
        mode = modes[(position + index // 4) % len(modes)]
        if record["index"] != index or record["mode"] != mode:
            raise ValueError("Unexpected paired order")
        calls = record["calls"]
        steps = record["steps"]
        if (not 1 <= len(steps) <= 5 or sum(step["calls"] for step in steps) != len(calls)
                or any(type(step["calls"]) is not int or not 1 <= step["calls"] <= (1 if mode == "off" else 2)
                       or any(tool not in ("read", "grep", "glob") for tool in step["actions"]) for step in steps)
                or any(type(call[key]) is not int or call[key] < 0 for call in calls for key in ("ms", "tokens"))):
            raise ValueError("Invalid inference budget")
        first = events[index * len(modes)]
        if calls[0]["request"] != first["calls"][0]["request"]:
            raise ValueError("Mismatched first prompt")
        value = tasks[index]["value"]
        answer = (record.get("answer") or "").strip()
        if suite and (record.get("recovery") != mode or type(record.get("observed")) is not bool
                      or (value in answer and not record["observed"])):
            raise ValueError("Unverified recovery or evidence")
        groups[mode].append({
            "kind": tasks[index]["kind"], "strict": answer == value, "contains": value in answer,
            "observed": record.get("observed"),
            "calls": len(calls), "ms": sum(call["ms"] for call in calls),
            "tools": sum(len(step["actions"]) for step in steps if len(step["actions"]) <= 4),
            "extra": len(calls) - len(steps), "tokens": sum(call["tokens"] for call in calls),
            "accepted": sum(step["calls"] > 1 and bool(step["actions"]) for step in steps),
        })
    report = {"audit": audit, "n": len(tasks), "scores": {}}
    for mode, items in groups.items():
        scores = {key: sum(item[key] for item in items)
                  for key in (*metrics, "calls", "extra", "tokens", "accepted", "tools")}
        scores["median_ms"] = statistics.median(item["ms"] for item in items)
        scores["groups"] = {}
        for kind in ("missing", "repeat", "empty", "resolved"):
            subset = [item for item in items if item["kind"] == kind]
            if len(subset) != 8:
                raise ValueError("Invalid stratum")
            scores["groups"][kind] = {key: sum(item[key] for item in subset) for key in metrics}
        for metric in metrics:
            scores[metric + "_verdicts"] = "".join(str(int(item[metric])) for item in items)
            scores[metric + "_rate"] = sum(item[metric] for item in items) / len(items)
        for base in modes[:modes.index(mode)]:
            scores["vs_" + base] = {
                metric: compare([(first[metric], second[metric])
                                 for first, second in zip(items, groups[base], strict=True)])
                for metric in metrics
            }
        report["scores"][mode] = scores
    return report


def host(directory, extension, *, development=False):
    modes = ("native", "auto") if development else ("native", "control", "auto")
    audit, events = read_run(directory, 12 * len(modes))
    raw = (directory / "fixtures.json").read_bytes()
    tasks = json.loads(raw, object_pairs_hook=unique_fields)
    if (audit["weights"] != WEIGHTS or audit["fixtures"] != hashlib.sha256(raw).hexdigest()
            or len(tasks) != 12 or len({task["value"] for task in tasks}) != 12):
        raise ValueError("Host fixture mismatch")
    arms = {mode: [] for mode in modes}
    sessions = set()
    for position, entry in enumerate(events):
        index = position // len(modes)
        task = tasks[index]
        shift = index + index // (2 if development else 6)
        mode = modes[(position + shift) % len(modes)]
        expected = "Qwen3-0.6B-Q8_0" if mode == "native" else "rereact"
        if (entry["index"] != index or entry["strategy"] != mode
                or (not development and entry.get("refocus") is not (mode != "control"))
                or not entry["requests"] or type(entry["ms"]) is not int or entry["ms"] < 0
                or any(request["model"] != expected for request in entry["requests"])):
            raise ValueError("Incorrect host or order")
        value = task["value"]
        if (not re.fullmatch("[0-9a-f]{12}", value) or value in task["goal"] or value in task["path"]
                or not re.fullmatch(r"src/[0-9a-f]{12}\." + extension, task["path"])):
            raise ValueError("Invalid host target")
        symbol = task["symbol"]
        source = {"js": f'export const {symbol} = "{value}"\n', "py": f'{symbol} = "{value}"\n',
                  "ts": f"const {symbol} = '{value}';\n"}[extension]
        if (directory / f"repo-{index}" / task["path"]).read_bytes() != source.encode():
            raise ValueError("Workspace changed")
        stream = (directory / f"{mode}-{index}" / "transcript.jsonl").read_bytes()
        if entry["transcript"] != hashlib.sha256(stream).hexdigest():
            raise ValueError("Host transcript mismatch")
        records = [json.loads(line, object_pairs_hook=unique_fields) for line in stream.split(b"\n")[:-1]]
        calls = {row["callId"]: row["tool"] for row in records if row["type"] == "tool_call"}
        if list(calls.values()) != entry["tools"]:
            raise ValueError("Unpaired tool history")
        session = [row["sessionId"] for row in records if row["type"] == "session"]
        if len(session) != 1 or session[0] in sessions:
            raise ValueError("Incorrect session isolation")
        sessions.add(session[0])
        finals = [row for row in records if row["type"] == "final"]
        completed = (not entry["timeout"] and entry["code"] == 0 and entry.get("status") == "completed"
                     and len(finals) == 1 and finals[0]["reason"]["kind"] == "completed")
        answer = finals[0]["text"].strip() if completed else ""
        before_final = records[:records.index(finals[0])] if finals else records
        observed = any(row["type"] == "tool_result" and row["status"] == "completed"
                       and calls[row["callId"]] in {"read", "grep"} and source.strip() in row["result"]
                       for row in before_final)
        if value in answer and not observed:
            raise ValueError("Answer without a matching inspection")
        steps = [row for row in records if row.get("phase") == "step_end"]
        arms[mode].append({
            "strict": answer == value, "contains": value in answer, "observed": observed,
            "completed": completed, "timeout": entry["timeout"], "ms": entry["ms"],
            "tools": entry["tools"], "requests": len(entry["requests"]),
            "tokens": sum(step.get("usage", {}).get("totalTokens", 0) for step in steps),
            "unmetered_steps": sum("totalTokens" not in step.get("usage", {}) for step in steps),
        })
    scores = {}
    metrics = ("strict", "contains", "observed")
    for mode, items in arms.items():
        scores[mode] = {name: sum(item[name] for item in items)
                        for name in (*metrics, "completed", "timeout", "tokens", "unmetered_steps", "requests")}
        scores[mode]["tools"] = dict(Counter(tool for item in items for tool in item["tools"]))
        scores[mode]["median_ms"] = statistics.median(item["ms"] for item in items)
        for metric in metrics:
            scores[mode][metric + "_verdicts"] = "".join(str(int(item[metric])) for item in items)
    paired = {
        base: {metric: compare([(auto[metric], other[metric])
                                for auto, other in zip(arms["auto"], arms[base], strict=True)])
               for metric in metrics} for base in modes[:-1]
    }
    return {"n": 12, "audit": audit, "scores": scores, "auto_vs": paired}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--development", action="store_true", help="Include archived runs of superseded builds")
    args = parser.parse_args()
    trials = {kind: evidence(args.root / f"rr-{kind}-63", kind) for kind in MODES}
    if len({row["audit"]["source"] for row in trials.values()}) > 1:
        raise ValueError("Different source trees")
    confirmation, rows = longbench(args.root / "rr-lbv2-confirmation", 24, ("none", "ends", "rereact", "sources"))
    if (confirmation["audit"]["manifest"] != "d98fc51749fb3794f0aa242a9c53c97637645c3db1f0f5bcff8ab2cd44964bff"
            or confirmation["excluded"] or confirmation["paired_vs_rereact"] != compare([
                (row["sources"]["correct"], row["rereact"]["correct"]) for row in rows
            ])):
        raise ValueError("Confirmation score mismatch")
    report = {"schema": 2, "model": "Qwen3-0.6B-Q8_0", "frozen_short": trials,
              "medium_confirmation": confirmation,
              "bfcl_retest": bfcl(args.root / "rr-bfcl-retest"),
              "host": {"confirmation": host(args.root / "rr-host-confirm-12", "ts"),
                       "repeat": host(args.root / "rr-host-recheck-12", "py")},
              "completion": {suite: tools(args.root / f"rr-verified-{suite}", suite)
                             for suite in ("english", "chinese", "novel")},
              "tool_fixtures": {kind: tools(args.root / f"rr-{kind}-32")
                                for kind in ("recovery", "targeted", "transfer")}}
    if args.development:
        report["host_development"] = {
            name: host(args.root / f"rr-host-{path}12", extension, development=True)
            for name, path, extension in (("original", "", "js"), ("focused", "focused-", "js"),
                                          ("unknown_hint", "transfer-", "py"))
        }
    args.output.write_bytes((json.dumps(report, indent=2, sort_keys=True) + "\n").encode())


if __name__ == "__main__":
    main()
