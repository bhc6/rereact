"""Build and seal deliveries using only public assertions, with no reference access."""

import ast
import hashlib
import json
import random
import re
import sys
from pathlib import Path

from examples.invariance_data import sha
from examples.mbpp_sandbox import Sandbox
from examples.mbpp_space import variants


def parse(call, task):
    if call["stop"] != "stop":
        return None
    reply = call["reply"]
    m = re.search(r"```(?:python|py)?\s*\n([\s\S]*?)```", reply, re.I)
    try:
        tree = ast.parse((m[1] if m else reply).strip())
        fn = [n for n in tree.body if isinstance(n, ast.FunctionDef)]
        if len(fn) != 1:
            return None
        if fn[0].name != next(
            n.name for n in ast.parse(task["bug"]).body if isinstance(n, ast.FunctionDef)
        ):
            return None
        nodes = [
            n
            for n in tree.body
            if isinstance(n, (ast.Import, ast.ImportFrom, ast.FunctionDef))
        ]
        return ast.unparse(ast.Module(body=nodes, type_ignores=[]))
    except (ValueError, SyntaxError, TypeError):
        return None


def adapt(code, target):
    if not code:
        return None
    tree = ast.parse(code)
    fn = next(n for n in tree.body if isinstance(n, ast.FunctionDef))
    name = next(
        n.name for n in ast.parse(target["bug"]).body if isinstance(n, ast.FunctionDef)
    )
    for n in ast.walk(tree):
        if isinstance(n, ast.Name) and n.id == fn.name:
            n.id = name
    fn.name = name
    return ast.unparse(tree)


def search(bug):
    single = [code for _, code in variants(bug)]
    seen = {bug, *single}
    double = []
    for code in single[:4]:
        for _, candidate in variants(code):
            if candidate not in seen:
                seen.add(candidate)
                double.append(candidate)
                break
    ranked = single[:8] + double + single[8:]
    for code in single:
        if len(ranked) >= 16:
            break
        for _, candidate in variants(code):
            if candidate not in seen:
                seen.add(candidate)
                ranked.append(candidate)
                if len(ranked) >= 16:
                    break
    return ranked[:16]


def verify(folder, *, sources=None):
    seal = json.loads((folder / "seal.json").read_bytes())
    assert sha(folder / "registration.json") == seal["registration"]
    assert sha(folder / "events.jsonl") == seal["events"]
    reg = json.loads((folder / "registration.json").read_bytes())
    assert reg["input"] == sha(folder / "input.json") and reg["plan"] == sha(
        folder / "plan.json"
    )
    # Historical audits can supply the registered bytes from the pinned Git tree.
    # Generation, delivery and scoring always check the actual working files.
    for path, expected in reg["files"].items():
        if sources is not None and path in sources:
            assert hashlib.sha256(sources[path]).hexdigest() == expected, path
        else:
            assert sha(path) == expected, path
    tasks = json.loads((folder / "input.json").read_bytes())
    events = list(map(json.loads, (folder / "events.jsonl").read_bytes().splitlines()))
    assert len(tasks) == len(events) == reg["n"] * 2
    for i, e in enumerate(events):
        assert (
            e["registration"] == seal["registration"] and e["i"] == i and len(e["calls"]) == 4
        )
    return tasks, events, reg


def deliver(folder):
    tasks, events, reg = verify(folder)
    models = [[parse(c, t) for c in e["calls"]] for t, e in zip(tasks, events, strict=True)]
    output = []
    with Sandbox() as box:
        for i, t in enumerate(tasks):
            det = search(t["bug"])
            model = models[i]
            shuffle = [adapt(c, t) for c in models[(i + 2) % len(tasks)]]
            codes = list(dict.fromkeys(c for c in det + model + shuffle if c))
            status = dict(zip(codes, box.check(codes, t["imports"], t["test"]), strict=True))

            def first(pool, status=status):
                return next((c for c in pool if status.get(c)), None)

            initial = first(det[:12])
            output.append(
                dict(
                    i=i,
                    route=not initial,
                    det=first(det),
                    model=first(model),
                    cascade=initial or first(model),
                    shuffle=initial or first(shuffle),
                    reverse=first(model) or initial,
                    probes=len(det),
                    invalid=model.count(None),
                    unknown=sum(v is None for v in status.values()),
                    attempts=len(codes),
                )
            )
    for offset in (0, 1):
        rows = output[offset::2]
        pick = random.Random(reg["seed"] + 1).sample(
            range(len(rows)), sum(r["route"] for r in rows)
        )
        for j, r in enumerate(rows):
            r["random"] = r["model"] if j in pick else r["det"]
    path = folder / "deliveries.json"
    with path.open("x") as f:
        json.dump(output, f)
    with (folder / "public-seal.json").open("x") as f:
        json.dump(dict(deliveries=sha(path), seal=sha(folder / "seal.json")), f)


if __name__ == "__main__":
    deliver(Path(sys.argv[1]))
