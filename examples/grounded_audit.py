"""Post-hoc sensitivity to answer parsing. Recheck registered seals first."""

import hashlib
import io
import json
import sys
from collections import Counter
from contextlib import redirect_stdout
from pathlib import Path

from examples.grounded_study import COUNTS, corpus, evaluate, numbers, score


def select(call, n, policy):
    values = numbers(call["reply"])
    taken = values[:n] if policy == "first" else values[-n:]
    return dict(call, reply=", ".join(map(str, taken)))


def audit(folder):
    from examples.invariance_score import paired

    with redirect_stdout(io.StringIO()) as buf:
        score(folder)
    report = json.loads(buf.getvalue())
    raw = (folder / "events.jsonl").read_bytes()
    assert hashlib.sha256(raw).hexdigest() == report["seal"]["events"]
    rows = list(map(json.loads, raw.splitlines()))
    out = {}
    for policy in ("first", "last"):
        counts = {k: Counter() for k in COUNTS}
        hits = {"direct": [], "extract": []}
        for (_, meta), e in zip(corpus(), rows, strict=True):
            for arm, key in (("direct", "gold"), ("extract", "fields")):
                call = e["calls"][arm]
                n = len(meta[key])
                selected = select(call, n, policy)
                state = evaluate(selected, meta, arm == "direct")
                counts[meta["family"]][arm + "_" + state] += 1
                hits[arm].append(state == "correct")
        out[policy] = dict(
            counts=counts,
            totals={k: sum(v) for k, v in hits.items()},
            test=paired(hits["extract"], hits["direct"]),
        )
    return dict(registered=report, sensitivity=out)


if __name__ == "__main__":
    print(json.dumps(audit(Path(sys.argv[1])), indent=2))
