"""Attribute local edits conservatively and grade frozen delivery decisions."""

import hashlib
import json
import sys
from collections import Counter
from pathlib import Path

from examples import mutation_policy
from examples.invariance_data import sha
from examples.invariance_score import paired, read


def audit(folder, *, sources=None):
    events = read(folder, "events.json")
    routes = read(folder, "routing.json")
    report = read(folder, "report.json")
    assert report["seal"] == routes["seal"] == read(folder, "seal.json")
    assert not report["discrepancies"]
    if sources is None:
        assert routes["policy"] == sha(mutation_policy.__file__)
    else:
        policy = sources["examples/mutation_policy.py"]
        assert routes["policy"] == hashlib.sha256(policy).hexdigest()
        assert policy.replace(b"\r\n", b"\n") == Path(
            mutation_policy.__file__
        ).read_bytes().replace(b"\r\n", b"\n")
        assert (
            report["scorer"]
            == hashlib.sha256(sources["examples/mutation_score.mjs"]).hexdigest()
        )
    assert routes["rows"] == mutation_policy.decide(events)
    assert sha(folder / "events.json") == routes["seal"]["events"]
    assert sha(folder / "registration.json") == routes["seal"]["registration"]
    local = "contrast-node24-a/events.json"
    assert sha(Path("results") / local) == read(folder, "registration.json")["prior"][local]
    hits = {
        k: []
        for k in [
            "det",
            "model",
            "cascade",
            "random",
            "historical",
            "matched",
            "expanded",
            "nonlocal",
        ]
    }
    counts = Counter()
    for x, e, r, old in zip(
        routes["rows"],
        events,
        read(folder, "judgments.json"),
        read(Path("results"), local),
        strict=True,
    ):
        assert x["i"] == e["i"] == r["i"]
        d = next((p for p in r["baseline"] if p["rank"] == x["det"]), None)
        m = r["model"][x["model"]] if x["model"] is not None else None
        selected = next((p for p in r["model"] if p["selected"]), None)
        for k, p in dict(
            det=d,
            model=m,
            cascade=m if x["route"] else d,
            random=m if x["random"] else d,
            historical=selected,
        ).items():
            hits[k].append(bool(p and p["pass"]))
            counts[k + "_delivered"] += p is not None
            counts[k + "_false_public"] += bool(p and p["public"] and not p["pass"])
        counts["routed"] += x["route"]
        counts["routed_success"] += x["route"] and hits["cascade"][-1]
        counts["routed_success_no_examples"] += (
            x["route"] and not r["examples"] and hits["cascade"][-1]
        )
        counts["searched"] += len(e["edits"])
        counts["tested"] += sum(v is not None for v in e["tested"])
        counts["accepted"] += sum(v is True for v in e["tested"])
        counts["local_tasks"] += bool(old.get("candidate"))
        other = [
            p
            for p, q in zip(r["model"], e["proposals"], strict=True)
            if q["code"] != old.get("candidate")
        ]
        hits["nonlocal"].append(any(p["pass"] for p in other))
        hits["matched"].append(
            any(p["pass"] and p["rank"] < len(r["model"]) for p in r["baseline"])
        )
        hits["expanded"].append(
            any(p["pass"] and p["rank"] in r["accepted"] for p in r["baseline"])
        )
        counts["only_nonlocal_outside"] += not hits["expanded"][-1] and any(
            p["pass"] and not p["inside"] for p in other
        )
    tests = {
        k: paired(hits["cascade"], hits[k]) for k in ("model", "det", "random", "historical")
    }
    tests.update(
        {
            f"nonlocal_vs_{k}": paired(hits["nonlocal"], hits[k])
            for k in ("matched", "expanded")
        }
    )
    return dict(
        routes=sha(folder / "routing.json"),
        judgments=sha(folder / "judgments.json"),
        counts=counts,
        correct={k: sum(v) for k, v in hits.items()},
        tests=tests,
    )


if __name__ == "__main__":
    print(json.dumps(audit(Path(sys.argv[1])), indent=2))
