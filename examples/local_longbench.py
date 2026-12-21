"""Run local Qwen on the exact blind LongBench items used for the online comparison."""

from __future__ import annotations

import argparse
import hashlib
import time
from pathlib import Path

from examples.local_gpu import model, monitor
from examples.paired_longbench import (
    FIELDS,
    PROTOCOL,
    answer,
    digest,
    extract,
    holdout,
    manifest,
    paired,
    read,
    save,
    summary,
)
from rereact.errors import ProviderError

PLAN = "554dc29ab8c20d9a0d2a730f88552f4178e674ffd44430fd6b4068738fa622e9"
WEIGHTS = "9465e63a22add5354d9bb4b99e90117043c7124007664907259bd16d043bb031"


class SerialMeter:
    def __init__(self, provider):
        self.provider = provider
        self.model_id = provider.model_id
        self.stats = dict(calls=0, input=0, cached=0, output=0, peak=1, errors=0, overflow=0)

    def complete(self, prompt, **kwargs):
        with self.provider.lock:
            if self.stats["calls"] >= PROTOCOL["max_calls"]:
                self.stats["errors"] += 1
                raise ProviderError("Call budget exhausted")
            self.stats["calls"] += 1
        try:
            reply = self.provider.complete(prompt, limit=PROTOCOL["max_output"])
        except ProviderError as error:
            with self.provider.lock:
                self.stats["errors"] += 1
                self.stats["overflow"] += int(str(error) == "context")
            raise
        with self.provider.lock:
            for key in ("input", "output"):
                self.stats[key] += reply.raw[key]
        return reply


def run(directory, output, runtime, structured=False):
    plan = read(directory / "manifest.json")
    if digest(plan) != PLAN:
        raise ValueError("Expected the published 48-item holdout")
    weights = runtime / "Qwen3-0.6B-Q8_0.gguf"
    with weights.open("rb") as stream:
        hasher = hashlib.sha256()
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            hasher.update(block)
    if hasher.hexdigest() != WEIGHTS:
        raise ValueError("Unexpected model")
    output.mkdir(parents=True, exist_ok=True)
    protocol = {"manifest": PLAN, "weights": WEIGHTS, "structured": structured}
    identity_file = output / "protocol.json"
    if identity_file.exists():
        if read(identity_file) != protocol:
            raise ValueError("Use a separate directory per protocol")
    elif any(output.iterdir()):
        raise ValueError("Use a new output directory")
    else:
        save(identity_file, protocol)
    with monitor() as samples, model(runtime, weights, 32768, structured) as provider:
        print(provider.details, flush=True)
        provider.complete("Reply with 1.")
        for index, meta in enumerate(plan["items"]):
            identity = meta["id"]
            item = read(directory / (identity + ".json"))
            if set(item) != set(FIELDS) or digest(item) != identity:
                raise ValueError("Changed input")
            arms = ("local", "local_recursive")
            for arm in (arms if index % 2 == 0 else reversed(arms)):
                path = output / f"{identity}.{arm}.json"
                if path.exists():
                    continue
                meter = SerialMeter(provider)
                start = time.monotonic()
                source, counts = item["context"], {}
                if arm == "local_recursive":
                    source, _, counts = extract(item, meter, False)
                row = answer(item, arm, source, meter, start)
                save(path, {**row, **counts})
                print(index + 1, arm, row["seconds"], row["input"], row["output"],
                      row["overflow"], max(samples), flush=True)
                save(output / "device.json", {**provider.details, "weights": WEIGHTS,
                     "baseline_mib": samples[0], "peak_mib": max(samples), "samples": len(samples)})


def score(directory, output, data):
    rows = holdout(read(data), 48)
    if digest(manifest(rows)) != PLAN:
        raise ValueError("Wrong dataset")
    trials = {}
    for arm in ("local", "local_recursive", "flash", "recursive", "pro"):
        group = trials[arm] = []
        for meta, reference in zip(manifest(rows)["items"], rows, strict=True):
            identity = meta["id"]
            root = output if arm.startswith("local") else directory
            row = read(root / f"{identity}.{arm}.json")
            if row["id"] != identity or row["arm"] != arm:
                raise ValueError("Unpaired trial")
            prediction = row.pop("answer")
            row.pop("ablation", None)
            group.append({**row, "correct": prediction == reference["answer"], "missing": not prediction})
    results = {"device": read(output / "device.json"), "manifest": PLAN,
               "structured": read(output / "protocol.json")["structured"]}
    for name, arms in (("all_supported", ["local_recursive", "flash", "recursive", "pro"]),
                       ("fits_local_direct", list(trials))):
        indices = [index for index in range(len(rows))
                   if all(not trials[arm][index]["errors"] for arm in arms)]
        groups = {arm: [trials[arm][index] for index in indices] for arm in arms}
        if not indices:
            continue
        results[name] = {
            "summary": {arm: summary(group) for arm, group in groups.items()},
            "local_recursive_vs": {arm: paired(groups["local_recursive"], group)
                                   for arm, group in groups.items() if arm != "local_recursive"},
        }
        print(name, {arm: result["correct"] for arm, result in results[name]["summary"].items()}, len(indices))
    results["overflow"] = {arm: sum(row.get("overflow", 0) for row in group)
                           for arm, group in trials.items()}
    save(output / "score.json", results)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=("run", "score"))
    parser.add_argument("directory", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--data", type=Path)
    parser.add_argument("--structured", action="store_true")
    parser.add_argument("--runtime", type=Path, default=Path("results/local-llm"))
    args = parser.parse_args()
    if args.phase == "run" and not args.data:
        run(args.directory, args.output, args.runtime, args.structured)
    elif args.phase == "score" and args.data:
        score(args.directory, args.output, args.data)
    else:
        parser.error("Only score requires and accepts --data")


if __name__ == "__main__":
    main()
