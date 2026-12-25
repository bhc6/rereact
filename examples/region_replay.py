"""Paired replay: split widening an anchor from moving it. Do not infer missing verdicts."""
import argparse
import ast
import difflib
import json
import re
from collections import Counter
from pathlib import Path

from examples.reach_score import classify, unified
from examples.reach_study import digest
from examples.region_probe import decision, examples
from examples.span_edit import check, read


def kind(location):
    a, b, line = (location[k] for k in ("first", "last", "anchor"))
    if a == b == line:
        return "same"
    return "expand" if a <= line <= b else "move"


def edit_size(source, code):
    return sum(max(b - a, d - c) for op, a, b, c, d in difflib.SequenceMatcher(
        None, source.splitlines(), code.splitlines(), autojunk=False
    ).get_opcodes() if op != "equal")


def nested_copies(code):
    functions = (ast.FunctionDef, ast.AsyncFunctionDef)
    return Counter(parent.name for parent in ast.walk(ast.parse(code)) if isinstance(parent, functions)
                   for child in parent.body if isinstance(child, functions) and child.name == parent.name)


def ranking(tasks, pairs, verdicts, arm, samples):
    """Post-hoc baselines over distinct edits. Break equal sizes in generation order."""
    counts = Counter()
    for owner, task in tasks.items():
        pool = {}
        for i in range(samples):
            row = pairs[owner, i, arm]
            if row["status"] == "graded":
                pool.setdefault(row["tree"], row["candidate"])
        if not pool:
            counts["abstain"] += 1
            continue
        chosen = min(pool, key=lambda tree: edit_size(task["source"], pool[tree]))
        counts["changed"] += chosen != next(iter(pool))
        outcomes = [verdicts[owner, tree] for tree in pool]
        counts["uniform_expected_correct"] += sum(outcomes) / len(outcomes)
        counts["smallest_correct"] += verdicts[owner, chosen]
        counts["smallest_wrong"] += not verdicts[owner, chosen]
    return dict(counts)


def coverage(issue, public):
    cases = list(examples(issue))[:2]
    counts = Counter(with_example=int(bool(cases)))
    base = public["base"]
    if not public["candidates"]:
        if base:
            raise ValueError("Unexpected baseline without candidates")
        return counts
    if len(base) != 1 + len(cases):
        raise ValueError("Missing baseline probe")
    errors = set(re.findall(r"\b\w+(?:Error|Exception)\b", issue)) | {"AssertionError"}
    counts["probed"] = 1
    counts["import_ok"] = int(base[0]["loaded"] and not base[0]["error"])
    counts["example_run"] = int(bool(cases))
    counts["example_loaded"] = int(any(x["loaded"] for x in base[1:]))
    counts["reproduced"] = int(any(x["loaded"] and x["error"] in errors for x in base[1:]))
    for row in public["candidates"].values():
        if decision(base, row["outcomes"], errors) != row["decision"]:
            raise ValueError("Inconsistent public decision")
    return counts


def replay(folder):
    seal = read(folder, "seal.json")
    check(folder / "registration.json", seal["registration"])
    check(folder / "samples.jsonl", seal["samples"])
    registration = read(folder, "registration.json")
    check(folder / "tasks.json", registration["input"])
    for name, expected in registration["files"].items():
        check(Path(name), expected)
    tasks = {t["id"]: t for t in read(folder, "tasks.json")}
    rows = list(map(json.loads, (folder / "samples.jsonl").read_bytes().splitlines()))
    unique = classify(rows, tasks)
    pairs = {(r["id"], r["sample"], r["arm"]): r for r in rows}
    if len(pairs) != len(rows) or len(rows) != len(tasks) * 2 * registration["samples"]:
        raise ValueError("Incomplete or duplicate samples")
    verdicts = {}
    for (owner, tree), code in unique.items():
        path = folder / "grading" / f"{owner}.{tree[:16]}.json"
        if path.exists():
            item = json.loads(path.read_bytes())
            task = tasks[owner]
            patch = unified(task["path"], task["source"], code)
            if item["patch"] != digest(patch.encode()):
                raise ValueError("Verdict refers to a different patch")
            verdicts[owner, tree] = item["resolved"]
    stats = Counter()
    results = {}
    for label, kinds in [("line", set()), ("expand_only", {"expand"}), ("move_only", {"move"}),
                         ("statement", {"expand", "move"})]:
        totals = Counter()
        for owner in tasks:
            outcomes = []
            for i in range(registration["samples"]):
                base, alternative = (pairs[owner, i, arm] for arm in ("line", "statement"))
                if base["location"]["anchor"] != alternative["location"]["anchor"]:
                    raise ValueError("Inconsistent anchors")
                category = kind(alternative["location"])
                if label == "line":
                    for row in (base, alternative):
                        stats[category, row["arm"], row["status"]] += 1
                selected = alternative if category in kinds else base
                totals["tokens"] += selected["tokens"]
                totals[selected["status"]] += 1
                if selected["status"] == "graded":
                    outcomes.append(verdicts.get((owner, selected["tree"])))
            totals["reached"] += True in outcomes
            totals["unresolved_tasks"] += True not in outcomes and None in outcomes
            totals["first_correct"] += bool(outcomes and outcomes[0] is True)
            totals["first_wrong"] += bool(outcomes and outcomes[0] is False)
            totals["first_unknown"] += bool(outcomes and outcomes[0] is None)
            totals["abstain"] += not outcomes
        results[label] = dict(totals)
    summary = {"by_operation": {"/".join(k): v for k, v in stats.items()}, "arms": results}
    if (folder / "public.seal.json").exists():
        hashes = read(folder, "public.seal.json")
        counts = Counter()
        for owner, task in tasks.items():
            name = owner + ".json"
            check(folder / "public" / name, hashes[name])
            public = read(folder / "public", name)
            if set(public["candidates"]) != {tree for ident, tree in unique if ident == owner}:
                raise ValueError("Incomplete probe pool")
            counts.update(coverage(task["issue"], public))
        summary["coverage"] = dict(counts)
    if verdicts.keys() == unique.keys() and None not in verdicts.values():
        flagged = {(owner, tree) for (owner, tree), code in unique.items()
                   if nested_copies(code) - nested_copies(tasks[owner]["source"])}
        summary["new_same_name_nested"] = {
            "distinct": len(flagged),
            "official_pass": sorted(owner for owner, tree in flagged if verdicts[owner, tree]),
            "remaining_reach": {
                arm: len({r["id"] for r in rows if r["arm"] == arm and r["status"] == "graded"
                          and (r["id"], r["tree"]) not in flagged and verdicts[r["id"], r["tree"]]})
                for arm in registration["arms"]
            },
        }
        summary["ranking"] = {
            arm: ranking(tasks, pairs, verdicts, arm, registration["samples"]) for arm in registration["arms"]
        }
    return summary


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    print(json.dumps(replay(parser.parse_args().folder), indent=2))
