from examples.envelope_batch import prompts
from examples.envelope_margins import analyze
from examples.envelope_study import corpus, summary


def test_paired_contrast():
    assert len(list(prompts())) == 2048
    assert analyze([9, 5, 8, 6, 5, 7, 6, 8]) == dict(
        positive=8, direct=4, direct_groups=0, contrast=4, contrast_groups=1, ties=0
    )
    assert analyze([1] * 8)["contrast"] == 0


def test_distinct_receipts():
    sizes = set()
    for doc, expected in corpus():
        rows = [row for row in doc.splitlines() if row.startswith("Receipt: ")]
        assert len(rows) == len(expected) == 16
        assert all(code in row for code, row in zip(expected, rows, strict=True))
        sizes.add(len(set(expected)))
        assert summary(expected) == summary(expected[::-1] * 2)
    assert len(sizes) > 1


def test_program_summary_accepts_one_shot_iterators():
    from examples.envelope_audit import summary as audited

    assert audited(iter(["P456", "P123", "P456"])) == "P123 P456 COUNT 2"


def test_confirmatory_alignment_and_ties():
    from examples.contrast_transfer import evaluate, groups, prompts

    g = next(groups())
    assert len(prompts()) == 4800
    assert all(evaluate(g, [2, 1, 0, 0, 1, 1] * 2 + [1, 2, 0, 0, 1, 1] * 2)["contrast"])
    assert not any(evaluate(g, [0] * 24)["contrast"])
