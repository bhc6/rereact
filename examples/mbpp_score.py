"""Score only sealed deliveries on remaining tests in a fresh container."""

import ast
import json
import sys
from pathlib import Path

from examples.invariance_data import sha
from examples.invariance_score import paired, read
from examples.mbpp_public import verify
from examples.mbpp_sandbox import Sandbox
from examples.mbpp_space import rename
from examples.mbpp_study import dataset, registration

ARMS = ("det", "model", "cascade", "shuffle", "random", "reverse")
CONTROLS = ("det", "shuffle", "random")


def score(folder):
    tasks, events, reg = verify(folder)
    public = read(folder, "public-seal.json")
    assert public == dict(
        deliveries=sha(folder / "deliveries.json"), seal=sha(folder / "seal.json")
    )
    assert read(folder, "plan.json") == registration()
    rows = read(folder, "deliveries.json")
    data = {r["task_id"]: r for r in dataset()}
    judgments = []
    with Sandbox() as box:
        for i, (t, r) in enumerate(zip(tasks, rows, strict=True)):
            assert r["i"] == i
            src = data[t["id"]]
            ref = ast.unparse(ast.parse(src["code"]))
            tests = src["test_list"][1:]
            if t["version"] == "twin":
                ref, tests = rename(ref, tests)
            codes = list(dict.fromkeys([ref] + [r[k] for k in ARMS if r[k]]))
            result = dict(zip(codes, box.check(codes, t["imports"], tests), strict=True))
            valid = result[ref] is True
            judgments.append(
                dict(
                    valid=valid,
                    unknown=sum(v is None for v in result.values()),
                    hits={k: valid and result.get(r[k]) is True for k in ARMS},
                )
            )
    out = dict(public=public, registration=sha(folder / "registration.json"), passed=True)
    for offset, name in enumerate(["original", "twin"]):
        subset = judgments[offset::2]
        assert len(subset) == 100
        hits = {k: [r["hits"][k] for r in subset] for k in ARMS}
        sub = rows[offset::2]
        costs = {}
        for arm in ("model", "cascade"):
            calls = [
                c
                for e, r in zip(events[offset::2], sub, strict=True)
                if arm == "model" or r["route"]
                for c in e["calls"]
            ]
            costs[arm] = dict(
                calls=len(calls),
                tokens=sum(sum(c["usage"].values()) for c in calls),
                ms=sum(c["ms"] for c in calls),
            )
        out[name] = dict(
            correct={k: sum(v) for k, v in hits.items()},
            costs=costs,
            delivered={k: sum(bool(r[k]) for r in sub) for k in ARMS},
            routes=sum(r["route"] for r in sub),
            invalid=sum(r["invalid"] for r in sub),
            references_failed=sum(not j["valid"] for j in subset),
            public_unknown=sum(r["unknown"] for r in sub),
            hidden_unknown=sum(r["unknown"] for r in subset),
            comparisons={k: paired(hits["cascade"], hits[k]) for k in ARMS if k != "cascade"},
        )
    for k in CONTROLS:
        a = out["original"]["comparisons"][k]
        b = out["twin"]["comparisons"][k]
        out["passed"] &= (
            a["delta"] >= 0.10
            and a["p"] < 0.05
            and b["wins"] - b["losses"] >= 0.8 * (a["wins"] - a["losses"])
        )
    with (folder / "judgments.json").open("x") as f:
        json.dump(judgments, f)
    print(json.dumps(out, indent=2))


if __name__ == "__main__":
    score(Path(sys.argv[1]))
