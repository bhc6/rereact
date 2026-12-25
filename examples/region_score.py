"""One public probe batch per image, then official evaluation of sealed edits."""
import argparse
import json
import shutil
from pathlib import Path

from examples.reach_score import Grader, classify, main, unified
from examples.reach_study import digest, write
from examples.region_probe import probe
from examples.region_report import choose
from examples.span_edit import read, reuse


def evaluate(folder, previous):
    reuse(previous, folder)
    tasks = {t["id"]: t for t in read(folder, "tasks.json")}
    rows = list(map(json.loads, (folder / "samples.jsonl").read_bytes().splitlines()))
    unique = classify(rows, tasks)
    grader = Grader(folder / "grading")
    public = folder / "public"
    public.mkdir(exist_ok=True)
    plan = read(folder, "registration.json")
    for identifier, task in tasks.items():
        if min(shutil.disk_usage(p).free for p in (folder, Path.home())) < 6 * 1024**3:
            raise OSError("Less than 6 GiB free")
        candidates = {tree: code for (owner, tree), code in unique.items() if owner == identifier}
        result = public / (identifier + ".json")
        keep = grader.present(identifier)
        image = grader.image(identifier)
        try:
            if not result.exists():
                if candidates and not keep:
                    grader.client.images.pull(image)
                data = probe(image, task, candidates) if candidates else dict(base=[], candidates={}, seconds=0)
                data["selected"] = {}
                for arm in plan["arms"]:
                    pool = [r for r in rows if r["id"] == identifier and r["arm"] == arm and r["status"] == "graded"]
                    data["selected"][arm] = choose(pool, data["candidates"])
                write(result, data)
            for tree, code in candidates.items():
                patch = unified(task["path"], task["source"], code)
                grader.grade(identifier, tree[:16], patch)
            print(identifier, len(candidates), flush=True)
        finally:
            if not keep and grader.present(identifier):
                grader.client.images.remove(image)
    seal = folder / "public.seal.json"
    hashes = {p.name: digest(p.read_bytes()) for p in sorted(public.glob("*.json"))}
    if not seal.exists():
        write(seal, hashes)
    elif hashes != read(folder, seal.name):
        raise ValueError("Public decisions changed")
    main(folder, 6)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument("previous", type=Path)
    evaluate(**vars(parser.parse_args()))
