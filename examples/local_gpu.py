"""Compare flat and recursive execution on one local NVIDIA GPU."""

from __future__ import annotations

import argparse
import json
import subprocess
import threading
from contextlib import contextmanager
from pathlib import Path

from rereact.baselines import flat_baseline
from rereact.bench import grade, ledger_suite
from rereact.capability import CapabilityTable, Ladder, ModelTier
from rereact.concurrency import Parallelism
from rereact.domains.ledger import LedgerDomain
from rereact.errors import ProviderError
from rereact.harness import Harness
from rereact.policy import Budget, RetryPolicy
from rereact.providers.base import Completion


class LocalProvider:
    def __init__(self, process, model_id):
        self.process = process
        self.model_id = model_id
        self.lock = threading.Lock()
        self.details = self.receive()

    def receive(self):
        line = self.process.stdout.readline()
        if not line:
            raise RuntimeError("Local GPU process exited early")
        return json.loads(line)

    def complete(self, prompt, *, system=None, limit=96, **kwargs):
        with self.lock:
            request = {"prompt": prompt, "system": system, "maxTokens": limit}
            self.process.stdin.write(json.dumps(request) + "\n")
            self.process.stdin.flush()
            row = self.receive()
            if row.get("error"):
                raise ProviderError(row["error"])
            return Completion(text=row["text"], model_id=self.model_id, raw=row)


@contextmanager
def monitor():
    command = [
        "nvidia-smi", "--query-gpu=memory.used,memory.free", "--id=0",
        "--format=csv,noheader,nounits", "--loop-ms=200",
    ]
    with subprocess.Popen(command, stdout=subprocess.PIPE, text=True) as sampler:
        recorder = None
        try:
            used, free = map(int, sampler.stdout.readline().split(","))
            if free < 2048:
                raise RuntimeError("Need at least 2048 MiB of free VRAM to start")
            samples = [used]

            def record():
                for line in sampler.stdout:
                    samples.append(int(line.split(",")[0]))

            recorder = threading.Thread(target=record, daemon=True)
            recorder.start()
            yield samples
        finally:
            sampler.terminate()
            if recorder is not None:
                recorder.join(timeout=2)


@contextmanager
def model(runtime, weights, size=2048, structured=False):
    script = Path(__file__).with_suffix(".mjs")
    with subprocess.Popen(
        ["node", script, runtime, weights, str(size), "structured" if structured else "plain"],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf-8",
    ) as process:
        try:
            yield LocalProvider(process, weights.stem)
        finally:
            process.stdin.close()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()


def evaluate(provider, count, interference):
    ladder = Ladder((ModelTier(provider.model_id, 1.0),))
    options = {
        "providers": {provider.model_id: provider},
        "ladder": ladder,
        "budget": Budget(max_depth=5, max_calls=32),
        "retry": RetryPolicy(max_attempts=1),
    }
    systems = {
        "flat": flat_baseline(LedgerDomain(max_batch=1), **options),
        "recursive": Harness(
            domain=LedgerDomain(max_batch=1), capability=CapabilityTable(),
            parallelism=Parallelism(max_workers=2), **options,
        ),
    }
    rows = []
    for task in ledger_suite(count, seed=7, depth=3, interference=interference):
        for name, harness in systems.items():
            report = harness.run(task.prompt, task.make_env())
            stats = report.stats
            row = {
                "task": task.task_id, "system": name, "exact": grade(report, task.truth),
                "verified": report.ok, "calls": stats.calls, "depth": stats.max_depth_reached,
                "splits": stats.decompositions, "seconds": round(stats.seconds, 3),
                "error": report.error,
            }
            print(json.dumps(row), flush=True)
            rows.append({**row, "tree": report.tree()})
    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runtime", type=Path, default=Path("results/local-llm"))
    parser.add_argument("--model", type=Path, default=Path("results/local-llm/Qwen3-0.6B-Q8_0.gguf"))
    parser.add_argument("--output", type=Path, default=Path("results/local-gpu.json"))
    parser.add_argument("--interference", type=int, default=0)
    parser.add_argument("-n", type=int, default=32)
    args = parser.parse_args()
    with monitor() as samples, model(args.runtime, args.model) as provider:
        print(provider.details, flush=True)
        provider.complete("Warm up. Reply with 1.")
        rows = evaluate(provider, args.n, args.interference)
    memory = {"baseline_mib": samples[0], "peak_mib": max(samples), "samples": len(samples)}
    print(memory)
    result = {
        "device": provider.details, "vram": memory, "results": rows,
        "interference": args.interference, "model": provider.model_id, "seed": 7,
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
