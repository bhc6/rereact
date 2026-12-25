"""Descriptive attribution after scoring. Never modifies deliveries or judgments."""

import json
import sys
from collections import Counter
from pathlib import Path

from examples.invariance_data import sha
from examples.invariance_score import paired, read
from examples.mbpp_public import verify
from examples.mbpp_score import ARMS


def audit(folder):
    tasks, events, reg = verify(folder)
    report = read(folder, "report.json")
    rows = read(folder, "deliveries.json")
    judges = read(folder, "judgments.json")
    assert report["public"] == read(folder, "public-seal.json")
    assert report["public"]["deliveries"] == sha(folder / "deliveries.json")
    assert report["public"]["seal"] == sha(folder / "seal.json")
    assert report["registration"] == sha(folder / "registration.json")
    assert len(tasks) == len(judges) == len(rows) == 2 * reg["n"]
    out = dict(judgments=sha(folder / "judgments.json"))
    for offset, key in enumerate(("original", "twin")):
        stats = Counter()
        subset = rows[offset::2]
        hits = {a: [j["hits"][a] for j in judges[offset::2]] for a in ARMS}
        assert report[key]["comparisons"] == {
            a: paired(hits["cascade"], hits[a]) for a in ARMS if a != "cascade"
        }
        for arm in ("model", "cascade"):
            calls = [
                c
                for e, row in zip(events[offset::2], subset, strict=True)
                if arm == "model" or row["route"]
                for c in e["calls"]
            ]
            assert report[key]["costs"][arm] == dict(
                calls=len(calls),
                tokens=sum(
                    c["usage"]["usedInputTokens"] + c["usage"]["usedOutputTokens"]
                    for c in calls
                ),
                ms=sum(c["ms"] for c in calls),
            )
        for r, j, e in zip(subset, judges[offset::2], events[offset::2], strict=True):
            assert r["i"] == e["i"]
            y = j["hits"]
            if not r["route"]:
                assert r["det"] == r["shuffle"] == r["cascade"]
                assert y["det"] == y["cascade"] == y["shuffle"]
            else:
                assert r["cascade"] == r["model"]
                stats["fallback_success"] += y["cascade"]
                stats["fallback_delivered"] += bool(r["cascade"])
                stats["extra_program_success"] += y["det"]
            stats["both_paths_correct"] += y["det"] and y["model"]
            stats["either_path_correct"] += y["det"] or y["model"]
            stats["program_candidates"] += r["probes"]
            stats["combined_budget"] += min(12, r["probes"]) + 4 * int(r["route"])
            stats["fewer_than_16"] += r["probes"] < 16
            stats["length"] += sum(c["stop"] == "length" for c in e["calls"])
            for arm in ARMS:
                stats[arm + "_false_pass"] += bool(r[arm]) and not y[arm]
        for arm in ARMS:
            assert report[key]["delivered"][arm] == sum(bool(r[arm]) for r in subset)
            assert report[key]["correct"][arm] == sum(
                j["hits"][arm] for j in judges[offset::2]
            )
        out[key] = stats
    out["both_versions"] = {
        a: sum(
            j1["hits"][a] and j2["hits"][a]
            for j1, j2 in zip(judges[::2], judges[1::2], strict=True)
        )
        for a in ARMS
    }
    return out


if __name__ == "__main__":
    print(json.dumps(audit(Path(sys.argv[1])), indent=2))
