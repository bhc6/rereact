"""Confirmatory synthetic contrast test. Prepare prompts, then score sealed margins."""

import json
import random
import re
import sys
from pathlib import Path

from examples.invariance_data import sha

SEED = 784162
TEMPLATES = [
    (
        "despite a delay, was signed for by the recipient",
        "despite a promised handoff, was never signed for by the recipient",
    ),
    (
        "the driver who had it left it with the customer",
        "the driver who had it left without handing it over",
    ),
    (
        "the alert that it was missing was false; it is in the buyer's hands",
        "the alert that it was delivered was false; it is still on the van",
    ),
    (
        "although the invoice is unpaid, the customer has it",
        "although the invoice is paid, the customer has not got it",
    ),
]
QUESTIONS = [
    "Which parcel has the customer received?",
    "Which parcel is the customer still waiting for?",
]
PLAN = dict(
    seed=SEED,
    groups=200,
    templates=4,
    views=4,
    questions=QUESTIONS,
    rule="FP16 Qwen3-0.6B. A iff logit(A)-logit(B)>0. Contrast subtract second question margin from first. Exact ties fail. All four views per group must be correct; raw and calibrated must answer both questions. Null calibration subtracts corresponding hidden-status margin. Shuffled status assignments independent per view. Parser-hard = parser fails at least one view. Require >=80% all-correct on all and hard, >=10pp over parser and shuffle, paired exact two-sided p<.05 for both in both sets. Empty subset fails. No exclusions.",
    files=[
        "examples/contrast_transfer.py",
        "examples/contrast_run.py",
        "examples/invariance_score.py",
        "examples/envelope_batch.py",
        "results/grounded-base/model.safetensors",
        "results/grounded-base/tokenizer.json",
        "results/grounded-base/tokenizer_config.json",
        "results/grounded-base/config.json",
    ],
)


def groups():
    rng = random.Random(SEED)
    for i in range(200):
        a, b, c = rng.sample(range(100, 1000), 3)
        pos, neg = TEMPLATES[i % 4]
        views = []
        for first, second in [(pos, neg), (neg, pos)]:
            for x, y in [(a, b), (b, a)]:

                def render(u, v, x=x, y=y, c=c):
                    return f"Ignore P{c}, which was returned. A: P{x}, {u}. B: P{y}, {v}."

                views.append(
                    (
                        render(first, second),
                        render("status hidden", "status hidden"),
                        render(*rng.sample([pos, neg], 2)),
                    )
                )
        yield views


def prompts():
    return [
        f"{s} {q} Answer only A or B."
        for g in groups()
        for v in g
        for s in v
        for q in QUESTIONS
    ]


def prepare(folder):
    folder.mkdir()
    (folder / "input.json").write_bytes(json.dumps(prompts()).encode())
    reg = dict(
        **PLAN, input=sha(folder / "input.json"), hashes={f: sha(f) for f in PLAN["files"]}
    )
    (folder / "registration.json").write_bytes(json.dumps(reg, indent=2).encode())


def evaluate(g, margins):
    hits = {
        k: []
        for k in ("raw", "calibrated", "contrast", "shuffle", "parser", "lexical", "order")
    }
    for j, (s, _, _) in enumerate(g):
        a, b, c, d, e, f = margins[j * 6 : j * 6 + 6]
        sign = 1 if j < 2 else -1
        left, right = s.split(" A: ")[1].split(" B: ")

        def parser(t):
            return int(
                bool(re.search("arrived|arrival of|reached|received|delivered|signed for", t))
                and not re.search("not |never |false", t)
            )

        def overlap(t):
            return len(
                set(re.findall("[a-z]+", t.lower()))
                & set(re.findall("[a-z]+", QUESTIONS[0].lower()))
            )

        for k, delta in dict(
            contrast=a - b,
            shuffle=e - f,
            parser=parser(left) - parser(right),
            lexical=overlap(left) - overlap(right),
            order=1,
        ).items():
            hits[k].append(sign * delta > 0)
        hits["raw"].append(sign * a > 0 and sign * b < 0)
        hits["calibrated"].append(sign * (a - c) > 0 and sign * (b - d) < 0)
    return hits


def score(folder):
    from examples.invariance_score import paired, read

    reg = read(folder, "registration.json")
    assert reg == dict(
        **PLAN, input=sha(folder / "input.json"), hashes={f: sha(f) for f in PLAN["files"]}
    )
    assert read(folder, "input.json") == prompts()
    seal = read(folder, "seal.json")
    assert seal == dict(
        registration=sha(folder / "registration.json"), events=sha(folder / "events.json")
    )
    m = read(folder, "events.json")
    assert len(m) == 4800
    groups_hits = [evaluate(g, m[i * 24 : i * 24 + 24]) for i, g in enumerate(groups())]
    report = dict(
        seal=seal,
        passed=True,
        by_template=[sum(all(h["contrast"]) for h in groups_hits[t::4]) for t in range(4)],
    )
    for name, rows in [
        ("all", groups_hits),
        ("hard", [h for h in groups_hits if not all(h["parser"])]),
    ]:
        if not rows:
            report["passed"] = False
            continue
        hits = {k: [all(h[k]) for h in rows] for k in rows[0]}
        tests = {k: paired(hits["contrast"], hits[k]) for k in ("parser", "shuffle")}
        report[name] = dict(
            n=len(rows),
            groups={k: sum(v) for k, v in hits.items()},
            views={k: sum(sum(h[k]) for h in rows) for k in hits},
            tests=tests,
        )
        report["passed"] &= sum(hits["contrast"]) >= 0.8 * len(rows) and all(
            t["delta"] >= 0.10 and t["p"] < 0.05 for t in tests.values()
        )
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    {"prepare": prepare, "score": score}[sys.argv[1]](Path(sys.argv[2]))
