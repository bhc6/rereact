"""Post-hoc coverage, lexical controls and token counts on sealed selection studies."""
import json
import math
import re
from collections import Counter
from pathlib import Path

from examples.invariance_budget import extract
from examples.invariance_score import decode, sealed, transfer_keys

VIEWS = ("flat", "flip", "rename", "both")


def terms(s):
    return set(re.findall("[a-z0-9]{3,}", re.sub(r"([a-z])([A-Z])", r"\1 \2", s).lower()))


def rank(choices, query, order, weight):
    scores = [math.fsum(weight(w) for w in query & c) for c in choices]
    first, second = sorted(scores, reverse=True)[:2]
    return {order[i] for i, score in enumerate(scores) if score == first}, first - second


def matched_margin(rows, n):
    if not n:
        return 0
    cutoff = sorted((m for m, _ in rows), reverse=True)[n-1]
    above = [p for m, p in rows if m > cutoff]
    ties = [p for m, p in rows if m == cutoff]
    return math.fsum(above) + (n - len(above)) * math.fsum(ties) / len(ties)


def baseline(rows, gold):
    docs = [terms(c) for t, *_ in rows for c in t["choices"]]
    df = Counter(w for doc in docs for w in doc)
    mass = sum(df.values())
    weights = dict(overlap=lambda _: 1, idf=lambda w: math.log(len(docs) / df[w]),
                   incidence=lambda w: math.log(mass / df[w]))
    totals = {k: Counter() for k in weights}
    margins = []
    gates = {f"{budget}_{n}": Counter() for budget in (24, 192) for n in range(1, 5)}
    for t, order, short, long in rows:
        target = gold[t["id"]]
        for budget, calls in [(24, short), (192, long)]:
            picks = set()
            for i, name in enumerate(VIEWS):
                stats = gates[f"{budget}_{i+1}"]
                v = extract(calls[name], len(order))[1]
                picks.add(decode(v, order, i >= 2))
                accepted = None not in picks and len(picks) == 1
                stats["accepted"] += accepted
                stats["correct"] += accepted and bool(picks & target)
                stats["tokens"] += sum(calls[k]["tokens"] for k in VIEWS[:i+1])
        long_stable = accepted
        choices = [terms(c) for c in t["choices"]]
        query = terms(t["question"] + " " + t["context"])
        for name, weight in weights.items():
            winners, margin = rank(choices, query, order, weight)
            if name == "idf":
                margins.append((margin, len(winners & target) / len(winners)))
            stats = totals[name]
            stats["ties"] += len(winners) > 1
            stats["expected"] += len(winners & target) / len(winners)
            if len(winners) == 1:
                stats["unique_correct"] += bool(winners & target)
                stats["unique"] += 1
            if long_stable:
                stats["on_accepted"] += len(winners & target) / len(winners)
    for stats in gates.values():
        stats["idf_matched_expected"] = matched_margin(margins, stats["accepted"])
    return dict(n=len(rows), documents=len(docs), gates=gates, lexical=totals)


def compare(pairs, keys):
    delta, agree = Counter(), 0
    for free, constrained in pairs:
        for k in keys:
            a, b = free[k], constrained[k]
            assert a["hash"] == b["hash"]
            if a["stop"] == "stop" and a["reply"] in list("ABCD"):
                delta[a["tokens"] - b["tokens"]] += 1
                agree += a["reply"] == b["reply"]
    return dict(delta=delta, agree=agree)


def main():
    def batch(suffix):
        return list(sealed(Path("results/invariance-" + suffix), suffix.startswith("transfer")))

    data = []
    pairs = []
    for a, b, c, d in zip(*(batch("transfer-" + k) for k in ("a", "long", "rotation", "c")), strict=True):
        assert a[:2] == b[:2] == c[:2] == d[:2]
        calls = b[2] | c[2]
        assert all(a[2][k]["hash"] == calls[k]["hash"] for k in VIEWS)
        data.append((*a, calls))
        pairs.append((calls, d[2]))
    gold = transfer_keys()
    out = {d: baseline([r for r in data if r[0]["id"].startswith(d + "/")], gold)
           for d in ("bfcl", "long", "js")}
    out["public_tokens"] = compare(pairs, VIEWS)
    out["synthetic_tokens"] = compare(((a[2], b[2]) for a, b in zip(batch("a"), batch("c"), strict=True)),
                                      ("key", "flip"))
    print(json.dumps(out, indent=2))


if __name__ == "__main__":
    main()
