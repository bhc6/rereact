"""Post-hoc control for combining two pools versus preferring either one."""

import json
import sys
from collections import Counter
from pathlib import Path

from examples.invariance_data import sha
from examples.invariance_score import paired, read
from examples.mutation_audit import audit


def compare(folder, *, sources=None):
    study = audit(folder, sources=sources)
    assert study == read(folder, "audit.json")
    history = Path("results/public-ablation-1/code")
    assert (
        sha(history / "report.json") == read(folder, "registration.json")["historicalReport"]
    )
    costs = {x["id"]: x for x in read(history, "report.json")["rows"] if x["arm"] == "extra"}
    counts = Counter()
    scores = {
        k: []
        for k in (
            "det_first",
            "pool_first",
            "det_only",
            "pool_only",
            "both_oracle",
            "no_local",
            "det_no_abstain",
        )
    }
    observed = Counter()
    for e, j, r, local in zip(
        read(folder, "events.json"),
        read(folder, "judgments.json"),
        read(folder, "routing.json")["rows"],
        read(Path("results"), "contrast-node24-a/events.json"),
        strict=True,
    ):
        d = next((p for p in j["baseline"] if p["rank"] == r["det"]), None)
        m = j["model"][r["model"]] if r["model"] is not None else None
        no_local = next(
            (
                v
                for v, p in zip(j["model"], e["proposals"], strict=True)
                if (not e["examples"] or v["public"]) and p["code"] != local.get("candidate")
            ),
            None,
        )
        raw = next((p for p in j["baseline"] if p["rank"] == 0), None)
        if d and m:
            observed[f"det{int(d['pass'])}_pool{int(m['pass'])}"] += 1
        choices = dict(
            det_first=d or m,
            pool_first=m or d,
            det_only=d,
            pool_only=m,
            both_oracle=d if d and d["pass"] else m,
            no_local=d or no_local,
            det_no_abstain=d or raw,
        )
        for k, p in choices.items():
            scores[k].append(bool(p and p["pass"]))
            counts[k + "_delivered"] += p is not None
        for k in ("tokens", "calls", "ms"):
            counts["all_pool_" + k] += costs[j["id"]][k]
            if not d:
                counts["fallback_pool_" + k] += costs[j["id"]][k]
        if e["examples"]:
            n = r["det"] + 1 if d else len(e["tested"])
            counts["det_first_probes"] += n
            if not m:
                counts["pool_first_probes"] += n
    n = len(scores["det_first"])
    fraction = study["counts"]["routed"] / n
    hits = {k: sum(v) for k, v in scores.items()}
    assert hits["det_first"] == study["correct"]["cascade"]
    return dict(
        correct=hits,
        counts=counts,
        both_available=observed,
        random_routing_expectation=hits["pool_only"] * fraction
        + hits["det_only"] * (1 - fraction),
        random_priority_expectation=(hits["det_first"] + hits["pool_first"]) / 2,
        order_test=paired(scores["det_first"], scores["pool_first"]),
    )


if __name__ == "__main__":
    print(json.dumps(compare(Path(sys.argv[1])), indent=2))
