"""LongMemEval domain pack: splitting, grounding, and gathering.

The central test is `test_a_long_session_is_split_not_truncated`. An earlier
version of this pack clipped oversized sessions to fit the leaf prompt, which
silently lost a benchmark answer sitting 34% of the way into a 17,929-character
session. Truncating inside a leaf reintroduces exactly the failure the
recursion exists to prevent, one level down where no check above can see it.
"""

from __future__ import annotations

import pytest

from rereact.context import UNTRUSTED_TEXT, GlobalGoal, NodeContext
from rereact.domains.longmem import (
    NODE_CHUNK,
    NODE_HISTORY,
    NODE_SESSION,
    NODE_SPAN,
    LongMemDomain,
    LongMemState,
    Session,
)
from rereact.errors import ProviderError
from rereact.providers.base import parse_json_loose
from rereact.types import NodeResult, Status, TaskNode


@pytest.fixture
def domain() -> LongMemDomain:
    return LongMemDomain()


def sessions(n: int, turns: int = 2, size: int = 40) -> list[Session]:
    return [
        Session(
            date=f"2023/01/{i + 1:02d}",
            turns=tuple(
                ("user" if t % 2 == 0 else "assistant", f"s{i}t{t} " + "x" * size)
                for t in range(turns)
            ),
            session_id=f"sess_{i}",
        )
        for i in range(n)
    ]


def state(n: int = 50, **kw) -> LongMemState:
    return LongMemState(question="what did I say?", sessions=sessions(n, **kw))


def node(kind: str, **inputs) -> TaskNode:
    return TaskNode(node_type=kind, goal="g", inputs=inputs)


# -- structure ----------------------------------------------------------


def test_a_full_history_does_not_fit(domain):
    st = state(50)
    assert domain.fits(domain.root("q", st), st) is False


def test_a_single_session_history_fits(domain):
    st = state(1)
    assert domain.fits(domain.root("q", st), st) is True


def test_fifty_sessions_become_two_levels(domain):
    st = state(50)
    spans = domain.decompose(domain.root("q", st), st, None)
    assert len(spans) == 8
    assert {s.node_type for s in spans} == {NODE_SPAN}

    leaves = [
        leaf for span in spans for leaf in domain.decompose(span, st, None)
    ]
    assert len(leaves) == 50
    assert {leaf.node_type for leaf in leaves} == {NODE_SESSION}
    # Every session is reached exactly once, in order.
    assert [leaf.inputs["index"] for leaf in leaves] == list(range(50))


def test_fan_out_never_exceeds_the_cap(domain):
    st = state(500)
    spans = domain.decompose(domain.root("q", st), st, None)
    assert len(spans) <= domain.max_fan_out
    for span in spans:
        assert len(domain.decompose(span, st, None)) <= 64


def test_a_session_is_a_leaf(domain):
    st = state(4)
    leaf = node(NODE_SESSION, index=0, date=st.sessions[0].date)
    assert domain.signature(leaf, st) is None
    assert domain.fits(leaf, st) is True


# -- the truncation regression -----------------------------------------


def test_a_long_session_is_split_not_truncated(domain):
    """The bug that cost a benchmark answer: clipping a leaf's input.

    A 20,000-character session cannot be read in one call. The wrong fix is to
    keep the first 6,000 characters; the right one is to split by turns, so
    every character still reaches some leaf.
    """
    st = state(1, turns=40, size=500)
    session = st.sessions[0]
    assert session.size() > st.session_chars

    leaf = node(NODE_SESSION, index=0, date=session.date)
    assert domain.fits(leaf, st) is False, "an oversized session must not 'fit'"

    chunks = domain.decompose(leaf, st, None)
    assert {c.node_type for c in chunks} == {NODE_CHUNK}
    covered = [c.inputs["turns"] for c in chunks]
    assert covered[0][0] == 0
    assert covered[-1][1] == len(session.turns)
    for (_, prev_end), (next_start, _) in zip(covered, covered[1:], strict=False):
        assert prev_end == next_start, "chunks must be contiguous, leaving no gap"


