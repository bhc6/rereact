"""Score the fixed LongBench v2 Short source-review ablation after blind inference."""

import argparse
import hashlib
import json
import statistics
from pathlib import Path

from examples.runtime_longbench import DATA, TEMPLATE, fingerprint, prediction, render
from examples.runtime_metrics import compare, interval, unique_fields

MODES = {"review": ("off", "auto", "more"), "depth": ("off", "deeper"),
         "sources": ("off", "sources", "more-sources")}


def evaluate(records, labels, previous, experiment="review"):
    modes = MODES[experiment]
    width = len(modes)
    if len(records) != width * 63 or len(previous) != 63:
        raise ValueError("Expected 63 complete groups")
    scores = {}
    outcomes = {}
    baseline_guesses = []
    for index, identifier in enumerate(previous):
        offset = index % width
        group = records[width * index:width * (index + 1)]
        for mode, event in zip(modes[offset:] + modes[:offset], group, strict=True):
            if (event["mode"] != mode or event["id"] != identifier
                    or len(event["calls"]) != event["reviews"] + 1
                    or (mode == "off" and (event["passages"] or event["reviews"]))
                    or (experiment == "sources" and event["reviews"])):
                raise ValueError("Unexpected trial order or budget")
            for call in event["calls"]:
                usage = call["usage"]
                if (any(type(usage[key]) is not int or usage[key] < 0
                        for key in ("total_tokens", "prompt_tokens", "completion_tokens"))
                        or usage["total_tokens"] != usage["prompt_tokens"] + usage["completion_tokens"]
                        or type(call["ms"]) is not int or call["ms"] < 0):
                    raise ValueError("Invalid usage")
    for mode in modes:
        items = [row for row in records if row["mode"] == mode]
        guesses = [prediction(row["calls"][-1]["text"]) for row in items]
        correct = [guess == labels[item["id"]] for guess, item in zip(guesses, items, strict=True)]
        outcomes[mode] = correct
        scores[mode] = {
            "correct": sum(correct), "parsed": sum(bool(guess) for guess in guesses),
            "wilson95": interval(sum(correct), len(items)),
            "calls": sum(len(row["calls"]) for row in items),
            "reviews": sum(row["reviews"] for row in items),
            "passages": sum(row["passages"] for row in items),
            "with_passages": sum(row["passages"] > 0 for row in items),
            "reported_tokens": sum(call["usage"]["total_tokens"] for row in items for call in row["calls"]),
            "median_ms": statistics.median(sum(call["ms"] for call in row["calls"]) for row in items),
            "verdicts": "".join("1" if value else "0" for value in correct),
        }
        if experiment == "depth":
            scores[mode].update(leaves=sum(row["leaves"] for row in items),
                                quotes=sum(row["quotes"] for row in items))
        if mode == "off":
            baseline_guesses = guesses
            scores[mode]["original_choices_reproduced"] = sum(
                guess == previous[item["id"]] for guess, item in zip(guesses, items, strict=True)
            )
        else:
            scores[mode]["vs_off"] = compare(list(zip(correct, outcomes["off"], strict=True)))
            scores[mode]["changed_choices"] = sum(
                guess != baseline for guess, baseline in zip(guesses, baseline_guesses, strict=True)
            )
    if width == 3:
        scores[modes[2]]["vs_" + modes[1]] = compare(list(zip(outcomes[modes[2]], outcomes[modes[1]], strict=True)))
    return scores


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for argument in ("data", "template", "source", "output"):
        parser.add_argument(argument, type=Path)
    parser.add_argument("--experiment", choices=MODES, default="review")
    args = parser.parse_args()
    audit = json.loads((args.output / "audit.json").read_bytes())
    raw = (args.output / "events.jsonl").read_bytes()
    if (audit["events"] != hashlib.sha256(raw).hexdigest() or audit["verified"] != 63 * len(MODES[args.experiment])
            or audit["source"] != "c5d9180654d543c40a1e8e8dad854d39486239540fda01a0fb9281e8c970138f"):
        raise ValueError("Replay mismatch")
    original = (args.source / "events.jsonl").read_bytes()
    if hashlib.sha256(original).hexdigest() != "84a6ad43ea71fb51d211b8bdbc1fb58d81caaa75126fbeedd0579ff59e2070cf":
        raise ValueError("Unexpected reference")
    previous = {row["id"]: prediction(row["response"]) for row in map(json.loads, original.splitlines())
                if row.get("trace")}
    data = args.data.read_bytes()
    template = args.template.read_text(encoding="utf8")
    if hashlib.sha256(data).hexdigest() != DATA or fingerprint(template) != TEMPLATE:
        raise ValueError("Input version mismatch")
    labels = {fingerprint(render(template, row)): row["answer"] for row in json.loads(data)
              if row["length"] == "short"}
    events = [json.loads(line, object_pairs_hook=unique_fields) for line in raw.splitlines()]
    scores = evaluate(events, labels, previous, args.experiment)
    report = {"n": len(previous), "scores": scores, "audit": audit}
    (args.output / "summary.json").write_bytes((json.dumps(report, indent=2) + "\n").encode())
    print(json.dumps(scores))


if __name__ == "__main__":
    main()
