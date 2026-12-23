"""Offline BFCL V4 scorer. Refuse a reference run that disagrees with any public verdict."""

from __future__ import annotations

import argparse
import hashlib
import json
import statistics
import sys
from collections import Counter
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from examples.runtime_metrics import compare, interval, read_events

MODEL = "qwen3-0.6b-FC"
ARMS = ("rereact-local", "rereact")
BLIND = "d22c259c2c621f74021692df02df4d3bd0dd622dd43b1f7373ac40bfe5e4485a"
INPUTS = {
    "multiple": "aef168155ebd74b7ac2401198b201343bc7d16d7a3d7e0d4e6d8ee82c6969b2a",
    "irrelevance": "2b6ed4c2e992cdcf5f1678a701851f944bef7550ee026ed1ddb89efed5be01a6",
}
REFERENCES = {
    "multiple": ("3e2abaa55d1a49206941598c54f321a3b390c097c0970c2e40e121949a20e2a4",
                 "6c7847cb19ca95f7d7e4f2a0b8b7f15c62d0ea2a774fdace8a5a71c8560dc319"),
    "irrelevance": ("529db902c389578cdd58e67b20fabcefe61afc10b595057f85916eba3b5c2de3",
                    "237ffa4963c41d53f360748ad7b28e33d4c131147edb0e8e4499d9fdd952d074"),
}


def key(identifier):
    return hashlib.sha256(("rr-bfcl-20261221:" + identifier).encode()).hexdigest()


def checked(path, expected):
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != expected:
        raise ValueError(f"File mismatch: {path.name}")
    return data


def rows(path, expected):
    return [json.loads(line) for line in checked(path, expected).splitlines()]


def load_checker(directory):
    package = directory / "bfcl_eval"
    checked(package / "eval_checker/eval_runner.py",
            "b1033684908819ccb312d4d0e2c563359d69247412f00206013b2292b0e3ce81")
    checked(package / "utils.py",
            "3703b9bb63f83581c60b8e0b82aac74c360c9ca781e99e7d4eb28b0cce2285dd")
    checked(package / "eval_checker/ast_eval/ast_checker.py",
            "2aae7a68461a8f76c0be3894c8901b66b56967a1989d3ab066051e3fb97f1538")
    checked(package / "constants/model_config.py",
            "08f9a3dd16a6c8e9f6aec47d6f4ee19e062642c7fe74af71ea9032ba9af4354b")
    sys.path.insert(0, str(directory.resolve()))
    catalog = SimpleNamespace(MODEL_CONFIG_MAPPING={MODEL: SimpleNamespace(underscore_to_dot=True)})
    try:
        with patch.dict(sys.modules, {"bfcl_eval.constants.model_config": catalog}):
            from bfcl_eval.constants.enums import Language
            from bfcl_eval.eval_checker.ast_eval.ast_checker import ast_checker

            if Path(sys.modules[ast_checker.__module__].__file__).resolve() != (
                package / "eval_checker/ast_eval/ast_checker.py"
            ).resolve():
                raise ValueError("Unexpected checker module")
    finally:
        sys.path.pop(0)
    return lambda functions, calls, truth: ast_checker(
        functions, calls, truth, Language.PYTHON, "multiple", MODEL
    )["valid"]


def public_data(folder, category):
    result_hash, score_hash = REFERENCES[category]
    raw = rows(folder / f"BFCL_v4_{category}_result.json", result_hash)
    summary, *failed = rows(folder / f"BFCL_v4_{category}_score.json", score_hash)
    wrong = {row["id"] for row in failed}
    identifiers = {row["id"] for row in raw}
    if (len(wrong) + summary["correct_count"] != len(raw) or len(raw) != summary["total_count"]
            or len(wrong) != len(failed) or len(identifiers) != len(raw) or not wrong <= identifiers):
        raise ValueError("Reference count mismatch")
    return {row["id"]: (row["result"], row["id"] not in wrong) for row in raw}


def decode(outputs):
    if not isinstance(outputs, list):
        return []
    decoded = [{name: json.loads(params) if isinstance(params, str) else params
                for name, params in output.items()} for output in outputs]
    if any(len(call) != 1 or not isinstance(next(iter(call.values())), dict) for call in decoded):
        raise ValueError("Unexpected call format")
    return decoded


