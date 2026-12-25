"""Reserve a disjoint file-localization cohort using the reach study eligibility rules."""
import argparse
import json
import time
import urllib.error
import urllib.request
from collections import defaultdict
from pathlib import Path

from examples.reach_study import (
    DATA,
    ROOT,
    SOURCE,
    changed_region,
    digest,
    eligible,
    seen,
    write,
)


def reserve(out, count):
    import duckdb

    if digest(SOURCE.read_bytes()) != DATA:
        raise ValueError("Dataset changed")
    db = duckdb.connect()
    excluded = seen() | {row[0] for row in db.execute("SELECT instance_id FROM 'results/swe-lite.parquet'").fetchall()}
    for path in ROOT.glob("reach-*/registration.json"):
        previous = json.loads(path.read_bytes())
        excluded.update(previous.get("ids", []))
        excluded.update(item["id"] for item in previous.get("considered", []))
    queues = defaultdict(list)
    rows = db.execute("SELECT repo, instance_id, base_commit, problem_statement, patch FROM read_parquet(?)",
                      [str(SOURCE)])
    fields = [field[0] for field in rows.description]
    for values in rows.fetchall():
        row = dict(zip(fields, values, strict=True))
        if row["instance_id"] not in excluded:
            queues[row["repo"]].append(row)
    for queue in queues.values():
        queue.sort(key=lambda row: digest(("span-v1-" + row["instance_id"]).encode()))
    pool = sum(map(len, queues.values()))
    tasks, considered = [], []
    while len(tasks) < count and any(queues.values()):
        for repo in sorted(queues):
            while queues[repo] and len(tasks) < count:
                row = queues[repo].pop(0)
                region = changed_region(row["patch"])
                unit = None
                if region:
                    url = f"https://raw.githubusercontent.com/{repo}/{row['base_commit']}/{region[0]}"
                    for attempt in range(4):
                        try:
                            with urllib.request.urlopen(url, timeout=60) as response:
                                source = response.read().decode("utf8")
                            break
                        except urllib.error.URLError:
                            if attempt == 3:
                                raise
                            time.sleep(2**attempt)
                    if "\r" not in source:
                        unit = eligible(row, source)
                considered.append(dict(id=row["instance_id"], eligible=bool(unit)))
                if unit:
                    tasks.append(dict(id=row["instance_id"], repo=repo, commit=row["base_commit"],
                                      issue=row["problem_statement"], source=source, **unit))
                    print(len(tasks), flush=True)
                    break
    if len(tasks) != count:
        raise ValueError("Insufficient eligible tasks")
    out.mkdir()
    write(out / "tasks.json", tasks)
    write(out / "registration.json", dict(dataset=DATA, pool=pool, excluded=sorted(excluded),
          considered=considered, ids=[task["id"] for task in tasks], input=digest((out / "tasks.json").read_bytes())))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out", type=Path)
    parser.add_argument("--count", type=int, default=20)
    reserve(**vars(parser.parse_args()))
