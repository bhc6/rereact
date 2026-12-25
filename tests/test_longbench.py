"""LongBench v2 domain pack: chunking, option-aware extraction, letter answers.

The pack is a thin subclass of LongMemDomain, so the splitting and grounding
tests in test_longmem.py cover it too. What is tested here is only what
differs: how a plain document becomes passages, that the leaf is shown the
options, and that the root always produces a letter.
"""

from __future__ import annotations

import pytest

from rereact.context import UNTRUSTED_TEXT
from rereact.domains.longbench import LongBenchDomain, LongBenchState, chunk
from rereact.domains.longmem import NODE_SESSION, NODE_SPAN


@pytest.fixture
def domain() -> LongBenchDomain:
    return LongBenchDomain()


def doc(paras: int = 40, words: int = 120) -> str:
    return "\n\n".join(f"Paragraph {i}. " + "word " * words for i in range(paras))


def state(text: str | None = None, **kw) -> LongBenchState:
    return LongBenchState(
        question="which is it?",
        choices={"A": "alpha", "B": "beta", "C": "gamma", "D": "delta"},
        sessions=chunk(text if text is not None else doc(), kw.pop("size", 6000)),
        session_chars=kw.pop("session_chars", 6000),
    )


# -- chunking -----------------------------------------------------------


def test_chunking_loses_no_text():
    """The rule everywhere in this project: oversized input is split, never
    clipped. A chunker that drops a paragraph is a silent loss no verifier
    above it can see."""
    text = doc(40, 120)
    joined = " ".join(c.render() for c in chunk(text, 4000))
    for i in range(40):
        assert f"Paragraph {i}." in joined, f"paragraph {i} reached no chunk"


def test_chunks_respect_the_size_budget():
    chunks = chunk(doc(40, 60), 4000)
    assert len(chunks) > 1
    # Every chunk but an unavoidable oversized paragraph stays under budget.
    assert all(c.size() <= 4000 * 1.5 for c in chunks)


def test_a_paragraph_larger_than_the_budget_is_split_not_dropped():
    """A single paragraph can exceed the budget -- minified code, one long
    JSON line, a table with no blank lines. It gets cut at character
    boundaries rather than kept whole, because a bounded prompt has to be
    guaranteed and there is nothing else to split on.

    The cost is that a quote spanning a cut fails the grounding check. That
    fails *safe*: a real quote is rejected, never a fabricated one accepted.
    """
    huge = "x" * 50_000
    chunks = chunk(f"short intro\n\n{huge}\n\ntail", 6000)
    assert all(c.size() <= 6100 for c in chunks), "a chunk exceeded the budget"
    rebuilt = "".join(c.render() for c in chunks)
    assert rebuilt.count("x") == 50_000, "characters were lost in the split"
    assert "short intro" in rebuilt and "tail" in rebuilt


def test_empty_input_still_yields_one_passage():
    assert len(chunk("", 6000)) == 1


def test_chunk_boundaries_fall_on_paragraph_breaks():
    chunks = chunk(doc(20, 100), 3000)
    for c in chunks:
        assert not c.render().startswith("word "), "a chunk began mid-paragraph"


# -- structure (inherited, verified it still holds) ---------------------


def test_a_big_document_does_not_fit_and_splits(domain):
    st = state(doc(200, 120))
    root = domain.root("q", st)
    assert domain.fits(root, st) is False
    kids = domain.decompose(root, st, None)
    assert len(kids) <= domain.max_fan_out
    assert kids[0].node_type in (NODE_SPAN, NODE_SESSION)


def test_undated_passages_render_without_an_empty_date_marker():
    c = chunk("hello world", 6000)[0]
    assert not c.render().startswith("[]")
    assert "hello world" in c.render()


# -- option-aware extraction -------------------------------------------


def test_the_leaf_is_shown_all_four_options(domain):
    st = state()
    prompt = domain._extract_prompt(st, "", "some excerpt")
    for letter, text in (("A", "alpha"), ("B", "beta"), ("C", "gamma"), ("D", "delta")):
        assert f"({letter}) {text}" in prompt
    assert "some excerpt" in prompt
    assert "NOT answering" in prompt, "the leaf must extract, not answer"


def test_the_leaf_is_told_an_empty_result_is_fine(domain):
    """Most excerpts of a 2M-character document are irrelevant. A leaf that
    believes it must find something will invent it."""
    assert "empty list" in domain._extract_prompt(state(), "", "x")


# -- answering ----------------------------------------------------------


class Replies:
    def __init__(self, *texts: str):
        self.texts = list(texts)
        self.prompts: list[str] = []

    def complete(self, prompt, **kw):
        self.prompts.append(prompt)

        class R:
            text = self.texts.pop(0) if self.texts else "{}"

        return R()


def test_the_root_answers_with_a_letter(domain):
    st = state()
    st.evidence = [{"date": "", "quote": "the beta variant was chosen"}]
    assert domain.answer(st, Replies('{"answer": "B"}')) == "B"


def test_a_parenthesised_or_wordy_reply_still_yields_a_letter(domain):
    for reply, want in (
        ('{"answer": "(C)"}', "C"),
        ('{"answer": "The correct answer is D"}', "D"),
        ('{"answer": "A) alpha"}', "A"),
        ('{"answer": "B"}', "B"),
    ):
        st = state()
        st.evidence = [{"date": "", "quote": "q"}]
        assert domain.answer(st, Replies(reply)) == want, reply


def test_an_ambiguous_reply_is_scored_wrong_not_guessed(domain):
    """The parser grades my own system, so it must fail toward understating
    it. Returning "" is a wrong answer; substituting a fixed letter would
    quietly harvest the 19% of LongBench v2 answers that are "A"."""
    from rereact.domains.longbench import parse_letter

    assert parse_letter('{"answer": "maybe A or B"}') is None
    st = state()
    st.evidence = [{"date": "", "quote": "q"}]
    assert domain.answer(st, Replies('{"answer": "maybe A or B"}')) == ""


def test_no_evidence_still_asks_for_an_answer(domain):
    """There is always exactly one correct option, so the root must still
    answer when the leaves found nothing -- abstaining scores the same as
    being wrong while giving up what a guess is worth."""
    st = state()
    st.evidence = []
    provider = Replies('{"answer": "C"}')
    assert domain.answer(st, provider) == "C"
    assert "answer from the question alone" in provider.prompts[0]


def test_a_broken_reply_scores_wrong_rather_than_guessing(domain):
    st = state()
    st.evidence = [{"date": "", "quote": "q"}]
    assert domain.answer(st, Replies("not json")) == ""


def test_duplicate_quotes_are_collapsed_before_answering(domain):
    st = state()
    st.evidence = [
        {"date": "", "quote": "the same line"},
        {"date": "", "quote": "The  same   line"},
        {"date": "", "quote": "a different line"},
    ]
    provider = Replies('{"answer": "A"}')
    domain.answer(st, provider)
    assert provider.prompts[0].count("same line") == 1


def test_satisfies_the_domain_protocol(domain):
    from rereact.domain import DomainPack

    assert isinstance(domain, DomainPack)


def test_both_prompts_frame_the_document_as_data(domain):
    st = state()
    provider = Replies('{"answer": "A"}')
    domain.answer(st, provider)
    assert UNTRUSTED_TEXT in provider.prompts[0]
    assert UNTRUSTED_TEXT in domain._extract_prompt(st, "", "x")
