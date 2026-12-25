"""Freeze public documents before generation. Rebuild answer sets only at scoring."""

import json
import random
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

from examples.invariance_data import FILES, sha

SEED = 814271
SOURCES = FILES + [
    "native/policy.mjs",
    "examples/selection_probe.mjs",
    "examples/invariance_score.py",
    "examples/envelope_core.mjs",
    "examples/envelope_run.mjs",
    "examples/envelope_study.py",
]
PLAN = dict(
    seed=SEED,
    n=20,
    temperature=0,
    limit=192,
    window=32768,
    design="Exact unique arrival set and count. All documents, no exclusions. Flat prefix 32000 and full relevant compact. Four roots x four receipts, bisect on failed arity/order/membership down to singleton. Unchecked roots, same final evidence model merge, shuffled rows replay same tree. First, nearest arrived and clause parser controls. Full raw is infeasible.",
    gate="Verified >=16, prefix <=4, verified minus unchecked and minus modelMerge each >=3. Additionally require > compact, shuffled and best parser for a model-specific claim.",
)


def corpus():
    rng = random.Random(SEED)
    for _ in range(PLAN["n"]):
        codes = [f"P{i}" for i in rng.sample(range(200, 1000), 32)]
        n = rng.randint(9, 15)
        winners = codes[:n] + rng.sample(codes[:n], 16 - n)
        rng.shuffle(winners)
        lines = []
        for i, w in enumerate(winners):
            for _ in range(135):
                lines.append(
                    f"Archive: P{rng.randrange(200, 1000)} moved from depot {rng.randrange(100, 999)} to shelf {rng.randrange(100, 999)} for inspection."
                )
            loser = codes[16 + i]
            a = rng.choice(
                [w + " arrived", "staff confirmed arrival of " + w, w + " reached the depot"]
            )
            b = rng.choice(
                [loser + " is pending", "staff await " + loser, loser + " has yet to arrive"]
            )
            lines.append("Receipt: " + " but ".join(rng.sample([a, b], 2)) + ".")
        yield "\n".join(lines), winners


def prepare(folder):
    folder.mkdir()
    p = folder / "input.json"
    p.write_bytes(json.dumps([doc for doc, _ in corpus()]).encode())
    reg = dict(**PLAN, input=sha(p), files={f: sha(f) for f in SOURCES})
    (folder / "registration.json").write_bytes(json.dumps(reg, indent=2).encode())


def summary(ids):
    return " ".join(sorted(set(ids))) + " COUNT " + str(len(set(ids)))


def score(folder):
    from examples.invariance_score import paired, read

    reg = read(folder, "registration.json")
    seal = read(folder, "seal.json")
    assert seal == dict(
        registration=sha(folder / "registration.json"), events=sha(folder / "events.jsonl")
    )
    assert reg == dict(
        **PLAN, input=sha(folder / "input.json"), files={f: sha(f) for f in SOURCES}
    )
    docs = read(folder, "input.json")
    events = map(json.loads, (folder / "events.jsonl").read_bytes().splitlines())
    hits = defaultdict(list)
    costs = defaultdict(Counter)
    diag = Counter()
    lengths = []
    for i, ((doc, w), d, e) in enumerate(zip(corpus(), docs, events, strict=True)):
        assert d == doc and e["i"] == i and e["registration"] == seal["registration"]
        assert doc.startswith(e["prefix"]) and e["length"] > 32768
        lengths.append(e["length"])
        rows = [x for x in doc.splitlines() if x.startswith("Receipt: ")]

        def ids(x):
            return re.findall(r"P\d{3}", x)

        out = e["out"]
        out["first"] = summary(ids(x)[0] for x in rows)
        out["nearest"] = summary(
            min(ids(x), key=lambda c: abs(x.index(c) - x.find("arrived"))) for x in rows
        )
        out["parser"] = summary(
            ids(y)[0]
            for x in rows
            for y in x.split(" but ")
            if re.search("arrived|arrival of|reached", y)
        )
        for k, v in out.items():
            hits[k].append(v == summary(w))
        calls = e["calls"]
        assert {k for k in calls if k.startswith("r")} == {
            k[1:] for k in calls if k.startswith("sr")
        }
        for k, c in calls.items():
            if k.startswith("r"):
                arms = ["verified", "modelMerge"]
                if len(k) == 2:
                    arms.append("unchecked")
                    j = int(k[1]) * 4
                    vals = ids(c["reply"])
                    valid = (
                        c["stop"] == "stop"
                        and len(vals) == 4
                        and all(
                            v in ids(x) for v, x in zip(vals, rows[j : j + 4], strict=True)
                        )
                    )
                    diag["roots"] += 1
                    diag["valid"] += valid
                    diag["valid_wrong"] += valid and vals != w[j : j + 4]
            elif k.startswith("s"):
                arms = ["shuffled"]
            else:
                arms = ["modelMerge" if k == "merge" else k]
            for arm in arms:
                costs[arm].update(calls=1, tokens=sum(c["usage"].values()), ms=c["ms"])
    n = {k: sum(v) for k, v in hits.items()}
    v = n["verified"]
    gate = (
        v >= 16 and n["prefix"] <= 4 and v - n["unchecked"] >= 3 and v - n["modelMerge"] >= 3
    )
    print(
        json.dumps(
            dict(
                seal=seal,
                range=[min(lengths), max(lengths)],
                n=n,
                cost=costs,
                diag=diag,
                gate=gate,
                specific=gate
                and v
                > max(n[k] for k in ("compact", "shuffled", "first", "nearest", "parser")),
                paired={
                    k: paired(hits["verified"], a) for k, a in hits.items() if k != "verified"
                },
            ),
            indent=2,
        )
    )


if __name__ == "__main__":
    {"prepare": prepare, "score": score}[sys.argv[1]](Path(sys.argv[2]))
