"""Prepare blind runtime inputs or score a complete run with the LongBench v2 zero-shot parser."""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import statistics
import zlib
from collections import Counter, defaultdict
from pathlib import Path

from examples.paired_longbench import digest, holdout, select
from examples.runtime_metrics import compare, interval, read_events

TEMPLATE = "68a162252bc9ff71d5d7abca3d69bb31aac3c35f832d657a2866f2018b8a6950"
NO_CONTEXT = "125fb44183af01ffc623df19392b80a287db62af3e2a2805e5b2ff9c7b2bee30"
DATA = "15d61c22d92c96900b3c4948b6aeea218d3214b676a65df48e7b8555604c7fe2"
ARMS = ("full", "ends", "rereact")
SEED = "rr-runtime-20261221"
BANDS = ((50000, 93000, 8), (150000, 310000, 24))


def fingerprint(text):
    return hashlib.sha256(text.encode()).hexdigest()


def normalized(text):
    return fingerprint(" ".join(text.casefold().split()))


def sample(rows):
    previous = select(rows, 24) + holdout(rows, 48)
    sources = {normalized(row["context"]) for row in previous}
    questions = {normalized(row["question"]) for row in previous}
    chosen = []
    for lower, upper, size in BANDS:
        buckets = defaultdict(list)
        for row in sorted(rows, key=lambda row: digest([SEED, row["_id"]])):
            if not lower <= len(row["context"]) < upper:
                continue
            source, question = normalized(row["context"]), normalized(row["question"])
            if source in sources or question in questions:
                continue
            sources.add(source)
            questions.add(question)
            buckets[row["domain"]].append(row)
        selected = []
        while len(selected) < size:
            if not any(buckets.values()):
                raise ValueError("Too few eligible prompts")
            for domain in sorted(buckets):
                if buckets[domain] and len(selected) < size:
                    selected.append(buckets[domain].pop(0))
        chosen.extend(selected)
    return sorted(chosen, key=lambda row: digest([row["_id"], SEED]))


def render(template, row):
    text = template.replace("$DOC$", row["context"].strip()).replace("$Q$", row["question"].strip())
    for letter in "ABCD":
        text = text.replace(f"$C_{letter}$", row[f"choice_{letter}"].strip())
    return text


def prediction(text):
    plain = text.replace("*", "")
    match = re.search(r"The correct answer is \(([A-D])\)", plain) or re.search(
        r"The correct answer is ([A-D])", plain
    )
    return match[1] if match else None


def inputs(rows, template, control=None, split="pilot"):
    prompts = [render(template, row) for row in rows]
    ids = [fingerprint(prompt) for prompt in prompts]
    if len(set(ids)) != len(ids):
        raise ValueError("Duplicate prompt")
    plan = {"seed": SEED, "template": TEMPLATE, "bands": list(map(list, BANDS)), "ids": ids}
    files = dict(zip(ids, prompts, strict=True))
    if split != "pilot":
        controls = [render(control, row) for row in rows]
        keys = [fingerprint(prompt) for prompt in controls]
        plan.update(split=split, control=NO_CONTEXT, controls=keys)
        if split == "short":
            del plan["bands"]
            plan.update(temperature=0.1, sampling_seed=42, max_tokens=128, ends_limit=32256,
                        arms=["none", "ends", "rereact"], primary="rereact-vs-ends")
        else:
            plan.update(temperature=0, max_tokens=128, arms=["none"])
            files.clear()
        files.update(zip(keys, controls, strict=True))
    return plan, files


def shingles(text):
    words = text.casefold().split()
    samples = set()
    for index in range(len(words) - 11):
        phrase = " ".join(words[index:index + 12])
        if zlib.crc32(phrase.encode()) % 64 == 0:
            samples.add(phrase)
    return samples


def overlap_flags(rows, previous):
    questions, sources, sketches = set(), set(), []
    reasons = []
    for index, row in enumerate([*previous, *rows]):
        source = normalized(row["context"])
        question = normalized(row["question"])
        sketch = shingles(row["context"])
        if index >= len(previous):
            if question in questions:
                reasons.append("question")
            elif source in sources:
                reasons.append("source")
            elif any(
                len(sketch & other) >= 0.8 * min(len(sketch), len(other))
                for other in sketches if min(len(sketch), len(other)) >= 32
            ):
                reasons.append("similar_source")
            else:
                reasons.append(None)
        questions.add(question)
        sources.add(source)
        sketches.append(sketch)
    return reasons


