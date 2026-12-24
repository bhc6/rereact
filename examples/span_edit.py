"""Freeze file-given editing inputs, or import identical official patch verdicts after sealing."""
import argparse
import json
from pathlib import Path

from examples.reach_score import BASELINE, classify, unified
from examples.reach_study import DATA, digest, write
from examples.span_rank import hashes, ranked


def read(folder, name):
    return json.loads((folder / name).read_bytes())


def check(path, expected):
    if digest(path.read_bytes()) != expected:
        raise ValueError(f"Changed {path}")


def prepare(folder, out):
    protocol = read(folder, "protocol.json")
    seal = read(folder, "votes.seal.json")
    check(folder / "protocol.json", seal["protocol"])
    check(folder / "votes.jsonl", seal["votes"])
    check(folder / "tasks.json", protocol["tasks"])
    check(folder / "options.json", protocol["options"])
    if hashes() != protocol["files"]:
        raise ValueError("Changed localization files")
    votes = list(map(json.loads, (folder / "votes.jsonl").read_bytes().splitlines()))
    tasks = []
    for task, case, record in zip(read(folder, "tasks.json"), read(folder, "options.json"), votes, strict=True):
        if not task["id"] == case["id"] == record["id"]:
            raise ValueError("Mismatched task")
        choices = [call["line"] for call in record["calls"]]
        clean = {key: task[key] for key in ("id", "path", "issue", "source")}
        clean["lexical"] = case["options"][:3]
        clean["rotate"] = ranked(case["options"], choices)[:3]
        tasks.append(clean)
    out.mkdir()
    write(out / "tasks.json", tasks)
    extra = ["examples/span_edit.py", "examples/span_edit.mjs", "examples/reach_generate.mjs", "examples/reach_score.py"]
    write(out / "registration.json", dict(
        dataset=DATA, parent=seal, input=digest((out / "tasks.json").read_bytes()),
        files={**protocol["files"], **{p: digest(Path(p).read_bytes()) for p in extra}},
        arms=["lexical", "rotate"], samples=3, seed=7300, limit=1536,
        primary="Development replay. Given file, greedy region prompt per top-three line. Official reach at 3.",
        secondary="Deliver first changed parseable tree per arm. Count incorrect deliveries and abstentions.",
        reuse="Identical prompt and destination shared across arms. Charge each arm full standalone usage."))


def reuse(previous, out):
    # No connection to the scorer is needed until both generations have been sealed.
    for folder in (previous, out):
        seal = read(folder, "seal.json")
        check(folder / "registration.json", seal["registration"])
        check(folder / "samples.jsonl", seal["samples"])
        registration = read(folder, "registration.json")
        if registration["dataset"] != DATA:
            raise ValueError("Different dataset")
        check(folder / "tasks.json", registration["input"])
        for path, value in registration["files"].items():
            check(Path(path), value)
    old = {task["id"]: task for task in read(previous, "tasks.json")}
    tasks = {task["id"]: task for task in read(out, "tasks.json")}
    samples = list(map(json.loads, (out / "samples.jsonl").read_bytes().splitlines()))
    unique = classify(samples, tasks)
    cache = out / "grading"
    cache.mkdir(exist_ok=True)
    copied = 0
    for identifier, task in tasks.items():
        if any(task[key] != old[identifier][key] for key in ("path", "source", "issue")):
            raise ValueError("Different task")
        patches = {tree[:16]: unified(task["path"], task["source"], code)
                   for (owner, tree), code in unique.items() if owner == identifier}
        for name, patch in dict(patches, gold=None, base=BASELINE).items():
            key = f"{identifier}.{name}.json"
            path = previous / "grading" / key
            if not path.exists() or (cache / key).exists():
                continue
            item = json.loads(path.read_bytes())
            if item["resolved"] is not None and (patch is None or item["patch"] == digest(patch.encode())):
                write(cache / key, item)
                copied += 1
    print(len(unique), "distinct candidates", copied, "reused verdicts including controls")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["prepare", "reuse"])
    parser.add_argument("folder", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    (prepare if args.action == "prepare" else reuse)(args.folder, args.out)
