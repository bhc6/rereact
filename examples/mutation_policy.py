"""Development-only policy replay. Select ranks before loading any hidden judgments."""

import json
import random
import sys
from pathlib import Path

from examples.invariance_data import sha

SEED = 251227


def decide(events):
    out = []
    for e in events:
        has = e["examples"] > 0
        det = next((i for i, x in enumerate(e["tested"]) if x is True), None)
        model = next(
            (i for i, x in enumerate(e["proposals"]) if not has or x["status"] is True), None
        )
        out.append(dict(i=e["i"], det=det, model=model, route=det is None))
    random_routes = random.Random(SEED).sample(range(len(out)), sum(x["route"] for x in out))
    for x in out:
        x["random"] = x["i"] in random_routes
    return out


def freeze(folder):
    seal = json.loads((folder / "seal.json").read_bytes())
    assert sha(folder / "events.json") == seal["events"]
    with (folder / "routing.json").open("x") as f:
        json.dump(
            dict(
                seal=seal,
                policy=sha(__file__),
                rows=decide(json.loads((folder / "events.json").read_bytes())),
            ),
            f,
        )


if __name__ == "__main__":
    freeze(Path(sys.argv[1]))