def confirmation(data):
    previous = select(data, 24) + holdout(data, 48) + sample(data)
    previous.extend(row for row in data if row["length"] == "short")
    pool = sorted((row for row in data if row["length"] == "medium" and 150000 <= len(row["context"]) < 380000),
                  key=lambda row: digest(["source-confirmation-1", row["_id"]]))
    excluded = overlap_flags(pool, previous)
    eligible = [row for row, reason in zip(pool, excluded, strict=True) if not reason]
    if not eligible:
        raise ValueError("Empty confirmation set")
    return eligible[:24], previous


def summarize(trials, arms):
    result = {"n": len(trials)}
    for arm in arms:
        runs = [trial[arm] for trial in trials]
        completed = [run for run in runs if run["status"] == "stop"]
        correct = sum(run["correct"] for run in runs)
        result[arm] = {
            "correct": correct,
            "wilson95": interval(correct, len(runs)),
            "parsed": sum(run["parsed"] for run in runs),
            "status": dict(Counter(run["status"] for run in runs)),
            "completed_median_ms": statistics.median(run["ms"] for run in completed) if completed else None,
            "elapsed_ms": sum(run["ms"] for run in runs),
            "reported_tokens": sum(run["tokens"] or 0 for run in runs),
            "missing_usage": sum(run["tokens"] is None for run in runs),
            "trace_verified": sum(bool(run["leaves"]) for run in runs),
            "leaves": sum(run["leaves"] for run in runs),
            "intermediate_merges": sum(run["merges"] for run in runs),
        }
    for baseline in ("ends", "none"):
        if baseline in arms and "rereact" in arms:
            result["paired_vs_" + baseline] = compare([
                (trial["rereact"]["correct"], trial[baseline]["correct"]) for trial in trials
            ])
    return result


def score(rows, plan, records, exclusions=None):
    arms = tuple(plan.get("arms", ARMS))
    if len(records) != len(rows) * len(arms):
        raise ValueError("Incomplete run")
    trials = []
    for index, (row, item) in enumerate(zip(rows, plan["ids"], strict=True)):
        batch = records[index * len(arms):(index + 1) * len(arms)]
        offset = index % len(arms)
        if tuple(entry["arm"] for entry in batch) != arms[offset:] + arms[:offset]:
            raise ValueError("Missing, duplicate or misordered arm")
        trial = {"id": item, "domain": row["domain"], "prompt_tokens": batch[0]["promptTokens"],
                 "excluded": exclusions[index] if exclusions else None}
        for entry in batch:
            if entry["id"] != item or entry["promptTokens"] != trial["prompt_tokens"]:
                raise ValueError("Prompt mismatch")
            if entry["arm"] == "none" and entry["input"] != plan["controls"][index]:
                raise ValueError("Invalid no-context input")
            if row["answer"] not in ("A", "B", "C", "D"):
                raise ValueError("Invalid label")
            completed = entry["status"] in {"stop", "length"}
            if not completed and entry["response"]:
                raise ValueError("Unexpected response for failed request")
            guess = prediction(entry["response"]) if completed else None
            trial[entry["arm"]] = {
                "correct": guess == row["answer"], "parsed": guess is not None, "status": entry["status"],
                "tokens": entry.get("usage", {}).get("total_tokens"), "ms": entry["ms"],
                "leaves": entry["leaves"], "merges": entry["merges"],
            }
        trials.append(trial)
    report = {"manifest": digest(plan), "n": len(trials),
              "domains": dict(Counter(row["domain"] for row in rows)),
              "all": summarize(trials, arms), "trials": trials}
    if "rereact" in arms:
        large = [trial for trial in trials if trial["prompt_tokens"] > 32768]
        report["over_window"] = summarize(large, arms)
        report["recursive"] = summarize([trial for trial in trials if trial["rereact"]["leaves"]], arms)
        if exclusions:
            report["excluded"] = dict(Counter(reason for reason in exclusions if reason))
            report["filtered"] = summarize([trial for trial in trials if not trial["excluded"]], arms)
            report["filtered_over_window"] = summarize([trial for trial in large if not trial["excluded"]], arms)
    return report


