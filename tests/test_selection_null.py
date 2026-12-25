import re
from collections import Counter

from examples.selection_null import corpus, grams


def test_balanced_layout_and_surface_ties():
    items = list(corpus())
    assert len({t["id"] for t, _ in items}) == len(items) == 200
    balance = Counter()
    for t, answer in items:
        a, b = t["choices"]
        assert a != b
        assert Counter(re.findall(r"\w+", a)) == Counter(re.findall(r"\w+", b))
        for n in range(1, 6):
            assert grams(a, n) == grams(b, n)
        x, y = re.findall(r"\w+-001", t["question"])
        balance[t["id"].split("/")[0], answer, x < y] += 1
    assert len(balance) == 20 and set(balance.values()) == {10}


def test_order_copy_shortcut_is_a_perfect_control():
    for t, answer in corpus():
        order = re.findall(r"\w+-001", t["question"])
        assert len(order) == 2
        assert [re.findall(r"\w+-001", c) == order for c in t["choices"]] == [answer == 0, answer == 1]
