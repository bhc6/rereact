"""Post-hoc paired question contrast, with no fitted threshold."""

import json
import math
import sys
from pathlib import Path


def read_log(path):
    data = path.read_bytes()
    lines = data.decode("utf-16" if data.startswith(b"\xff\xfe") else "utf-8").splitlines()
    values = []
    for line in lines:
        if line.startswith("MARGINS "):
            _, start, batch = line.split(" ", 2)
            assert int(start) == len(values)
            row = json.loads(batch)
            assert len(row) == 64 and all(map(math.isfinite, row))
            values.extend(row)
    assert len(values) == 2048
    return values


def analyze(values):
    direct = []
    contrast = []
    for i in range(0, len(values), 8):
        group = values[i : i + 8]
        assert len(group) == 8
        direct.append(
            [x * s > 0 for x, s in zip(group, [1, -1, 1, -1, -1, 1, -1, 1], strict=True)]
        )
        contrast.append(
            [(group[j] - group[j + 1]) * (1 if j < 4 else -1) > 0 for j in range(0, 8, 2)]
        )
    return dict(
        positive=sum(x > 0 for x in values),
        direct=sum(map(sum, direct)),
        direct_groups=sum(map(all, direct)),
        contrast=sum(map(sum, contrast)),
        contrast_groups=sum(map(all, contrast)),
        ties=sum(x == y for x, y in zip(values[::2], values[1::2], strict=True)),
    )


if __name__ == "__main__":
    print(json.dumps(analyze(read_log(Path(sys.argv[1]))), indent=2))