def audited_events(directory, plan):
    audit = json.loads((directory / "audit.json").read_bytes())
    records, checksum = read_events(directory)
    if (checksum != audit["events"] or audit["manifest"] != fingerprint(json.dumps(plan))
            or (plan.get("split") and audit["requests"] != len(records))
            or audit["traces"] != sum(bool(row.get("trace")) for row in records)
            or audit["leaves"] != sum(row["leaves"] for row in records)
            or audit["merges"] != sum(row["merges"] for row in records)):
        raise ValueError("Audit does not match raw trials")
    trace_hashes = []
    for row in records:
        if row.get("trace"):
            suffix = ".sources.trace.json" if row.get("arm") == "sources" else ".trace.json"
            source = (directory / (row["id"] + suffix)).read_bytes()
            trace_hashes.append(hashlib.sha256(source).hexdigest())
    if fingerprint("".join(trace_hashes)) != audit["trace_digest"]:
        raise ValueError("Trace changed after replay")
    return audit, records


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stage", choices=["prepare", "score"])
    parser.add_argument("data", type=Path)
    parser.add_argument("template", type=Path)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--split", choices=["pilot", "control", "short", "confirmation"], default="pilot")
    parser.add_argument("--control", type=Path)
    args = parser.parse_args()
    template = args.template.read_text(encoding="utf8")
    if fingerprint(template) != TEMPLATE:
        raise ValueError("Unexpected zero-shot template")
    control = None
    if args.split != "pilot" and (
        not args.control or fingerprint(control := args.control.read_text(encoding="utf8")) != NO_CONTEXT
    ):
        raise ValueError("Unexpected no-context template")
    with args.data.open("rb") as stream:
        checksum = hashlib.sha256()
        for part in iter(lambda: stream.read(1024 * 1024), b""):
            checksum.update(part)
        if checksum.hexdigest() != DATA:
            raise ValueError("Unexpected LongBench v2 dataset")
        stream.seek(0)
        data = json.load(stream)
    if len(data) != 503 or len({row["_id"] for row in data}) != 503:
        raise ValueError("Invalid LongBench v2 records")
    if args.split == "confirmation":
        rows, previous = confirmation(data)
    elif args.split == "short":
        rows = sorted((row for row in data if row["length"] == "short"),
                      key=lambda row: digest([row["_id"], SEED]))
        if len(rows) != 180:
            raise ValueError("Missing Short items")
    else:
        rows = sample(data)
    plan, prompts = inputs(rows, template, control, "short" if args.split == "confirmation" else args.split)
    if args.split == "confirmation":
        plan.update(split=args.split, seed="source-confirmation-1", primary="sources-vs-rereact",
                    arms=["none", "ends", "rereact", "sources"], review="more-sources",
                    bounds=[150000, 380000], limit=24)
    directory = args.directory
    manifest = directory / "manifest.json"
    if args.stage == "prepare":
        directory.mkdir(parents=True, exist_ok=False)
        for item, prompt in prompts.items():
            (directory / f"{item}.txt").write_bytes(prompt.encode())
        manifest.write_text(json.dumps(plan), encoding="utf8")
        print(digest(plan), fingerprint(manifest.read_text(encoding="utf8")), len(rows))
        return
    if json.loads(manifest.read_text(encoding="utf8")) != plan:
        raise ValueError("Manifest changed")
    for item, prompt in prompts.items():
        if (directory / f"{item}.txt").read_bytes() != prompt.encode():
            raise ValueError("Blind prompt changed")
    audit, records = audited_events(directory, plan)
    if args.split != "confirmation":
        previous = select(data, 24) + holdout(data, 48)
    if args.split == "short":
        previous.extend(sample(data))
    report = score(rows, plan, records, overlap_flags(rows, previous))
    if args.split == "confirmation":
        if report["excluded"]:
            raise ValueError("Confirmation overlap")
        report["paired_vs_rereact"] = compare([(trial["sources"]["correct"], trial["rereact"]["correct"])
                                               for trial in report["trials"]])
    report["audit"] = audit
    (directory / "summary.json").write_text(json.dumps(report, indent=2), encoding="utf8")
    print(json.dumps({key: value for key, value in report.items() if key != "trials"}, indent=2))


if __name__ == "__main__":
    main()
