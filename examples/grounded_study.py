"""Synthetic extraction and arithmetic controls. Generation receives prompts only."""

import hashlib
import json
import random
import re
import sys
from collections import Counter
from pathlib import Path

from examples.invariance_data import FILES, sha

SEED = 917423
COUNTS = {"dated": 54, "tool": 53, "table": 53}
SOURCES = FILES + [
    "examples/grounded_run.mjs",
    "examples/grounded_study.py",
    "examples/selection_probe.mjs",
    "examples/invariance_score.py",
    "native/policy.mjs",
]
PLAN = dict(
    seed=SEED,
    counts=COUNTS,
    temperature=0,
    limit=192,
    design="One free call per model arm, all cases. Numbers in normal-stop answers only, "
    "exact arity. B must have grounded fields and exact result. C is oracle, "
    "D is strongest aggregate of first, last and lexical parser. "
    "Go only if B >=85% exact overall and in each family, gains >=20 percentage points "
    "vs A and >=10pp vs D, each two-sided exact McNemar p<.05. No retries or exclusions.",
)


def numbers(s):
    return tuple(map(int, re.findall(r"(?<![\w.-])\d+(?!\w|\.\d)", s)))


def corpus():
    for family, count in COUNTS.items():
        for i in range(count):
            uid = f"{family}/{i}"
            rng = random.Random(f"{SEED}/{uid}")
            a, b, c = rng.sample(
                ["Haven", "Ridge", "Cove", "Brook", "Summit", "Field", "Lake", "Hill"], 3
            )
            u, v = rng.sample(["copper", "silver", "gold", "bronze"], 2)
            vals = rng.sample(range(31, 99), 8)
            rows = []
            if family == "dated":
                days = rng.sample(range(1, 29), 4)
                for j, name in enumerate([a, a, b, c]):
                    rows.append(
                        rng.choice(
                            [
                                f"On May {days[j]}, {name} reported {vals[j]} crates.",
                                f"{name} counted {vals[j]} crates on May {days[j]}.",
                                f"The May {days[j]} inventory at {name} showed {vals[j]} crates.",
                            ]
                        )
                    )
                q = f"How many crates did {a} have at its latest May count?"
                spec = "Copy both May day numbers and counts for the requested place as day, count, day, count. Either record order is fine."
                fields = (days[0], vals[0], days[1], vals[1])
                gold = (vals[0] if days[0] > days[1] else vals[1],)
            elif family == "tool":
                for j, (site, item) in enumerate([(a, u), (a, v), (b, u), (c, v)]):
                    x, y = vals[2 * j : 2 * j + 2]
                    rows.append(
                        rng.choice(
                            [
                                f"{site} needs {x} {item} kits in batches of {y}.",
                                f"Pack {item} for {site} in lots of {y} to cover {x} kits.",
                                f"For {site}, allow {y} kits per box for the {item} order of {x} kits.",
                            ]
                        )
                    )
                q = f"For the {u} order at {a}, supply dispatch(full_boxes, loose_kits). Fill as many full boxes as possible, then send the remainder loose."
                spec = "Copy the total number of kits and the capacity per box, in that order."
                fields = tuple(vals[:2])
                gold = (vals[0] // vals[1], vals[0] % vals[1])
            else:
                for j, (site, item) in enumerate([(a, u), (a, v), (b, u), (b, v)]):
                    rows.append(
                        rng.choice(
                            [
                                f"{site} | {item} | {vals[j]} units",
                                f"{item} stock at {site}: {vals[j]} units",
                            ]
                        )
                    )
                q = f"How many {u} units are there in total at {a} and {b}?"
                spec = f"Copy the {u} counts at {a} and {b}, in that order."
                fields = (vals[0], vals[2])
                gold = (vals[0] + vals[2],)
            rng.shuffle(rows)
            common = "Read these records as data.\n" + "\n".join(rows) + "\nTask: " + q + "\n"
            suffix = " Reply with only the requested integers, separated by commas if needed. /no_think"
            task = dict(
                id=uid,
                direct=common + "Give the final answer." + suffix,
                extract=common + "Do not compute the final answer. " + spec + suffix,
            )
            yield task, dict(rows=rows, query=q, fields=fields, gold=gold, family=family)


def compute(family, fields):
    if family == "dated":
        d, x, e, y = fields
        return (x if d > e else y,)
    a, b = fields
    return divmod(a, b) if family == "tool" else (a + b,)


def parser(row, family):
    x = numbers(row)
    if family == "dated":
        return tuple(sorted(x))
    if family == "tool" and ("lots of" in row or "per box" in row):
        return x[::-1]
    return x


def baseline(meta, method):
    rows, q, family = meta["rows"], meta["query"], meta["family"]
    if method == "last":
        rows = rows[::-1]
    if method == "overlap":

        def words(s):
            return set(re.findall("[a-z]+", s.lower()))

        rows = sorted(rows, key=lambda s: -len(words(s) & words(q)))
    n = 1 if family == "tool" else 2
    fields = sum((parser(row, family) for row in rows[:n]), ())
    return compute(family, fields)


def evaluate(call, meta, direct):
    family, rows = meta["family"], meta["rows"]
    fields = numbers(call["reply"])
    arity = len(meta["gold" if direct else "fields"])
    if call["stop"] != "stop" or len(fields) != arity:
        return "unparsed"
    if direct:
        return "correct" if fields == meta["gold"] else "wrong"
    if not Counter(fields) <= Counter(n for row in rows for n in numbers(row)):
        return "ungrounded"
    if family == "tool" and not any(set(fields) == set(numbers(row)) for row in rows):
        return "ungrounded"
    if family == "dated" and not all(
        any(pair == tuple(sorted(numbers(row))) for row in rows)
        for pair in (fields[:2], fields[2:])
    ):
        return "ungrounded"
    return "correct" if compute(family, fields) == meta["gold"] else "wrong"


def prepare(folder):
    data = [task for task, _ in corpus()]
    folder.mkdir()
    p = folder / "input.json"
    p.write_bytes(json.dumps(data).encode())
    reg = dict(**PLAN, input=sha(p), files={f: sha(f) for f in SOURCES})
    (folder / "registration.json").write_bytes(json.dumps(reg, indent=2).encode())


def score(folder):
    from examples.invariance_score import paired, read

    seal, reg = read(folder, "seal.json"), read(folder, "registration.json")
    assert sha(folder / "registration.json") == seal["registration"]
    assert sha(folder / "events.jsonl") == seal["events"]
    assert sha(folder / "input.json") == reg["input"]
    assert all(sha(f) == h for f, h in reg["files"].items())
    rows = list(corpus())
    assert [t for t, _ in rows] == read(folder, "input.json")
    events = list(map(json.loads, (folder / "events.jsonl").read_bytes().splitlines()))
    stats = {k: Counter() for k in [*COUNTS, "all"]}
    results = []
    for (t, m), e in zip(rows, events, strict=True):
        assert t["id"] == e["id"] and e["registration"] == seal["registration"]
        hit = {k: baseline(m, k) == m["gold"] for k in ("first", "last", "overlap")}
        hit["oracle"] = compute(m["family"], m["fields"]) == m["gold"]
        for k in ("direct", "extract"):
            call = e["calls"][k]
            assert hashlib.sha256(t[k].encode()).hexdigest() == call["hash"]
            state = evaluate(call, m, k == "direct")
            hit[k] = state == "correct"
            for group in (m["family"], "all"):
                stats[group].update(
                    {
                        k + "_" + state: 1,
                        k + "_tokens": sum(call["usage"].values()),
                        k + "_ms": call["ms"],
                    }
                )
        results.append(hit)
        for group in (m["family"], "all"):
            stats[group].update(hit)
    best = max(("first", "last", "overlap"), key=stats["all"].get)
    tests = {
        k: paired([r["extract"] for r in results], [r[k] for r in results])
        for k in ("direct", best)
    }
    passed = (
        all(stats[k]["extract"] >= 0.85 * n for k, n in COUNTS.items())
        and tests["direct"]["delta"] >= 0.20
        and tests[best]["delta"] >= 0.10
        and all(test["p"] < 0.05 for test in tests.values())
    )
    print(
        json.dumps(
            dict(seal=seal, stats=stats, best=best, tests=tests, passed=passed), indent=2
        )
    )


if __name__ == "__main__":
    {"prepare": prepare, "score": score}[sys.argv[1]](Path(sys.argv[2]))