def request_digest(prompt, arm):
    body = {"model": arm, "messages": prompt["messages"], "tools": prompt["tools"],
            "max_tokens": 192, "temperature": 0, "rereact_trace": True}
    return hashlib.sha256(json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def reference(wheel, public):
    root = wheel / "bfcl_eval/data"
    check = load_checker(wheel)
    answers = rows(root / "possible_answer/BFCL_v4_multiple.json",
                   "244e00ce9395df948bcafc7bee64e8f9c87ef70887587d83cae45b13699f3047")
    truth = {row["id"]: row["ground_truth"] for row in answers}
    tasks = {}
    for category, fingerprint in INPUTS.items():
        items = rows(root / f"BFCL_v4_{category}.json", fingerprint)
        labels = public_data(public, category)
        if set(labels) != {row["id"] for row in items}:
            raise ValueError("Reference IDs differ")
        for row in items:
            identifier = row["id"]
            output, expected = labels[identifier]
            calls = decode(output)
            valid = check(row["function"], calls, truth[identifier]) if category == "multiple" else not calls
            if valid != expected:
                raise ValueError(f"Official re-score differs on {identifier}")
            tasks[key(identifier)] = (category, row["function"], truth.get(identifier), expected)
    if len(tasks) != 440:
        raise ValueError("Invalid task count")
    return tasks, check


def evaluate(directory, tasks, check):
    prompts = rows(directory / "blind.jsonl", BLIND)
    events, log = read_events(directory)
    if (directory / "protocol.json").exists():
        seal = json.loads((directory / "seal.json").read_bytes())
        checked(directory / "protocol.json", seal["protocol"])
        if log != seal["events"]:
            raise ValueError("Trial changed")
    if (len(prompts) != len(tasks) or len(events) != 2 * len(tasks)
            or set(tasks) != {row["id"] for row in prompts}):
        raise ValueError("Incomplete evaluation")
    groups = {category: [] for category in INPUTS}
    for index, prompt in enumerate(prompts):
        identifier = prompt["id"]
        if set(prompt) != {"id", "messages", "tools"} or any(
            set(message) != {"role", "content"} or message["role"] != "user" for message in prompt["messages"]
        ):
            raise ValueError("Unexpected blind field")
        category, functions, truth, public = tasks[identifier]
        trial = {"id": identifier, "public": public}
        for offset, arm in enumerate(ARMS if index % 2 == 0 else reversed(ARMS)):
            event = events[index * 2 + offset]
            if (event["id"] != identifier or event["model"] != arm
                    or event["request"] != request_digest(prompt, arm)):
                raise ValueError("Mismatched pair")
            calls = decode([{call["name"]: call["arguments"]} for call in event["calls"]])
            if event["status"] in ("stop", "length", "tool_calls") and (
                bool(calls) != (event["status"] == "tool_calls")
                or (not calls and not (event.get("content") or "").strip())
            ):
                raise ValueError("Inconsistent completion")
            valid_response = event["status"] in ("tool_calls", "stop", "length")
            passed = valid_response and (check(functions, calls, truth) if category == "multiple" else not calls)
            trial[arm] = bool(passed)
            trial[arm + "_strict"] = bool(passed and event["status"] != "length")
            trial[arm + "_status"] = event["status"]
            trial[arm + "_ms"] = event["ms"]
            trial[arm + "_tokens"] = event.get("usage", {}).get("total_tokens")
        groups[category].append(trial)
    report = {}
    for category, trials in groups.items():
        report[category] = {
            "n": len(trials),
            "correct": {name: sum(item[name] for item in trials) for name in (*ARMS, "public")},
            "wilson95": {name: interval(sum(item[name] for item in trials), len(trials)) for name in (*ARMS, "public")},
            "strict_completed_correct": {name: sum(item[name + "_strict"] for item in trials) for name in ARMS},
            "strict_vs_public": compare([(item["rereact_strict"], item["public"]) for item in trials]),
            "paired": {name: compare([(item["rereact"], item[name]) for item in trials])
                       for name in ("rereact-local", "public")},
            "status": {name: dict(Counter(item[name + "_status"] for item in trials)) for name in ARMS},
            "median_ms": {name: statistics.median(item[name + "_ms"] for item in trials) for name in ARMS},
            "reported_tokens": {name: sum(item[name + "_tokens"] or 0 for item in trials) for name in ARMS},
        }
    ordered = sorted(report.values(), key=lambda result: result["paired"]["public"]["mcnemar_exact_two_sided"])
    adjusted = 0
    for index, result in enumerate(ordered):
        outcome = result["paired"]["public"]
        adjusted = max(adjusted, min(1, (len(ordered) - index) * outcome["mcnemar_exact_two_sided"]))
        outcome["holm_two_public_comparisons"] = adjusted
    return {"scores": report, "trials": groups, "audit": {
        "blind": BLIND, "events": log, "requests": len(events), "reference_verdicts": len(tasks),
        "unique_questions": len({json.dumps(row["messages"]) for row in prompts}),
        "unique_tasks": len({json.dumps([row["messages"], row["tools"]]) for row in prompts}),
        "max_prompt_tokens": max(row.get("usage", {}).get("prompt_tokens", 0) for row in events),
    }}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("wheel", type=Path)
    parser.add_argument("public", type=Path)
    parser.add_argument("directory", type=Path, nargs="?")
    args = parser.parse_args()
    tasks, check = reference(args.wheel, args.public)
    print("Public verdicts reproduced", len(tasks))
    if args.directory:
        report = evaluate(args.directory, tasks, check)
        print(json.dumps({name: value for name, value in report.items() if name != "trials"}, indent=2))
        (args.directory / "summary.json").write_text(
            json.dumps(report, indent=2), encoding="utf8"
        )


if __name__ == "__main__":
    main()
