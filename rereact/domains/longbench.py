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
largest is **16.2 million** -- roughly 4M tokens, thirty times what any
current model's window holds. On the long split (128k-2M words) the published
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

import json
import re
from typing import Any

from ..errors import ProviderError
from ..providers.base import Provider
from .longmem import LongMemDomain, LongMemState, Session

#: Paragraph break, the preferred chunk boundary.
_PARA = re.compile(r"\n\s*\n")
_LETTER = re.compile(r"\b([ABCD])\b")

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

Pick the option the evidence best supports. If the evidence is thin or absent,
still pick the most plausible option -- there is always exactly one correct
answer, and leaving it blank scores the same as being wrong.

Reply with JSON only: {{"answer": "<A, B, C or D>", "why": "<one short line>"}}"""


def chunk(text: str, size: int = 6000) -> list[Session]:
    """Cut a document into passages of about ``size`` characters.

    Splits on paragraph breaks and packs whole paragraphs together, so a chunk
    boundary never lands mid-sentence. A single paragraph longer than ``size``
    is emitted whole rather than cut: the harness splits it further if it must,
    and the rule everywhere in this project is that oversized input gets
    **split, never clipped**.

    Chunks are numbered from 1 so a leaf can say where it is reading, which is
    the only ordering signal a plain document has in place of a date.
    """
    out: list[Session] = []
    buf: list[str] = []
    used = 0

    def flush() -> None:
        nonlocal buf, used
        if buf:
            body = "\n\n".join(buf)
            out.append(
                Session(date="", turns=(("", body),), session_id=f"chunk{len(out) + 1}")
            )
            buf, used = [], 0

    for para in _PARA.split(text or ""):
        para = para.strip()
        if not para:
            continue
        if used and used + len(para) > size:
            flush()
        buf.append(para)
        used += len(para) + 2
    flush()
    return out or [Session(date="", turns=(("", text or ""),), session_id="chunk1")]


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

    def _opts(self, state: LongBenchState) -> dict[str, str]:
        c = state.choices
        return {k.lower(): str(c.get(k, ""))[:300] for k in ("A", "B", "C", "D")}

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
            question=state.question, excerpt=rendered, **self._opts(state)
        )

    def answer(self, env: Any, executor: Provider) -> str:
        """One call over the gathered evidence, returning a letter.

        Unlike the free-text case there is no abstention: every question has
        exactly one correct option, so an empty evidence set still gets an
        answer. Refusing would score identically to being wrong while giving
        up the 25% a guess is worth.
        """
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

        evidence = "\n".join(f"- {q}" for q in lines[:80]) or (
            "(nothing was found in the document; answer from the question alone)"
        )
        try:
            data = self._ask(
                executor,
                _ANSWER_MC.format(
                    question=state.question, evidence=evidence, **self._opts(state)
                ),
                tokens=300,
            )
            raw = str(data.get("answer", ""))
        except (ProviderError, ValueError, json.JSONDecodeError):
            raw = ""

        match = _LETTER.search(raw.upper())
        # A blank or unparseable reply still has to be a letter. "A" is as
        # good as any fixed choice and keeps the scorer's arithmetic honest --
        # it is a wrong answer, not a missing one.
        state.answer = match.group(1) if match else "A"
        return state.answer
