"""Complete the four-view comparison with two additional long free responses."""
import json
from collections import Counter
from pathlib import Path

from examples.invariance_budget import extract
from examples.invariance_score import decode, paired, read, sealed, transfer_keys


def evaluate(calls, order, gold):
    names = ("flat", "flip", "rename", "both")
    letters = [extract(calls[k], len(order))[1] for k in names]
    picks = [decode(v, order, i >= 2) for i, v in enumerate(letters)]
    legal = None not in picks
    return dict(n=1, valid=legal, fixed_letter=legal and len(set(letters)) == 1,
                stable=legal and len(set(picks)) == 1, correct=all(p in gold for p in picks),
                rename=picks[2] in gold, both=picks[3] in gold)


def main():
    prior, new, control = [Path("results/invariance-transfer-" + k) for k in ("long", "rotation", "c")]
    assert read(new, "registration.json")["parent"] == read(prior, "seal.json")
    gold = transfer_keys()
    groups = {d: [] for d in ("bfcl", "js", "long")}
    usage = Counter()
    for a, b, c in zip(*(sealed(d, True) for d in (prior, new, control)), strict=True):
        assert a[:2] == b[:2] == c[:2]
        t, order, _ = a
        calls = a[2] | b[2]
        for k, v in calls.items():
            assert v["hash"] == c[2][k]["hash"]
        for v in b[2].values():
            usage.update(calls=1, tokens=v["tokens"], ms=v["ms"])
        groups[t["id"].split("/")[0]].append(
            [evaluate(x, order, gold[t["id"]]) for x in (calls, c[2])])
    output = dict(usage=usage, seal=read(new, "seal.json"))
    for d, rows in groups.items():
        long, control_rows = zip(*rows, strict=True)
        output[d] = dict(free={k: sum(r[k] for r in long) for k in long[0]},
                         contrast=paired([r["correct"] for r in long], [r["correct"] for r in control_rows]))
    print(json.dumps(output, indent=2))


if __name__ == "__main__":
    main()
