"""Summarize official verdicts without feeding them into the public selector."""
import argparse
import json
from collections import Counter
from pathlib import Path

from examples.reach_score import classify
from examples.span_audit import audit
from examples.span_edit import check, read


def choose(rows, decisions):
    ordered = sorted(rows, key=lambda row: row["sample"])
    for wanted in ("prefer", "neutral"):
        for row in ordered:
            if decisions[row["tree"]]["decision"] == wanted:
                return row["tree"]
    return None


def report(folder):
    audit(folder)
    tasks = {t["id"]: t for t in read(folder, "tasks.json")}
    rows = list(map(json.loads, (folder / "samples.jsonl").read_bytes().splitlines()))
    classify(rows, tasks)
    score = read(folder, "score.json")
    hashes = read(folder, "public.seal.json")
    decisions = Counter()
    changes = Counter()
    seconds = 0
    for identifier in score["valid"]:
        check(folder / "public" / (identifier + ".json"), hashes[identifier + ".json"])
        public = read(folder / "public", identifier + ".json")
        seconds += public["seconds"]
        decisions.update(row["decision"] for row in public["candidates"].values())
        for arm in score["arms"]:
            pool = [r for r in rows if r["id"] == identifier and r["arm"] == arm and r["status"] == "graded"]
            selected = choose(pool, public["candidates"])
            if public["selected"][arm] != selected:
                raise ValueError("Selection changed")
            first = min(pool, key=lambda r: r["sample"])["tree"] if pool else None
            if selected != first:
                print("changed", identifier, arm)
            for method, key in (("first", first), ("public", selected)):
                outcome = score["verdicts"][identifier + "/" + key] if key else "abstain"
                changes[arm, method, outcome] += 1
    print(decisions, seconds, changes)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    report(parser.parse_args().folder)
