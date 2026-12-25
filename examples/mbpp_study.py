"""Synthetic external pilot. Only the first assertion is public."""

import ast
import json
import random
import sys
from pathlib import Path

from examples.invariance_data import sha
from examples.mbpp_sandbox import IMAGE, Sandbox
from examples.mbpp_space import choose, rename

SOURCE = Path("results/mbpp-source/sanitized.json")
PIN = "ca95deaa9a01ef0a6f439f88bcf0dd3db3563d22f22aad6cae04ebb9a8d8c8e9"
SEED = 474991
FILES = [
    "examples/mbpp_" + f
    for f in ("study.py", "sandbox.py", "space.py", "run.mjs", "public.py", "score.py")
] + [
    "examples/selection_probe.mjs",
    "native/local.mjs",
    "native/policy.mjs",
    "results/local-llm/package-lock.json",
    "results/local-llm/Qwen3-0.6B-Q8_0.gguf",
    "examples/invariance_score.py",
]
PLAN = dict(
    seed=SEED,
    dataset=PIN,
    image=IMAGE,
    n=100,
    model="Qwen3-0.6B Q8_0",
    temperature=0,
    limit=192,
    design="Shuffle by seed. Single top level function <=1200 chars. First of up to eight shuffled single mutations failing first public assertion in both original and renamed versions; reference must pass public in both. No hidden exclusions. All other assertions sealed. Original and renamed inputs omit reference. Four fixed prompts. First public pass. Cascade tries first 12 deterministic then four model. Matched deterministic first 16, shuffled fallback cyclic next task body adapted to target name, model only, random routing same invocation count using seed+1. No public pass abstains. Primary all remaining tests; invalid reference counted as failure for every arm. Go iff original gains >=10pp with paired two-sided p<.05 over deterministic, shuffled and random separately, twins retain >=80% of each signed gain. Otherwise stop. Development follow-up only.",
)


def dataset():
    assert sha(SOURCE) == PIN
    return json.loads(SOURCE.read_bytes())


def registration():
    return dict(**PLAN, files={f: sha(f) for f in FILES})


def prepare(folder):
    folder.mkdir()
    reg = registration()
    (folder / "plan.json").write_bytes(json.dumps(reg, indent=2).encode())
    data = dataset()
    random.Random(SEED).shuffle(data)
    tasks = []
    stats = {}
    with Sandbox() as box:
        for row in data:
            try:
                options = choose(row, SEED)
            except SyntaxError:
                options = []
            if not options:
                continue
            ref = ast.unparse(ast.parse(row["code"]))
            tests = row["test_list"][:1]
            codes = [ref] + [c for _, c in options]
            twin = [rename(c, tests) for c in codes]
            raw = box.check(codes, row["test_imports"], tests)
            alt = box.check([c for c, _ in twin], row["test_imports"], twin[0][1])
            if not raw[0] or not alt[0]:
                continue
            j = next(
                (i for i in range(1, len(raw)) if raw[i] is False and alt[i] is False), None
            )
            if j is None:
                continue
            kind = options[j - 1][0]
            stats[kind] = stats.get(kind, 0) + 1
            for version, code, test in [("original", codes[j], tests), ("twin", *twin[j])]:
                fn = next(n for n in ast.parse(code).body if isinstance(n, ast.FunctionDef))
                desc = row["prompt"]
                if version == "twin":
                    orig = next(
                        n for n in ast.parse(ref).body if isinstance(n, ast.FunctionDef)
                    )
                    desc = desc.replace(orig.name, fn.name)
                tasks.append(
                    dict(
                        id=row["task_id"],
                        version=version,
                        prompt=desc,
                        bug=code,
                        test=test,
                        imports=row["test_imports"],
                        signature=ast.unparse(fn).split("\n")[0],
                    )
                )
            if len(tasks) == 2 * PLAN["n"]:
                break
    assert len(tasks) == 2 * PLAN["n"], len(tasks)
    p = folder / "input.json"
    p.write_bytes(json.dumps(tasks).encode())
    assert reg == registration()
    (folder / "registration.json").write_bytes(
        json.dumps(
            dict(**reg, input=sha(p), plan=sha(folder / "plan.json"), stats=stats), indent=2
        ).encode()
    )
    print(len(tasks), stats)


if __name__ == "__main__":
    prepare(Path(sys.argv[1]))
