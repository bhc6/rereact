"""Exploratory question crossover. Replay both prompt families on one backend."""

import json
import sys
from pathlib import Path

from examples import contrast_transfer as new
from examples import envelope_batch as old
from examples.envelope_margins import analyze
from examples.invariance_data import sha


def prompts():
    simple = list(old.prompts())
    plain = ["Which parcel arrived?", "Which parcel is still pending?"]
    cases = [
        simple,
        [p.replace(plain[i % 2], new.QUESTIONS[i % 2]) for i, p in enumerate(simple)],
    ]
    for qs in [plain, new.QUESTIONS]:
        cases.append(
            [f"{s} {q} Answer only A or B." for g in new.groups() for s, _, _ in g for q in qs]
        )
    return sum(cases, [])


def prepare(folder):
    folder.mkdir()
    p = folder / "input.json"
    p.write_bytes(json.dumps(prompts()).encode())
    reg = dict(
        input=sha(p),
        hashes={f: sha(f) for f in new.PLAN["files"] + ["examples/contrast_cross.py"]},
    )
    (folder / "registration.json").write_bytes(json.dumps(reg).encode())


def score(folder):
    def read(name):
        return json.loads((folder / name).read_bytes())

    seal = read("seal.json")
    assert seal == dict(
        registration=sha(folder / "registration.json"), events=sha(folder / "events.json")
    )
    reg = read("registration.json")
    assert reg["input"] == sha(folder / "input.json") and read("input.json") == prompts()
    assert all(sha(f) == h for f, h in reg["hashes"].items())
    m = read("events.json")
    assert len(m) == 7296
    print(
        json.dumps(
            dict(
                seal=seal,
                cells=[
                    analyze(m[a:b])
                    for a, b in [(0, 2048), (2048, 4096), (4096, 5696), (5696, 7296)]
                ],
            ),
            indent=2,
        )
    )


if __name__ == "__main__":
    {"prepare": prepare, "score": score}[sys.argv[1]](Path(sys.argv[2]))
