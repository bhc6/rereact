"""File-given localization. No reference bounds are used to create or rank options."""
import argparse
import ast
import json
import math
import re
from collections import Counter
from pathlib import Path

from examples.reach_study import digest, write

FILES = ("examples/span_cohort.py", "examples/span_rank.py", "examples/span_vote.mjs",
         "examples/reach_study.py", "native/local.mjs", "results/local-llm/Qwen3-0.6B-Q8_0.gguf",
         "results/local-llm/package-lock.json")


def terms(text):
    words = re.findall(r"[a-zA-Z_]\w*|\d+", text)
    return {token.lower() for word in words for token in (word, *word.split("_")) if len(token) > 1}


def shortlist(issue, source):
    lines = source.split("\n")
    options = {}
    functions = [node for node in ast.walk(ast.parse(source))
                 if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))]
    for node in sorted(functions, key=lambda item: item.lineno):
        for number in range(node.lineno, node.end_lineno + 1):
            if lines[number - 1].strip() and not lines[number - 1].lstrip().startswith("#"):
                options[number] = dict(start=node.lineno, end=node.end_lineno, name=node.name,
                                       line=number, code=lines[number - 1].strip())
    query = terms(issue)
    counts = Counter(term for item in options.values() for term in terms(item["code"]))

    def score(text):
        tokens = terms(text)
        return sum(math.log((1 + len(options)) / (1 + counts[t])) + 1
                   for t in sorted(tokens & query)) / math.sqrt(2 + len(tokens))

    def rank(item):
        return score(item["code"]) + 0.5 * score(item["name"])

    return sorted(options.values(), key=lambda item: (-rank(item), item["line"]))[:12]


def hashes():
    return {name: digest(Path(name).read_bytes()) for name in FILES}


def prepare(folder):
    path = folder / "tasks.json"
    registration = json.loads((folder / "registration.json").read_bytes())
    if digest(path.read_bytes()) != registration["input"]:
        raise ValueError("Changed task file")
    cases = []
    for task in json.loads(path.read_bytes()):
        cases.append(dict(id=task["id"], issue=task["issue"], path=task["path"],
                          options=shortlist(task["issue"], task["source"])))
    write(folder / "options.json", cases)
    write(folder / "protocol.json", dict(
        files=hashes(), tasks=registration["input"], options=digest((folder / "options.json").read_bytes()),
        primary="Exact single-line reference span and enclosing function in top 3, all tasks included.",
        secondary="Top 1, top 6, top 12, touched interval overlap and function localization.",
        arms="Lexical vs first vote vs three votes rotating by 4 positions. Invalid replies give no vote. "
             "Ties retain lexical order. No tuning between cohorts.", seed=7300, limit=32))


def ranked(options, votes):
    counts = Counter(votes)
    return sorted(options, key=lambda item: -counts[item["line"]])


def metrics(task, items):
    return dict(exact=any(item["line"] == task["first"] == task["last"] and
                          (item["start"], item["end"]) == (task["start"], task["end"]) for item in items),
                overlap=any(task["first"] <= item["line"] <= task["last"] for item in items),
                function=any((item["start"], item["end"]) == (task["start"], task["end"]) for item in items))


def evaluate(folder):
    protocol = json.loads((folder / "protocol.json").read_bytes())
    seal = json.loads((folder / "votes.seal.json").read_bytes())
    for name, expected in (("tasks.json", protocol["tasks"]), ("options.json", protocol["options"]),
                           ("protocol.json", seal["protocol"]), ("votes.jsonl", seal["votes"])):
        if digest((folder / name).read_bytes()) != expected:
            raise ValueError("Changed " + name)
    if hashes() != protocol["files"]:
        raise ValueError("Changed implementation")
    tasks = json.loads((folder / "tasks.json").read_bytes())
    cases = json.loads((folder / "options.json").read_bytes())
    votes = list(map(json.loads, (folder / "votes.jsonl").read_bytes().splitlines()))
    rows = []
    for task, case, record in zip(tasks, cases, votes, strict=True):
        if not task["id"] == case["id"] == record["id"] or len(record["calls"]) != 3:
            raise ValueError("Mismatched votes")
        choices = [call["line"] for call in record["calls"]]
        for arm, n in (("lexical", 0), ("single", 1), ("rotate", 3)):
            order = ranked(case["options"], choices[:n])
            for k in (1, 3, 6, 12):
                rows.append(dict(id=task["id"], arm=arm, k=k, **metrics(task, order[:k])))
    write(folder / "localization.json", rows)
    for arm in ("lexical", "single", "rotate"):
        for k in (1, 3, 6, 12):
            group = [r for r in rows if r["arm"] == arm and r["k"] == k]
            print(arm, k, *(sum(r[m] for r in group) for m in ("exact", "overlap", "function")))
    print("single-line", sum(t["first"] == t["last"] for t in tasks))
    for n in (1, 3):
        calls = [c for v in votes for c in v["calls"][:n]]
        print(n, "invalid", sum(c["line"] is None for c in calls), "tokens", sum(c["tokens"] for c in calls),
              "ms", sum(c["ms"] for c in calls))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["prepare", "evaluate"])
    parser.add_argument("folder", type=Path)
    args = parser.parse_args()
    (prepare if args.action == "prepare" else evaluate)(args.folder)
