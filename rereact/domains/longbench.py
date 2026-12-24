"""LongBench v2: multiple-choice QA over contexts of 8k to 2M words.

[LongBench v2](https://arxiv.org/abs/2412.15204) (ACL 2025) is the harder,
more honest successor to LongMemEval for this harness's central claim. Three
things make it the better test:

**It is objectively graded.** Every question has four options and one correct
letter. On LongMemEval the solver and the judge were the same model, which is
a real weakness in that measurement however carefully the prompts are copied.
Here there is nothing to judge: the answer is a letter or it is not.

**Random is 25%, not 0%.** A truncating baseline on LongMemEval scored 6%
because it had to produce a free-text answer it could not know. Here it can
guess, and guessing scores 25%. Any claimed gain has to clear that floor,
which is a much harder bar than beating a baseline that cannot answer at all.

**It is genuinely enormous.** The median context is 417,000 characters and the
largest is **16.2 million**. On the long split (128k-2M words) the published
numbers show small models sitting at chance:

    Llama 3.1 8B    25.9%        (random = 25.0%)
    Qwen2.5-7B      24.1%
    GPT-4o          40.2%
    human expert    53.7%        (15-minute limit)
    Gemini-2.5-Pro  71.0%        (best reported)

That is the regime this harness exists for, and the comparison is against
published numbers rather than a baseline of my own construction.

The pack is a thin subclass of :class:`~rereact.domains.longmem.LongMemDomain`.
The splitting, the verbatim-quote grounding check and the deterministic
gathering are identical -- only two things differ, and both are hooks:

* the leaf is shown the four options as well as the question, because evidence
  that *discriminates between the options* is what matters here
* the root answers with a letter instead of free text

A document chunk is represented as an undated ``Session`` holding one turn.
That is not a trick: a session and a passage are the same thing to every part
of the machinery that matters -- a contiguous run of text, small enough to
read, that a quote can be checked against.
"""

from __future__ import annotations

import re
from typing import Any

from ..context import UNTRUSTED_TEXT
from ..errors import ProviderError
from ..providers.base import Provider, parse_json_loose
from .longmem import LongMemDomain, LongMemState, Session


def parse_letter(text: str) -> str | None:
    """Pull an option letter out of a reply, or ``None`` if it is ambiguous.

    Deliberately conservative: it would rather return ``None`` -- scored as a
    wrong answer -- than read a letter the model did not intend. The failure
    direction matters. A parser that guesses inflates the score of whichever
    system it is grading, and this one grades my own; one that refuses only
    ever understates it.

    For the same reason the caller does not substitute a fixed fallback
    letter. "A" when parsing fails would quietly harvest the 19% of
    LongBench v2 answers that are "A".
    """
    raw = (text or "").strip()
    if raw.startswith(("{", "```")):
        try:
            data = parse_json_loose(raw)
        except ProviderError:
            return None
        if not isinstance(data, dict) or not isinstance(data.get("answer"), str):
            return None
        raw = data["answer"].strip()
    raw = raw.upper().replace("*", "")
    explicit = re.search(
        r"\bANSWER\b(?:\s+IS\b)?\s*[:=]?\s*(?:(?:CHOICE|OPTION)\s+)?"
        r"\(?([A-D])(?=\)|[.,!]|$|\s+BECAUSE\b)",
        raw,
    )
    if explicit:
        return explicit.group(1)
    bare = re.fullmatch(r"(?:(?:CHOICE|OPTION)\s+)?([A-D])[.!]?", raw)
    if bare:
        return bare.group(1)
    # A reply that opens with the option label, e.g. "A) alpha" or "(B) beta".
    # Anchored at the start, so a letter merely mentioned later cannot match.
    led = re.match(r"\(?([A-D])\)", raw)
    if led:
        return led.group(1)
    labels = set(re.findall(r"\(([A-D])\)", raw))
    return labels.pop() if len(labels) == 1 else None

_EXTRACT_MC = """You are reading ONE excerpt from a very long document, looking
for anything that bears on a question. You are NOT answering the question.

QUESTION: {question}

The answer will be one of these. Quote anything that would help tell them
apart -- including evidence that RULES ONE OUT.
(A) {a}
(B) {b}
(C) {c}
(D) {d}

EXCERPT:
{excerpt}

{untrusted}

Quote VERBATIM from the excerpt above. Most excerpts contain nothing relevant;
if this one does not, return an empty list. That is expected and never
penalised. Do not quote something merely because it shares a word with an
option.

Reply with JSON only: {{"quotes": ["...", "..."]}}"""