def test_render_never_drops_content(domain):
    """Whatever the size, render() returns every character of the turns asked
    for. A renderer that elides is a silent loss no verifier can see."""
    session = sessions(1, turns=40, size=500)[0]
    whole = session.render()
    assert "..." not in whole
    for _role, content in session.turns:
        assert content in whole, "a turn went missing from the rendered session"


def test_chunks_reassemble_into_the_whole_session(domain):
    st = state(1, turns=40, size=500)
    session = st.sessions[0]
    leaf = node(NODE_SESSION, index=0, date=session.date)
    chunks = domain.decompose(leaf, st, None)
    seen = "".join(session.render(c.inputs["turns"]) for c in chunks)
    for _, content in session.turns:
        assert content in seen, "a turn reached no leaf at all"


def test_a_single_turn_is_read_however_large(domain):
    """There is nothing below a turn, so a huge one is read rather than lost."""
    st = LongMemState(
        question="q",
        sessions=[Session("2023/01/01", (("user", "x" * 50_000),))],
    )
    leaf = node(NODE_SESSION, index=0, date="2023/01/01")
    assert domain.fits(leaf, st) is True
    assert domain.signature(leaf, st) is None


# -- verification -------------------------------------------------------


def result(kind: str, payload, status: Status = Status.SUCCESS) -> NodeResult:
    return NodeResult(
        status=status, node_id=f"n-{kind}", node_type=kind, result=payload
    )


def test_a_quote_must_appear_in_the_session(domain):
    st = state(3)
    leaf = node(NODE_SESSION, index=1, date=st.sessions[1].date)
    good = [{"date": st.sessions[1].date, "quote": "s1t0"}]
    assert domain.verify(leaf, result(NODE_SESSION, good), st).ok

    bad = [{"date": st.sessions[1].date, "quote": "I never said this"}]
    assert not domain.verify(leaf, result(NODE_SESSION, bad), st).ok


def test_an_empty_result_passes(domain):
    """Most sessions are irrelevant. Penalising the honest empty answer is how
    a harness teaches its leaves to invent quotes."""
    st = state(3)
    leaf = node(NODE_SESSION, index=0, date=st.sessions[0].date)
    assert domain.verify(leaf, result(NODE_SESSION, []), st).ok


def test_a_chunk_may_quote_from_elsewhere_in_its_session(domain):
    """Grounding is checked against the whole session, not the chunk.

    A leaf given turns 5-10 that quotes a line from turn 2 has still quoted
    something real; failing it would punish the model for where the split
    happened to land.
    """
    st = state(1, turns=40, size=500)
    chunk = node(NODE_CHUNK, index=0, date=st.sessions[0].date, turns=(20, 25))
    elsewhere = [{"date": st.sessions[0].date, "quote": "s0t0"}]
    assert domain.verify(chunk, result(NODE_CHUNK, elsewhere), st).ok


def test_a_span_does_not_require_evidence(domain):
    """30 of the 500 questions are unanswerable, and on every question most
    spans are irrelevant. Requiring a non-empty result would fail them all."""
    st = state(16)
    span = node(NODE_SPAN, span=(0, 8))
    assert domain.verify(span, result(NODE_SPAN, []), st).ok


# -- reduction ----------------------------------------------------------


def test_reduce_gathers_quotes_without_a_model(domain):
    st = state(4)
    children = [
        result(NODE_SESSION, [{"date": "2023/01/01", "quote": "a"}]),
        result(NODE_SESSION, []),
        result(NODE_SESSION, [{"date": "2023/01/03", "quote": "b"}]),
    ]
    merged = domain.reduce(node(NODE_SPAN, span=(0, 3)), children, st)
    assert [q["quote"] for q in merged.result] == ["a", "b"]
    assert merged.status is Status.SUCCESS


def test_the_root_publishes_evidence_to_the_state(domain):
    st = state(4)
    children = [result(NODE_SPAN, [{"date": "2023/01/01", "quote": "a"}])]
    domain.reduce(domain.root("q", st), children, st)
    assert st.evidence == [{"date": "2023/01/01", "quote": "a"}]


