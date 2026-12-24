"""Ask what the edit must achieve before asking for the edit itself.

Reachability showed the narrowest edit unit solving 4 of 20 tasks while half of
all samples copied the target lines back unchanged, concentrated on particular
tasks rather than long functions. That points at comprehension, not edit
mechanics. This diagnostic separates the two: an intent arm states the required
change in one sentence and then edits, against the same region baseline.

Same tasks, same seal discipline and the same official grading as reach_study.
"""
import argparse
import json
import re
from pathlib import Path

from examples.reach_study import DATA, REVISION, SOURCE, digest, write

ARMS = {
    "region": "Issue, the function and the reference lines. Return the replacement (reach_study baseline).",
    "intent": "One call states what must change and why, a second writes the replacement lines.",
    "intent-oracle": "The required change is supplied from the reference patch; only the edit is sampled.",
}


def reference_lines(patch, first, last):
    """The replacement the reference patch writes for base lines ``first..last``."""
    out, line, inside = [], 0, False
    for text in patch.split("\n"):
        header = re.match(r"@@ -(\d+)(?:,\d+)? \+", text)
        if header:
            line, inside = int(header[1]), True
        elif inside and text.startswith("+"):
            if first <= max(1, line - 1) <= last or first <= line <= last:
                out.append(text[1:])
        elif inside and not text.startswith("\\"):
            if text.startswith("-") and first <= line <= last:
                pass
            line += 1
    return "\n".join(out)


def required_change(task, patch):
    """What the reference edit does to the target lines, as a short instruction.

    The oracle arm separates two explanations of a copied-back answer: the model
    cannot express what to change, or it can be told and still cannot write it.
    This is derived from the reference patch and reaches the oracle arm only.
    """
    lines = task["source"].split("\n")
    before = "\n".join(lines[task["first"] - 1:task["last"]])
    after = reference_lines(patch, task["first"], task["last"])
    if not after.strip() or after == before:
        return None
    return ("Replace these lines so that they read exactly as follows, keeping the surrounding code intact:\n"
            + after)


def freeze(out, source, samples):
    import duckdb
    registration = json.loads((source / "registration.json").read_bytes())
    tasks = json.loads((source / "tasks.json").read_bytes())
    if digest((source / "tasks.json").read_bytes()) != registration["input"]:
        raise ValueError("Source tasks changed")
    if digest(SOURCE.read_bytes()) != DATA:
        raise ValueError("Dataset changed")
    patches = dict(duckdb.connect().execute(
        "SELECT instance_id, patch FROM read_parquet(?)", [str(SOURCE.resolve())]).fetchall())
    for task in tasks:
        task["intent"] = required_change(task, patches[task["id"]])
    if any(task["intent"] is None for task in tasks):
        raise ValueError("Could not derive a reference change for every task")
    out.mkdir()
    write(out / "tasks.json", tasks)
    write(out / "registration.json", dict(
        study="Intent before edit. Diagnostic only.", dataset=DATA, revision=REVISION,
        source=digest((source / "registration.json").read_bytes()),
        ids=[task["id"] for task in tasks], input=digest((out / "tasks.json").read_bytes()),
        arms=ARMS, samples=samples, seed=8100,
        temperature="0 for the first sample, 0.6 afterwards", max_tokens=1536,
        files={path: digest(Path(path).read_bytes()) for path in (
            "examples/intent_study.py", "examples/intent_generate.mjs", "examples/reach_score.py",
            "native/local.mjs", "results/local-llm/Qwen3-0.6B-Q8_0.gguf",
            "results/local-llm/package-lock.json")},
        primary="Tasks with at least one accepted candidate, and the share of samples that copy the "
                "target lines back unchanged, per arm.",
        decision="Intent cuts copy-back by at least a third and does not lose a reached task: adopt it and "
                 "measure it inside the runtime. Intent-oracle reaches at least 3 more tasks than intent: "
                 "the model cannot state its own target and the runtime must supply one. Neither: the "
                 "limit is writing the edit, not naming it."))
    print(len(tasks), "tasks carried over from", source)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out", type=Path)
    parser.add_argument("--source", type=Path, default=Path("results/reach-verified-a"))
    parser.add_argument("--samples", type=int, default=12)
    freeze(**vars(parser.parse_args()))
