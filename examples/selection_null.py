"""Freeze synthetic role reversals and score only after generation seals."""

import json
import random
import sys
from collections import Counter
from pathlib import Path

from examples.invariance_data import FILES, sha

VIEWS = ["flat", "flip", "rename", "both"]
SEED = 862903
PREFIX = [151667, 271, 151668, 271]
FILES_USED = FILES + [
    "examples/" + n
    for n in (
        "invariance_transfer.mjs",
        "selection_null.py",
        "selection_probe.mjs",
        "selection_null.mjs",
        "invariance_budget.py",
        "invariance_score.py",
    )
]
FAMILIES = [
    (
        "copy",
        "Copy data from site {} into site {}.",
        "The backup lives at {}. Recover it at {}.",
    ),
    (
        "notify",
        "Send a notice from team {} to team {}.",
        "{} wrote an alert. Make sure {} receives it.",
    ),
    (
        "access",
        "Allow user {} to read files owned by user {}.",
        "{} needs to inspect the documents belonging to {}.",
    ),
    (
        "route",
        "Route traffic to node {} instead of node {}.",
        "{} is healthy. Replace the failed destination {}.",
    ),
    (
        "move",
        "Move a package to depot {} from depot {}.",
        "{} needs a shipment. Dispatch the parcel currently held at {}.",
    ),
]
NAMES = [
    "Amber",
    "Birch",
    "Coral",
    "Delta",
    "Elm",
    "Flint",
    "Grove",
    "Hazel",
    "Iris",
    "Jade",
    "Kite",
    "Lake",
    "Maple",
    "North",
    "Olive",
    "Pine",
    "Quartz",
    "River",
    "Stone",
    "Teal",
    "Union",
    "Vale",
    "West",
    "Zinc",
]


def grams(s, n):
    return Counter(s[i : i + n] for i in range(len(s) - n + 1))


def corpus():
    rng = random.Random(SEED)
    for family, option, query in FAMILIES:
        pairs = rng.sample([(a, b) for a in NAMES for b in NAMES if a < b], 40)
        layout = [(i, j) for i in range(2) for j in range(2)] * 10
        rng.shuffle(layout)
        for i, ((a, b), (answer, reverse)) in enumerate(zip(pairs, layout, strict=True)):
            x, y = (b, a) if reverse else (a, b)
            x, y = x + "-001", y + "-001"
            choices = [option.format(x, y), option.format(y, x)][:: 1 - 2 * answer]
            for n in range(1, 6):
                assert grams(choices[0], n) == grams(choices[1], n)
            yield (
                dict(id=f"{family}/{i}", choices=choices, question=query.format(x, y)),
                answer,
            )


def prepare(folder):
    tasks = [t for t, _ in corpus()]
    folder.mkdir()
    data = folder / "input.json"
    data.write_bytes(json.dumps(tasks).encode())
    plan = dict(
        seed=SEED,
        views=VIEWS,
        prefix=PREFIX,
        input=sha(data),
        files={p: sha(p) for p in FILES_USED},
        limit=192,
        temperature=0,
        design="200 new binary synthetic role choices, 40 per template, all lexical ties. "
        "Normal stop, unique letter. Agreement after mapping all four views. No exclusions. "
        "IDF uniform expected 50% at every coverage, paired comparison against first displayed "
        "candidate on same accepted items. Exact two-sided McNemar. "
        "Continue only if BOTH free and matched have >=144 accepted, >=95% precision, "
        ">=10pp over IDF and paired p<.05. Bare grammar diagnostic. "
        "Check prefix conformity on free path, never feed answer tokens to matched arm.",
    )
    (folder / "registration.json").write_bytes(json.dumps(plan, indent=2).encode())


def score(folder):
    from examples.invariance_budget import extract
    from examples.invariance_score import decode, paired

    def load(name):
        return json.loads((folder / name).read_bytes())

    reg, seal = load("registration.json"), load("seal.json")
    assert sha(folder / "registration.json") == seal["registration"]
    assert sha(folder / "events.jsonl") == seal["events"]
    assert sha(folder / "input.json") == reg["input"]
    assert all(sha(p) == h for p, h in reg["files"].items())
    rows = list(corpus())
    assert [t for t, _ in rows] == load("input.json")
    events = list(map(json.loads, (folder / "events.jsonl").read_bytes().splitlines()))
    out = dict(seal=seal)
    for arm in ("free", "bare", "matched"):
        count, by_family, hits, control = Counter(), {}, [], []
        for (task, gold), e in zip(rows, events, strict=True):
            assert task["id"] == e["id"] and e["registration"] == seal["registration"]
            family = task["id"].split("/")[0]
            part = by_family.setdefault(family, Counter())
            picks = []
            for i, k in enumerate(VIEWS):
                calls = e["calls"][k]
                c = calls[arm]
                assert c["stop"] in ("length", "stop")
                assert calls["matched"]["input"] == calls["free"]["trace"][0]["input"] + PREFIX
                if arm == "free":
                    trace = c["trace"]
                    count["prefix"] += (
                        len(trace) >= 2
                        and trace[0]["output"] == PREFIX[:2]
                        and trace[1]["input"] == PREFIX[1:3]
                        and trace[1]["output"][:1] == PREFIX[3:]
                    )
                count.update(calls=1, tokens=sum(c["usage"].values()), ms=c["ms"])
                letter = extract(c, 2)[1]
                count["invalid"] += letter is None
                picks.append(decode(letter, [0, 1], i >= 2))
            accepted = None not in picks and len(set(picks)) == 1
            for tally in (count, part):
                tally.update(
                    n=1,
                    flat=int(picks[0] == gold),
                    accepted=int(accepted),
                    correct=int(accepted and picks[0] == gold),
                )
            if accepted:
                hits.append(picks[0] == gold)
                control.append(gold == 0)
        test = paired(hits, control) if hits else None
        precision = sum(hits) / len(hits) if hits else None
        passed = (
            len(hits) >= 144
            and precision >= 0.95
            and test["delta"] >= 0.10
            and test["p"] < 0.05
        )
        out[arm] = dict(
            count=count, families=by_family, test=test, precision=precision, passed=passed
        )
    out["continue"] = out["free"]["passed"] and out["matched"]["passed"]
    print(json.dumps(out, indent=2))


if __name__ == "__main__":
    {"prepare": prepare, "score": score}[sys.argv[1]](Path(sys.argv[2]))