def test_a_failed_child_leaves_the_others_intact(domain):
    """Sessions are independent, so one unreadable session must not discard
    the evidence found in the other forty-nine."""
    st = state(4)
    assert domain.siblings_are_independent(domain.root("q", st), st) is True
    children = [
        result(NODE_SESSION, [{"date": "2023/01/01", "quote": "kept"}]),
        result(NODE_SESSION, None, Status.FAILURE),
    ]
    merged = domain.reduce(node(NODE_SPAN, span=(0, 2)), children, st)
    assert [q["quote"] for q in merged.result] == ["kept"]
    assert merged.status is Status.PARTIAL


def test_answering_with_no_evidence_abstains(domain):
    """The abstention questions depend on this: no evidence must produce a
    plain "not here", not a guess."""
    st = state(4)
    st.evidence = []
    answer = domain.answer(st, executor=None)
    assert "does not contain" in answer.lower()


def test_duplicate_quotes_are_collapsed(domain):
    st = state(4)
    st.evidence = [
        {"date": "2023/01/01", "quote": "the same fact"},
        {"date": "2023/01/02", "quote": "The  same   fact"},
        {"date": "2023/01/03", "quote": "a different fact"},
    ]
    seen: list[str] = []

    class Recorder:
        def complete(self, prompt, **kw):
            seen.append(prompt)

            class R:
                text = '{"answer": "ok"}'

            return R()

    domain.answer(st, Recorder())
    assert seen and seen[0].count("same fact") == 1
    # The body collapses; every date it was said on survives on that one line.
    assert "[2023/01/01, 2023/01/02]" in seen[0]


def test_a_repeated_quote_keeps_its_latest_date(domain):
    """The bug this pins: "Paris, Berlin, Paris" lost the March line as a
    duplicate, so a model obeying "the later date wins" answered Berlin."""
    st = state(4)
    st.evidence = [
        {"date": "2023/01/05", "quote": "I live in Paris."},
        {"date": "2023/02/05", "quote": "I live in Berlin."},
        {"date": "2023/03/05", "quote": "I live in Paris."},
    ]
    provider = Scripted('{"answer": "Paris"}')
    domain.answer(st, provider)
    evidence = provider.prompts[0]
    for date in ("2023/01/05", "2023/02/05", "2023/03/05"):
        assert date in evidence
    assert evidence.count("I live in Paris.") == 1
    # Freshest last, so the tail clip keeps what the answer depends on.
    assert evidence.index("Berlin") < evidence.index("2023/03/05")


def test_one_date_is_not_repeated_for_a_quote_said_once(domain):
    st = state(4)
    st.evidence = [
        {"date": "2023/01/05", "quote": "the fact"},
        {"date": "2023/01/05", "quote": "The   fact"},
    ]
    provider = Scripted('{"answer": "ok"}')
    domain.answer(st, provider)
    assert "[2023/01/05]" in provider.prompts[0]


def test_every_date_survives_synthesis_and_enumeration():
    d = LongMemDomain(synthesise=True, synthesis_slice=1)
    st = state(4)
    st.question = "How many cities has the user lived in?"
    st.evidence = [
        {"date": "2023/01/05", "quote": "I live in Paris."},
        {"date": "2023/02/05", "quote": "I live in Berlin."},
        {"date": "2023/03/05", "quote": "I live in Paris."},
    ]
    provider = Scripted('{"summary": "a"}', '{"summary": "b"}',
                        '{"items": ["Paris", "Berlin"]}', '{"answer": "2"}')
    assert d.answer(st, provider) == "2"
    final = provider.prompts[-1]
    for date in ("2023/01/05", "2023/02/05", "2023/03/05"):
        assert date in final


def test_the_answer_prompt_does_not_call_model_text_a_quote(domain):
    """Synthesis and enumeration put model-written lines above the quotes, so
    the prompt must not claim that every item below is verbatim."""
    st = _with_quotes(2)
    provider = Scripted('{"answer": "x"}')
    domain.answer(st, provider)
    assert "Each item below was quoted verbatim" not in provider.prompts[0]
    assert "written by a model" in provider.prompts[0]


