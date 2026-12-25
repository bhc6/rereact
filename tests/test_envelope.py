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
