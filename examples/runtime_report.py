"""Export scores, integrity commitments and binary verdicts without prompts or answer keys."""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from examples.runtime_longbench import DATA, NO_CONTEXT, TEMPLATE, audited_events
from examples.runtime_metrics import compare, read_events
from examples.score_bfcl import BLIND, INPUTS, REFERENCES, checked


def longbench(directory, count, arms):
    report = json.loads((directory / "summary.json").read_bytes())
    plan = json.loads((directory / "manifest.json").read_bytes())
    audit, _ = audited_events(directory, plan)
    trials = report.pop("trials")
    if (report["audit"] != audit or len(trials) != count
            or [trial["id"] for trial in trials] != plan["ids"]):
        raise ValueError("LongBench audit mismatch")
    for arm in arms:
        outcomes = [trial[arm]["correct"] for trial in trials]
        if sum(outcomes) != report["all"][arm]["correct"]:
            raise ValueError("LongBench score mismatch")
        report.setdefault("verdicts", {})[arm] = bits(outcomes)
    report["filtered_mask"] = bits(not trial["excluded"] for trial in trials)
    report["over_window_mask"] = bits(trial["prompt_tokens"] > 32768 for trial in trials)
    if "rereact" in arms:
        report["recursive_mask"] = bits(bool(trial["rereact"]["leaves"]) for trial in trials)
    return report, trials


def bits(outcomes):
    return "".join("1" if outcome else "0" for outcome in outcomes)


def bfcl(directory):
    report = json.loads((directory / "summary.json").read_bytes())
    checked(directory / "blind.jsonl", BLIND)
    events, log = read_events(directory)
    if report["audit"]["events"] != log or len(events) != 880:
        raise ValueError("BFCL audit mismatch")
    groups = report.pop("trials")
    for category, size in (("multiple", 200), ("irrelevance", 240)):
        trials = groups[category]
        scores = report["scores"][category]
        if len(trials) != size:
            raise ValueError("Missing BFCL items")
        for name, total in scores["correct"].items():
            outcomes = [trial[name] for trial in trials]
            if sum(outcomes) != total:
                raise ValueError("BFCL score mismatch")
            scores.setdefault("verdicts", {})[name] = bits(outcomes)
        for name, total in scores["strict_completed_correct"].items():
            outcomes = [trial[name + "_strict"] for trial in trials]
            if sum(outcomes) != total:
                raise ValueError("BFCL strict score mismatch")
            scores["verdicts"][name + "_strict"] = bits(outcomes)
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    pilot, previous = longbench(args.root / "rr-lbv2-32", 32, ("full", "ends", "rereact"))
    control, additional = longbench(args.root / "rr-lbv2-control", 32, ("none",))
    short, _ = longbench(args.root / "rr-lbv2-short", 180, ("none", "ends", "rereact"))
    if [row["id"] for row in previous] != [row["id"] for row in additional]:
        raise ValueError("Mismatched pilot control")
    pilot["paired_vs_none"] = compare([(row["rereact"]["correct"], other["none"]["correct"])
                                       for row, other in zip(previous, additional, strict=True)])
    report = {
        "schema": 1,
        "model": "Qwen3-0.6B-Q8_0",
        "backend": {"engine": "node-llama-cpp@3.22.4", "gpu": "vulkan", "node": "24.22.3",
                    "context": 32768, "batch": 512, "sequences": 1, "thought_tokens": 0},
        "gguf_sha256": "9465e63a22add5354d9bb4b99e90117043c7124007664907259bd16d043bb031",
        "longbench": {"data_sha256": DATA, "zero_shot": TEMPLATE, "no_context": NO_CONTEXT,
                      "short": short, "pilot": pilot, "pilot_control": control},
        "bfcl": {"version": "2025.12.17", "inputs": INPUTS, "references": REFERENCES,
                 "snapshot": "cadd76a8dc62984e7bf15ecaf358f070bae745cc",
                 **bfcl(args.root / "rr-bfcl-fc")},
    }
    args.output.write_bytes((json.dumps(report, indent=2, sort_keys=True) + "\n").encode())


if __name__ == "__main__":
    main()