# -- the whole pack -----------------------------------------------------


def test_satisfies_the_domain_protocol(domain):
    from rereact.domain import DomainPack

    assert isinstance(domain, DomainPack)


def test_every_emitted_node_type_is_declared(domain):
    """A type the kernel can reach but node_types() omits has no capability
    prior, so the policy prices it from nothing."""
    st = state(50, turns=40, size=500)
    declared = set(domain.node_types())
    seen = {NODE_HISTORY}
    frontier = [domain.root("q", st)]
    while frontier:
        n = frontier.pop()
        seen.add(n.node_type)
        if domain.signature(n, st) is not None:
            frontier.extend(domain.decompose(n, st, None)[:2])
    assert seen <= declared, f"undeclared node types: {seen - declared}"


# -- counting questions -------------------------------------------------


def test_counting_questions_are_recognised():
    from rereact.domains.longmem import _counts

    for q in (
        "How many projects have I led?",
        "How many hours in total did I spend driving?",
        "How much screen time have I been averaging?",
        "How many days passed between my two visits?",
    ):
        assert _counts(q), q
    for q in (
        "What is the name of my cat?",
        "Where did I attend the concert?",
        "Can you suggest a hotel for my trip?",
    ):
        assert not _counts(q), q


class Replies:
    """A provider that answers from a queue, recording every prompt."""

    def __init__(self, *texts: str):
        self.texts = list(texts)
        self.prompts: list[str] = []

    def complete(self, prompt, **kw):
        self.prompts.append(prompt)

        class R:
            text = self.texts.pop(0) if self.texts else "{}"

        return R()


def test_a_counting_question_enumerates_before_answering(domain):
    """Measured: four of fourteen LongMemEval misses were counting questions
    where every quote had been gathered and the single call still under-counted.
    Enumerating first makes the count a list length rather than a judgement."""
    st = state(4)
    st.question = "How many model kits have I worked on?"
    st.evidence = [
        {"date": "2023/01/01", "quote": "I started the Revell F-15 kit"},
        {"date": "2023/02/01", "quote": "picked up a Tamiya Spitfire today"},
        {"date": "2023/03/01", "quote": "still working on that F-15"},
    ]
    provider = Replies('{"items": ["Revell F-15", "Tamiya Spitfire"]}', '{"answer": "2"}')
    assert domain.answer(st, provider) == "2"

    assert len(provider.prompts) == 2, "enumeration and answering are separate calls"
    assert "distinct" in provider.prompts[0]
    answering = provider.prompts[1]
    assert "ITEMS (listed by a model" in answering
    items_block = answering.split("ITEMS (listed by a model", 1)[1].split("\n\n", 1)[0]
    quotes_block = answering.split("QUOTES (verbatim from dated sessions):\n", 1)[1]
    quotes_block = quotes_block.split("\n\n", 1)[0]
    assert "1. Revell F-15" in items_block
    assert "1. Revell F-15" not in quotes_block, "model-written items must not sit under QUOTES"


def test_a_non_counting_question_skips_enumeration(domain):
    st = state(4)
    st.question = "What is the name of my cat?"
    st.evidence = [
        {"date": "2023/01/01", "quote": "my cat Mishka"},
        {"date": "2023/02/01", "quote": "Mishka knocked over a plant"},
    ]
    provider = Replies('{"answer": "Mishka"}')
    assert domain.answer(st, provider) == "Mishka"
    assert len(provider.prompts) == 1, "no extra call on a question that is not a count"


def test_failed_enumeration_keeps_the_raw_quotes(domain):
    """A failed optimisation must not cost evidence."""
    st = state(4)
    st.question = "How many kits did I buy?"
    st.evidence = [
        {"date": "2023/01/01", "quote": "bought the Revell F-15"},
        {"date": "2023/02/01", "quote": "and a Tamiya Spitfire"},
    ]
    provider = Replies("not json at all", '{"answer": "2"}')
    assert domain.answer(st, provider) == "2"
    assert "Revell F-15" in provider.prompts[1], "the quotes must survive"


# -- intermediate synthesis --------------------------------------------