_ANSWER_MC = """Answer a multiple-choice question using evidence gathered from
a very long document. Each item below was quoted verbatim from the document.

QUESTION: {question}

(A) {a}
(B) {b}
(C) {c}
(D) {d}

EVIDENCE:
{evidence}

{untrusted}

Pick the option the evidence best supports. If the evidence is thin or absent,
still pick the most plausible option -- there is always exactly one correct
answer, and leaving it blank scores the same as being wrong.

Reply with JSON only: {{"answer": "<A, B, C or D>", "why": "<one short line>"}}"""


def chunk(text: str, size: int = 6000) -> list[Session]:
    """Split losslessly at paragraph, line, word or hard character boundaries."""
    if size < 1:
        raise ValueError("chunk size must be positive")
    out: list[Session] = []
    start = 0
    while start < len(text):
        end = min(start + size, len(text))
        if end < len(text):
            for delimiter in ("\n\n", "\n", " "):
                boundary = text.rfind(delimiter, start + 1, end)
                if boundary >= 0:
                    end = boundary + len(delimiter)
                    break
        body = text[start:end]
        out.append(Session(date="", turns=(("", body),), session_id=f"chunk{len(out) + 1}"))
        start = end
    return out or [Session(date="", turns=(("", ""),), session_id="chunk1")]


class LongBenchState(LongMemState):
    """``LongMemState`` plus the four options.

    Subclasses rather than replaces, so every method that walks passages,
    checks quotes or gathers evidence works unchanged.
    """

    __slots__ = ("choices",)

    def __init__(self, *, question: str, choices: dict[str, str], **kw: Any) -> None:
        super().__init__(question=question, **kw)
        self.choices = choices


class LongBenchDomain(LongMemDomain):
    """LongMemDomain with the options in the leaf prompt and a letter at the root."""

    name = "longbench"

    @staticmethod
    def grounded_passages(source: str, quotes: list[str]) -> list[str]:
        """Keep independent verbatim spans in source order with whitespace normalized."""
        text = " ".join(source.split())
        spans = {}
        for quote in quotes:
            if not isinstance(quote, str):
                continue
            span = " ".join(quote.split())
            if span and (offset := text.find(span)) >= 0:
                spans[span] = offset
        return sorted(spans, key=spans.__getitem__)

    def _validated_quotes(self, rendered: str, quotes: list) -> list:
        kept = self.grounded_passages(rendered, quotes)
        if quotes and not kept:
            raise ProviderError("No proposed passage could be located in the excerpt")
        return kept

    def _opts(self, state: LongBenchState) -> dict[str, str]:
        c = state.choices
        return {key.lower(): str(c.get(key, "")) for key in ("A", "B", "C", "D")}

    def _extract_prompt(self, state: LongMemState, asked: str, rendered: str) -> str:
        """Show the leaf the options, not just the question.

        A leaf that knows only the question cannot tell which of two plausible
        passages discriminates between the options, so it quotes both or
        neither. Showing the options makes "rule one out" a thing a leaf can
        usefully do -- and the grounding check still stops it inventing
        support for whichever option sounds best.
        """
        assert isinstance(state, LongBenchState)
        return _EXTRACT_MC.format(
            question=state.question,
            excerpt=rendered,
            untrusted=UNTRUSTED_TEXT,
            **self._opts(state),
        )

    def answer(self, env: Any, executor: Provider) -> str:
        """Return the selected option, or an empty response on failure."""
        state = env
        assert isinstance(state, LongBenchState)

        seen: set[str] = set()
        lines: list[str] = []
        for item in state.evidence:
            key = " ".join(item["quote"].split()).lower()
            if key in seen:
                continue
            seen.add(key)
            lines.append(item["quote"])

        evidence = "\n".join(f"- {quote}" for quote in lines) or (
            "(nothing was found in the document; answer from the question alone)"
        )
        try:
            reply = executor.complete(
                _ANSWER_MC.format(
                    question=state.question,
                    evidence=evidence,
                    untrusted=UNTRUSTED_TEXT,
                    **self._opts(state),
                ),
                max_tokens=300,
                temperature=0.0,
            )
            state.answer = parse_letter(reply.text) or ""
        except (ProviderError, ValueError):
            state.answer = ""
        return state.answer
