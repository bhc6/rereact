"""Post-hoc paired stability. No answers enter matching, routing or generation."""

import hashlib
import json
import re
from collections import Counter
from pathlib import Path

from examples.envelope_study import corpus
from examples.invariance_data import sha


def cell(left, right, gold):
    def state(value):
        if value is None:
            return "absent"
        return "hit" if value == gold else "miss"

    return state(left) + "_" + state(right)


def roots(rows, calls, prefix):
    out = {}
    for i in range(4):
        block = rows[4 * i : 4 * i + 4]
        answer = calls[f"{prefix}r{i}"]
        ids = re.findall(r"\bP[0-9]{3}\b", answer["reply"])
        if (
            answer["stop"] == "stop"
            and len(ids) == 4
            and all(code in row for row, code in zip(block, ids, strict=True))
        ):
            out.update(zip(block, ids, strict=True))
    return out


def receipts(folder):
    from examples.invariance_score import read

    seal = read(folder, "seal.json")
    assert seal == read(Path("docs"), "envelope-aggregates.json")["seal"]
    assert seal["events"] == sha(folder / "events.jsonl")
    assert seal["registration"] == sha(folder / "registration.json")
    assert read(folder, "registration.json")["input"] == sha(folder / "input.json")
    assert read(folder, "input.json") == [doc for doc, _ in corpus()]
    events = map(json.loads, (folder / "events.jsonl").read_bytes().splitlines())
    total = Counter()
    changed_docs = 0
    for i, ((doc, gold), event) in enumerate(zip(corpus(), events, strict=True)):
        assert event["i"] == i and event["registration"] == seal["registration"]
        rows = [x for x in doc.splitlines() if x.startswith("Receipt: ")]
        assert len(set(rows)) == len(rows) == 16
        shuffled = sorted(rows, key=lambda x: hashlib.sha256((str(i) + x).encode()).digest())
        a = roots(rows, event["calls"], "")
        b = roots(shuffled, event["calls"], "s")
        counts = Counter(cell(a.get(x), b.get(x), y) for x, y in zip(rows, gold, strict=True))
        total.update(counts)
        changed_docs += bool(counts["hit_miss"] + counts["miss_hit"])
    return dict(rows=total, changed_docs=changed_docs)


def functions(folder, *, sources=None):
    from examples.invariance_score import read
    from examples.mbpp_audit import audit

    assert (
        audit(folder, sources=sources)
        == read(Path("docs"), "mbpp-cascade-aggregates.json")["audit"]
    )
    tasks = read(folder, "input.json")
    rows = read(folder, "deliveries.json")
    judges = read(folder, "judgments.json")
    out = {}
    for arm in ("det", "model", "cascade"):
        counts = Counter()
        for i in range(0, len(rows), 2):
            a, b = tasks[i : i + 2]
            assert (a["version"], b["version"], a["id"]) == ("original", "twin", b["id"])
            pair = [judges[j]["hits"][arm] if rows[j][arm] else None for j in (i, i + 1)]
            counts[cell(*pair, True)] += 1
        out[arm] = counts
    return out


def study(*, sources=None):
    return dict(
        receipts=receipts(Path("results/envelope-1")),
        functions=functions(Path("results/mbpp-pilot-1"), sources=sources),
    )


if __name__ == "__main__":
    from examples.repair_snapshot import snapshot

    print(json.dumps(study(sources=snapshot()), indent=2))