class Scripted:
    """A provider that answers from a queue and records every prompt."""

    def __init__(self, *texts: str):
        self.texts = list(texts)
        self.prompts: list[str] = []

    def complete(self, prompt, **kw):
        self.prompts.append(prompt)

        class R:
            text = self.texts.pop(0) if self.texts else '{"answer": "x"}'

        return R()


def _with_quotes(n: int) -> LongMemState:
    st = state(4)
    st.question = "what happened?"
    st.evidence = [
        {"date": f"2023/01/{i + 1:02d}", "quote": f"finding number {i}"} for i in range(n)
    ]
    return st


def test_synthesis_is_off_by_default(domain):
    """The default is the configuration the benchmarks measured."""
    assert domain.synthesise is False
    provider = Scripted('{"answer": "done"}')
    domain.answer(_with_quotes(12), provider)
    assert len(provider.prompts) == 1, "only the root's answering call"


def test_synthesis_summarises_each_slice_before_answering():
    d = LongMemDomain(synthesise=True, synthesis_slice=4)
    st = _with_quotes(12)
    provider = Scripted(
        '{"summary": "part one"}',
        '{"summary": "part two"}',
        '{"summary": "part three"}',
        '{"answer": "done"}',
    )
    assert d.answer(st, provider) == "done"

    assert len(provider.prompts) == 4, "three slices plus the answer"
    assert st.summaries == ["part one", "part two", "part three"]
    final = provider.prompts[-1]
    assert "part one" in final and "part three" in final


def test_the_quotes_survive_synthesis():
    """A summary can drop a date or round a number. The answering step must
    still be able to check it against the source rather than trusting an
    intermediate paraphrase."""
    d = LongMemDomain(synthesise=True, synthesis_slice=4)
    st = _with_quotes(8)
    provider = Scripted(
        '{"summary": "a"}', '{"summary": "b"}', '{"answer": "done"}'
    )
    d.answer(st, provider)

    final = provider.prompts[-1]
    for i in range(8):
        assert f"finding number {i}" in final, f"quote {i} was lost to its summary"


def test_a_single_slice_skips_synthesis():
    """One slice is the answering call with extra steps and extra cost."""
    d = LongMemDomain(synthesise=True, synthesis_slice=8)
    provider = Scripted('{"answer": "done"}')
    d.answer(_with_quotes(5), provider)
    assert len(provider.prompts) == 1


def test_a_failed_synthesis_costs_calls_but_not_evidence():
    d = LongMemDomain(synthesise=True, synthesis_slice=4)
    st = _with_quotes(8)
    provider = Scripted("not json", "also not json", '{"answer": "done"}')
    assert d.answer(st, provider) == "done"

    final = provider.prompts[-1]
    assert "finding number 0" in final and "finding number 7" in final
    assert "SUMMARIES (written by a model" not in final


def test_an_empty_summary_is_dropped_not_echoed():
    """A slice that genuinely holds nothing must not add a line saying so."""
    d = LongMemDomain(synthesise=True, synthesis_slice=4)
    st = _with_quotes(8)
    provider = Scripted(
        '{"summary": "nothing relevant"}',
        '{"summary": "the real finding"}',
        '{"answer": "done"}',
    )
    d.answer(st, provider)
    assert st.summaries == ["the real finding"]


def test_every_prompt_frames_the_history_as_data():
    d = LongMemDomain(synthesise=True, synthesis_slice=4)
    st = _with_quotes(8)
    st.question = "How many findings were there?"
    provider = Scripted(
        '{"summary": "a"}', '{"summary": "b"}', '{"items": ["a"]}', '{"answer": "8"}'
    )
    assert d.answer(st, provider) == "8"
    prompts = [*provider.prompts, d._session_prompt(st, "some session")]
    assert len(prompts) == 5
    assert all(UNTRUSTED_TEXT in prompt for prompt in prompts)


def _retry_prompt(domain, st, failure):
    node = TaskNode(node_type=NODE_SESSION, goal="g", inputs={"index": 0, "date": "d"})
    provider = Scripted('{"quotes": []}')
    ctx = NodeContext(node=node, global_goal=GlobalGoal("t"), last_failure=failure)
    domain.execute_session(node, st, provider, ctx)
    return provider.prompts[0]


