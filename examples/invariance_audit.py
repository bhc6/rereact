"""Exploratory paired-question and label controls on the sealed runs."""
import json
from collections import Counter
from pathlib import Path

from examples.invariance_budget import extract
from examples.invariance_data import DOMAINS
from examples.invariance_score import decode, paired, sealed, transfer_keys


def alignment(pairs):
    """Swapping the two predictions preserves their marginal distribution exactly."""
    aligned, swapped = [], []
    changes = same = 0
    for (a, b), (x, y) in pairs:
        assert x != y
        if a is not None and b is not None:
            changes += a != b
            same += a == b
        aligned.append(a == x and b == y)
        swapped.append(a == y and b == x)
    return dict(changes=changes, same=same, aligned=sum(aligned), swapped=sum(swapped),
                test=paired(aligned, swapped))


def questions(rows, arm, parsed=False):
    key = arm in ("key", "fullKey")
    pairs = []
    for a, b in zip(rows[::2], rows[1::2], strict=True):
        assert a[0]["id"][:-1] == b[0]["id"][:-1]
        calls = [r[2][arm] for r in (a, b)]
        gold = [r[1]["key" if key else "value"] for r in (a, b)]
        pred = [extract(c, 4 if key else 0)[1] if parsed else c["reply"] for c in calls]
        pairs.append((pred, gold))
    return alignment(pairs)


def labels(rows, gold):
    counts = Counter()
    for task, order, calls in rows:
        raw = {k: calls[k]["reply"] for k in ("flat", "flip", "rename", "both")}
        choices = {k: decode(v, order, k in ("rename", "both")) for k, v in raw.items()}
        assert None not in choices.values()
        counts["n"] += 1
        counts["fixed_letter"] += len(set(raw.values())) == 1
        counts["fixed_candidate"] += len(set(choices.values())) == 1
        if choices["flat"] == choices["flip"]:
            counts["stable"] += 1
            counts["stable_but_rename_changes"] += choices["flat"] != choices["rename"]
            counts["stable_wrong"] += choices["flat"] not in gold[task["id"]]
    return dict(counts)


def main():
    out = {}
    for suffix in ("a", "long", "c"):
        data = [r for r in sealed(Path("results/invariance-" + suffix)) if "-test-" in r[0]["id"]]
        arms = ["key", "flat", "split"]
        if suffix == "c":
            arms.extend(["fullKey", "digits", "splitDigits"])
        out[suffix] = {}
        for family in (*DOMAINS, "pooled"):
            rows = [r for r in data if family == "pooled" or r[0]["id"].startswith(family + "-")]
            out[suffix][family] = {k: questions(rows, k, suffix != "c") for k in arms}
    transfer = list(sealed(Path("results/invariance-transfer-c"), True))
    gold = transfer_keys()
    out["labels"] = {d: labels([r for r in transfer if r[0]["id"].startswith(d + "/")], gold)
                     for d in ("bfcl", "long", "js")}
    print(json.dumps(out, sort_keys=True, indent=2))


if __name__ == "__main__":
    main()
