"""Post-hoc timeout audit. Recheck only indeterminate hidden rows without rerouting."""

import ast
import json
import sys
from pathlib import Path
from unittest.mock import patch

from examples import mbpp_sandbox
from examples.invariance_score import read
from examples.mbpp_audit import audit
from examples.mbpp_score import ARMS
from examples.mbpp_space import rename
from examples.mbpp_study import dataset


def recheck(folder):
    audit(folder)
    raw = {x["task_id"]: x for x in dataset()}
    worker = mbpp_sandbox.WORKER.replace("timeout=.7", "timeout=15")
    assert worker != mbpp_sandbox.WORKER
    changes = []
    with patch.object(mbpp_sandbox, "WORKER", worker), mbpp_sandbox.Sandbox() as box:
        for t, r, j in zip(
            read(folder, "input.json"),
            read(folder, "deliveries.json"),
            read(folder, "judgments.json"),
            strict=True,
        ):
            if not j["unknown"]:
                continue
            source = raw[t["id"]]
            ref = ast.unparse(ast.parse(source["code"]))
            tests = source["test_list"][1:]
            if t["version"] == "twin":
                ref, tests = rename(ref, tests)
            codes = list(dict.fromkeys([ref] + [r[k] for k in ARMS if r[k]]))
            result = dict(zip(codes, box.check(codes, t["imports"], tests), strict=True))
            changes.append(
                dict(
                    i=r["i"],
                    valid=result[ref],
                    unknown=sum(v is None for v in result.values()),
                    gains={
                        k: int(result[ref] is True and result.get(r[k]) is True)
                        - int(j["hits"][k])
                        for k in ARMS
                    },
                )
            )
    return changes


if __name__ == "__main__":
    print(json.dumps(recheck(Path(sys.argv[1])), indent=2))