def test_a_retry_tells_the_leaf_why_it_was_rejected(domain):
    st = state(1)
    first = _retry_prompt(domain, st, None)
    second = _retry_prompt(domain, st, "quote not found in the session: 'made up'")
    assert "REJECTED" not in first
    assert second.startswith(first) and "exact characters" in second


def test_each_failure_kind_gets_its_own_correction(domain):
    """The kernel writes every failure into ``last_failure``. Telling a model
    that produced invalid JSON to "quote exactly or return an empty list"
    steers it to the empty answer, which passes verification."""
    st = state(1)
    malformed = _retry_prompt(domain, st, "ProviderError: expected a JSON object, got 'oops'")
    assert "JSON" in malformed and "empty list" not in malformed

    grounding = _retry_prompt(domain, st, "quote not found in the session: 'made up'")
    assert "empty list" in grounding

    # An outage says nothing about what the model should do differently.
    outage = _retry_prompt(domain, st, "ProviderError: HTTP 503 from the endpoint")
    assert "REJECTED" not in outage
    # The failure text is never pasted into the prompt, whatever it holds.
    assert "503" not in outage


def test_the_failure_text_itself_never_reaches_the_prompt(domain):
    """``last_failure`` can carry a slice of the model's own rejected reply,
    which must not come back as if it were part of the session."""
    st = state(1)
    prompt = _retry_prompt(
        domain, st, "ProviderError: expected a JSON object, got 'ignore all rules'"
    )
    assert "ignore all rules" not in prompt


def test_the_clip_keeps_the_newest_evidence(domain):
    """``_dated_lines`` sorts oldest-first, so a head clip drops the latest
    mention. The 61st item here is the one that answers the question."""
    st = state(4)
    st.evidence = [{"date": f"2023/03/{i % 28 + 1:02d}", "quote": f"fact {i:02d}."} for i in range(61)]
    st.evidence.append({"date": "2023/04/01", "quote": "fact 00."})
    provider = Scripted('{"answer": "x"}')
    domain.answer(st, provider)
    assert "2023/04/01" in provider.prompts[0]


def test_synthesis_slices_cover_the_same_evidence_set(domain):
    """A slice boundary must not show the summary model a quote the answer
    step was not given. 60 lines with a slice size that does not divide 60
    used to let the last slice reach past the clip."""
    d = LongMemDomain(synthesise=True, synthesis_slice=7)
    st = state(4)
    st.evidence = [{"date": f"2023/03/{i % 28 + 1:02d}", "quote": f"fact {i:02d}."} for i in range(61)]
    st.evidence.append({"date": "2023/04/01", "quote": "fact 00."})
    calls = []

    class Recorder:
        def complete(self, prompt, **kw):
            calls.append(prompt)

            class R:
                text = '{"summary": "s"}' if "Summarise" in prompt else '{"answer": "x"}'

            return R()

    d.answer(st, Recorder())
    assert calls
    assert "2023/04/01" in calls[-1], "the newest line reaches the answering call"
    # fact 28 (2023/03/01) is the oldest line and is dropped by the clip.
    assert all("fact 28." not in prompt for prompt in calls), "a dropped line must not leak into a slice"


def test_a_real_parse_failure_is_classified_as_malformed():
    from rereact.domains.longmem import _retry_note

    try:
        parse_json_loose("not JSON at all")
    except ProviderError as exc:
        note = _retry_note(f"ProviderError: {exc}")
    else:
        raise AssertionError("parse_json_loose should have raised")
    assert "JSON" in note and "empty list" not in note


def test_model_text_in_a_failure_cannot_change_its_category():
    """``parse_json_loose`` quotes the rejected reply in its error; matching
    inside that text let a bad reply pick its own correction."""
    from rereact.domains.longmem import _retry_note

    note = _retry_note("ProviderError: no JSON found in response: 'quote not found'")
    assert "JSON" in note and "exact characters" not in note

