import random

import pytest

from examples.adapter_evaluation import ATTEMPTS, assess, cases, summarize


def test_blind_split_excludes_training_and_loss_evaluation_coefficients():
    seen = set()
    for seed, count in [(17, 24), (99, 8)]:
        rng = random.Random(seed)
        for _ in range(count):
            seen.add(f"{rng.randint(2, 9)} * x + {rng.randint(1, 16)}")
    tasks = list(cases(seen))
    assert len({item["id"] for item, _ in tasks}) == 48
    for item, hidden in tasks:
        assert not {value for value, _ in hidden} & {0, 1, 4}
        assert all(f"({value})" not in item["prompt"] for value, _ in hidden)
        bias = int(item["prompt"].splitlines()[1].split()[-1])
        factor = int(item["prompt"].splitlines()[2].split()[-1]) - bias
        assert f"{factor} * x + {bias}" not in seen
        variable = "x ** 2" if item["family"] == "quadratic" else "x"
        assert assess(f"{factor} * {variable} + {bias}", hidden)


@pytest.mark.parametrize("text", ["x ** 200", "x ** 2 ** 2", "__import__('os')", "x[0]", "x()", "x\nx",
                                  "x" * 129, "x +", "x # comment", "x if x else 1", "1 / 0"])
def test_probe_refuses_unsupported_output(text):
    assert assess(text, [(1, 1)]) is None


def test_coverage_does_not_credit_greedy_failure():
    tasks = list(cases(set()))
    answers = {arm: {} for arm in ("base", "adapter")}
    for item, _ in tasks:
        bias = int(item["prompt"].splitlines()[1].split()[-1])
        factor = int(item["prompt"].splitlines()[2].split()[-1]) - bias
        answers["base"][item["id"]] = ["x"] * ATTEMPTS
        answers["adapter"][item["id"]] = ["?", f"x * {factor} + {bias}", "x", "x"]
    result = summarize(tasks, answers)
    assert result["same"]["adapter"] == dict(parsed=0, passed=0, covered=16, unique=48)
    assert result["quadratic"]["adapter"]["covered"] == 0
    assert result["same"]["greedy"]["wins"] == 0
    answers["base"][tasks[-1][0]["id"]].pop()
    with pytest.raises(ValueError, match="Incomplete"):
        summarize(tasks, answers)
