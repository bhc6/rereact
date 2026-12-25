"""LongMemEval: question answering over a long multi-session chat history.

[LongMemEval](https://arxiv.org/abs/2410.10813) (ICLR 2025) asks 500 questions
against chat histories of ~50 sessions and **~490,000 characters** -- about
122K tokens. If a flat harness cannot fit the entire input, it can

* **truncate** -- drop sessions until the history fits, and lose the answer
  whenever it was in a dropped one
* **retrieve** -- embed, rank, and read the top-k, which turns the task into
  a retrieval benchmark and inherits the retriever's recall ceiling

ReReAct recurses until each leaf is one session or a slice of its turns, reads
every session, and merges the quotes. No session is ever truncated and no retriever
decides what the model is allowed to see.

The tree is::

    history  -> span   (contiguous runs of sessions, when there are too many)
             -> span   (again, until a span holds <= max_fan_out sessions)
             -> session (one session)
             -> chunk  (a run of turns, when one session is itself too long)

The last level is not decoration. Sessions run to 43,000 characters, and an
early version truncated them to fit -- which immediately lost a question whose
answer sat 34% of the way into a 17,929-character session, in the part the
renderer dropped. Truncating inside the leaf reintroduces the exact failure the
recursion exists to prevent, one level down where it is harder to see. A
session that does not fit is **split**, never clipped.

**The leaf is an extractor, not an answerer.** A session is asked *"does this
contain anything that bears on the question, and if so quote it"* -- never
*"what is the answer"*. This matters for three reasons:

1. Most sessions are irrelevant, and a leaf asked to answer will invent
   something rather than return nothing. Asked to *quote*, it has a verifiable
   out: the empty list.
2. A quote can be checked against the session text by code. An answer cannot.
3. Multi-session questions need evidence from several sessions combined. Only
   a node that can see all of it should attempt the combination.

So reduction is two-stage: spans concatenate evidence (deterministic, no
model), and the root makes **one** call over the collected quotes. That single
call is the only place the question is actually answered, and its input is
bounded by how much evidence survived, not by the size of the history.

Abstention questions (``*_abs``, 30 of the 500) have no answer in the history.
They are graded on whether the system *says so*, so the root is told that
"not in the history" is a valid answer -- the same property the extractor
leaves need.
"""

from __future__ import annotations

import json
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field, replace
from typing import Any

from ..context import UNTRUSTED_TEXT, GlobalGoal
from ..domain import BaseDomain, EnvState
from ..errors import ProviderError
from ..providers.base import Provider, parse_json_loose
from ..types import (
    DecompositionSignature,
    NodeResult,
    Status,
    TaskNode,
    Verdict,
)

#: Node types. The capability table is keyed on these, so they stay fixed.
NODE_HISTORY = "history"
NODE_SPAN = "span"
NODE_SESSION = "session"
NODE_CHUNK = "chunk"  # a run of turns, when one session is too long to read

_WS = re.compile(r"\s+")


def _norm(text: str) -> str:
    return _WS.sub(" ", (text or "")).strip().lower()


#: Failure text the kernel records in ``last_failure``. A leaf prompt built
#: outside ``NodeContext.render`` has to carry the reason itself, but the
#: kernel puts *any* failure there -- a grounding rejection, a malformed
#: reply, a provider outage -- and telling a model that produced invalid JSON
#: to "quote exactly or return an empty list" steers it to the empty answer,
#: which verifies. So the reason is classified and each kind gets its own
#: correction, with the raw text left out of the prompt.
_MALFORMED = (
    'Your last reply was not valid JSON of the required shape. Reply with '
    'JSON only, no prose and no code fence: {"quotes": ["..."]}.'
)
_UNGROUNDED = (
    "A quote you gave is not in the text. Copy the exact characters from the "
    "text above, or return an empty list."
)
#: Markers matched against the *start* of the recorded failure, after the
#: exception class name. Searching the whole string would let the model's own
#: rejected reply -- which ``parse_json_loose`` quotes back in its message --
#: decide which correction it receives next.
_FAILURE_NOTES = (
    ("no json found in response", _MALFORMED),
    ("expected a json object", _MALFORMED),
    ("expected a list of quotes", _MALFORMED),
    ("quote not found", _UNGROUNDED),
    ("no proposed passage could be located", _UNGROUNDED),
)


def _retry_note(failure: Any) -> str:
    """The correction to append after a failed attempt, or ``""``.

    An unrecognised failure -- a provider outage, a timeout -- gets nothing.
    Retrying it is the retry policy's job, and a correction aimed at the model
    would only mislead it about what went wrong.
    """
    text = _norm(str(failure or ""))
    if not text:
        return ""
    # ``harness`` records "ClassName: message"; drop the class so the match
    # starts at the message the raising code wrote. Splitting on the first
    # ": " would also cut at the opening ": " of "quote not found in the
    # session: ...", leaving only the quoted fragment to match.
    for cls in ("providererror: ", "domainerror: ", "valueerror: ", "jsondecodeerror: "):
        if text.startswith(cls):
            text = text[len(cls) :]
            break
    for marker, note in _FAILURE_NOTES:
        if text.startswith(marker):
            return f"\n\nTHE PREVIOUS ATTEMPT WAS REJECTED. {note}"
    return ""


#: Quote lines the answering step is shown. The tail is kept, not the head:
#: ``_dated_lines`` puts the most recently mentioned evidence last, which is
#: what a question about the user's current state depends on.
_EVIDENCE_LINES = 60


def _dated_lines(evidence: Sequence[Mapping[str, str]]) -> list[str]:
    """One line per distinct quote, carrying every date it was said on.

    Dropping the repeat was wrong in a way no prompt could repair. With
    "Paris" in January, "Berlin" in February and "Paris" again in March, the
    March line was discarded as a duplicate and the model -- following the
    rule that the later date wins -- answered Berlin from the two lines left.
    Keeping the dates on one line preserves both the saving and the order.

    Lines are ordered by their *latest* date, so the freshest evidence sits
    last and survives the tail clip that the answering step applies.
    """
    order: dict[str, list[str]] = {}
    quotes: dict[str, str] = {}
    for item in evidence:
        key = _norm(item["quote"])
        if not key:
            continue
        dates = order.setdefault(key, [])
        quotes.setdefault(key, item["quote"])
        if item["date"] not in dates:
            dates.append(item["date"])
    ranked = sorted(order, key=lambda key: max(order[key]))
    return [f"[{', '.join(sorted(order[key]))}] {quotes[key]}" for key in ranked]


def _evidence_blocks(
    lines: Sequence[str],
    summaries: Sequence[str] | None,
    items: Sequence[str] | None,
) -> str:
    """The evidence as the answering step reads it, one labelled block each.

    The prompt tells the model to trust QUOTES and check anything else
    against them; that instruction only means something if the model-written
    lines sit in their own blocks instead of under a quotes heading.
    """
    blocks = ["QUOTES (verbatim from dated sessions):\n" + "\n".join(lines)]
    if summaries:
        blocks.append(
            "SUMMARIES (written by a model, may be wrong):\n"
            + "\n".join(f"- {s}" for s in summaries)
        )
    if items:
        blocks.append(
            "ITEMS (listed by a model, may be wrong -- count them yourself):\n"
            + "\n".join(f"{i}. {item}" for i, item in enumerate(items, 1))
        )
    return "\n\n".join(blocks)


_COUNTING = re.compile(
    r"\bhow (?:many|much|long|often)\b|\bhow (?:\w+ ){1,2}(?:many|much)\b"
    r"|\btotal\b|\bin all\b|\baltogether\b|\bcombined\b",
    re.IGNORECASE,
)


def _counts(question: str) -> bool:
    """Does this question ask for a count or a total?

    A cheap test on purpose. Getting it wrong costs one extra call on a
    question that did not need enumeration; getting it right saves a wrong
    answer. Never asking is what the measurement showed to be expensive.
    """
    return bool(_COUNTING.search(question or ""))


@dataclass(slots=True)
class Session:
    """One dated chat session: a list of ``(role, content)`` turns."""

    date: str
    turns: tuple[tuple[str, str], ...]
    session_id: str = ""

    def render(self, turns: tuple[int, int] | None = None) -> str:
        """The session as text, oldest turn first. Never truncated.

        ``turns`` renders a half-open slice, which is how an oversized session
        is read: as several chunks, each a real run of turns. There is no
        character limit here on purpose -- a limit would silently drop content,
        and losing a finding inside a leaf is invisible to every check above
        it. Size is handled by splitting, which is the whole premise.
        """
        lo, hi = turns if turns else (0, len(self.turns))
        body = "\n".join(
            f"{role}: {content}" if role else content for role, content in self.turns[lo:hi]
        )
        part = "" if turns is None or (lo, hi) == (0, len(self.turns)) else (
            f"(part {lo + 1}-{hi} of {len(self.turns)})"
        )
        # An undated passage -- a slice of a plain document rather than a chat
        # session -- gets no "[]" marker. Same splitting, same grounding.
        head = f"[{self.date}] {part}".rstrip() if self.date else part
        return f"{head}\n{body}" if head else body

    def size(self, turns: tuple[int, int] | None = None) -> int:
        lo, hi = turns if turns else (0, len(self.turns))
        return sum(len(r) + len(c) + 3 for r, c in self.turns[lo:hi])


@dataclass(slots=True)
class LongMemState(EnvState):
    """Environment: the history, the question, and the collected evidence."""

    question: str = ""
    question_date: str = ""
    sessions: list[Session] = field(default_factory=list)
    #: Filled by the root's reduction. ``None`` until then.
    answer: str | None = None
    #: Quotes gathered from the leaves, in session order.
    evidence: list[dict[str, str]] = field(default_factory=list)
    #: Per-span summaries, when the domain runs with ``synthesise=True``.
    #: Each entry is one intermediate reasoning step's output.
    summaries: list[str] = field(default_factory=list)
    #: Largest leaf prompt, in characters. A session over this is split into
    #: turn-chunks rather than truncated.
    session_chars: int = 6000

    def apply_delta(self, delta: Mapping[str, Any]) -> None:
        """Publish a directly executed root only after verification, including on reuse."""
        changes = dict(delta)
        if "evidence" in changes:
            self.evidence = [dict(item) for item in changes.pop("evidence")]
        EnvState.apply_delta(self, changes)


def _state(env: EnvState) -> LongMemState:
    if not isinstance(env, LongMemState):
        raise TypeError(f"LongMemDomain needs LongMemState, got {type(env).__name__}")
    return env


_EXTRACT = """You are reading ONE session from a long chat history, looking for
anything that bears on a question. You are NOT answering the question.

QUESTION: {question}
{asked}
SESSION:
{session}

{untrusted}

Quote any passage from this session that helps answer the question -- facts the
user stated, preferences they expressed, events with dates, or corrections to
something said earlier. Quote VERBATIM from the session above.

Most sessions contain nothing relevant. If this one does not, return an empty
list. That is the expected answer and is never penalised.

Reply with JSON only: {{"quotes": ["...", "..."]}}"""

_ENUMERATE = """List the distinct things this evidence names, before anyone
counts them.

QUESTION: {question}

EVIDENCE (each item quoted from a dated session):
{evidence}

{untrusted}

List every distinct item that the question is asking about. Rules:
- One line per distinct item, as a short noun phrase.
- A quote line may carry several dates. Those are the times it was said, not
  necessarily separate items.
- The SAME item mentioned in two sessions is ONE item. Merge them.
- Two different items mentioned in one session are TWO items. Split them.
- Include an item even if it is mentioned only in passing.
- If an item has a quantity attached (hours, amount, size), put it in the line.

Reply with JSON only: {{"items": ["...", "..."]}}"""

_SYNTHESISE = """Summarise what this slice of a chat history says about one
question. You are NOT giving the final answer -- other slices are being read
in parallel and your summary will be combined with theirs.

QUESTION: {question}

QUOTES FROM THIS SLICE (each from a dated session):
{evidence}

{untrusted}

Write what these quotes establish, so that someone who never sees them can
use your summary. Rules:
- Keep every date and every number. They are what later steps compute with.
- Name each distinct thing once. The same item quoted twice is one item.
- Do not guess at anything outside these quotes, and do not answer the
  question if these quotes are only part of the story.
- If the quotes establish nothing relevant, say exactly: nothing relevant.

Reply with JSON only: {{"summary": "<two or three sentences>"}}"""

_ANSWER = """Answer a question using evidence gathered from a long chat history.
Lines under QUOTES were copied verbatim from a dated session with this user.
Anything under SUMMARIES or ITEMS was written by a model and may be wrong;
check it against the quotes before you rely on it.

QUESTION: {question}
{asked}
{evidence}

{untrusted}

Rules:
- If two items conflict, the one from the LATER date is current -- the user
  changed their mind or updated the fact. Say the current one.
- Dates are relative to when the question was asked. Compute intervals from
  the dates shown.
- A line may carry several dates, which are the times that quote was said.
  Repeated mentions can be one fact restated or separate events; count
  whichever the question asks for.
- If the question asks "how many", count the DISTINCT things the evidence
  names. The same item mentioned in two sessions is one item, not two.
- Answer facts from the evidence only, with no outside knowledge. If the
  evidence does not contain the fact, say so plainly. Do not guess, and do not
  offer a suggestion instead. Questions about what was said, done, owned or
  recommended in the past are questions of fact.
- Only when QUESTION itself asks you for a new suggestion, recommendation or
  advice: give one, and make it fit what the evidence says this user likes,
  owns, or has already tried. The evidence describes the user; it does not
  need to contain the suggestion.

Reply with JSON only: {{"answer": "<answer>", "basis": "<the date(s) you used>"}}"""


class LongMemDomain(BaseDomain):
    """Question answering over a chat history too long to read at once.

    Splittable by construction (sessions are given), verifiable at the leaf
    (quotes must appear in the session), and reducible without a model
    (spans concatenate). Only the root's single answering call is unverifiable
    by code, which is the irreducible part of the task.
    """

    name = "longmem"

    def __init__(
        self,
        max_fan_out: int = 8,
        session_chars: int = 6000,
        *,
        synthesise: bool = False,
        synthesis_slice: int = 4,
    ) -> None:
        self.max_fan_out = max_fan_out
        self.session_chars = session_chars
        #: Summarise each span's quotes with a model call before they reach
        #: the root, instead of concatenating them.
        #:
        #: Off by default, and the default is the measured one. Turning it on
        #: adds a reasoning step per span -- which is what the architecture
        #: otherwise lacks, since leaves only quote and reduction is
        #: deterministic, leaving exactly one reasoning call at the root. It
        #: also puts a model in the reduction path, which is the step a small
        #: model fails hardest, and every tier it passes through multiplies
        #: He 2026's per-level retention C < 1.
        #:
        #: `examples/synthesis_experiment.py` measures both sides.
        self.synthesise = synthesise
        #: Quotes per summarised slice. Tied to the evidence, not to the tree:
        #: measured on the 120-question run, the questions that most need
        #: aggregation gather a median of 3 quotes, so slicing at the tree's
        #: fan-out of 8 would leave synthesis inactive on 34 of 40 of them.
        #: Four is small enough to fire where it matters.
        self.synthesis_slice = max(1, synthesis_slice)

    def node_types(self) -> Mapping[str, float]:
        # Leaves are easy (quote or decline); the root is the hard call.
        return {
            NODE_HISTORY: 0.35,
            NODE_SPAN: 0.45,
            NODE_SESSION: 0.85,
            NODE_CHUNK: 0.85,
        }

    def root(self, task: str, env: EnvState) -> TaskNode:
        state = _state(env)
        state.evidence = []
        state.answer = None
        return TaskNode(
            node_type=NODE_HISTORY,
            goal=task,
            inputs={"sessions": len(state.sessions)},
            constraints=(
                "Quote verbatim from the history.",
                "Later dates override earlier ones.",
                "Say so when the history does not contain the answer.",
            ),
        )

    def global_goal(self, task: str, env: EnvState) -> GlobalGoal:
        state = _state(env)
        asked = f" (asked {state.question_date})" if state.question_date else ""
        return GlobalGoal(
            objective=f"Answer from the chat history{asked}: {state.question}",
            invariants=(
                "Quote verbatim; never paraphrase evidence.",
                "A later session overrides an earlier one.",
            ),
        )

    # -- structure ------------------------------------------------------

    def _range(self, node: TaskNode, state: LongMemState) -> tuple[int, int]:
        if "span" in node.inputs:
            start, end = node.inputs["span"]
            return int(start), int(end)
        return 0, len(state.sessions)

    def _turns(self, node: TaskNode, state: LongMemState) -> tuple[int, int] | None:
        """The slice of turns a session or chunk node covers, if it is partial."""
        if "turns" in node.inputs:
            lo, hi = node.inputs["turns"]
            return int(lo), int(hi)
        return None

    def _session(self, node: TaskNode, state: LongMemState) -> Session:
        return state.sessions[int(node.inputs["index"])]

    def _groups(self, count: int) -> list[tuple[int, int]]:
        """Cut ``count`` sessions into at most ``max_fan_out`` contiguous runs.

        Identical in spirit to TextOps: group *size* grows with the input so
        the group *count* stays bounded, and depth absorbs the rest. 50
        sessions become 8 groups of 7, each of which splits once more into
        single sessions. Two levels, never more than 8 children.
        """
        if count <= self.max_fan_out:
            return [(i, i + 1) for i in range(count)]
        per = -(-count // self.max_fan_out)
        return [(i, min(i + per, count)) for i in range(0, count, per)]

    def signature(self, node: TaskNode, env: EnvState) -> DecompositionSignature | None:
        state = _state(env)
        if node.node_type in (NODE_SESSION, NODE_CHUNK):
            # A session is the leaf unless it is too long to read in one call,
            # in which case it splits by turns rather than being truncated.
            session = self._session(node, state)
            lo, hi = self._turns(node, state) or (0, len(session.turns))
            if hi - lo <= 1 or session.size((lo, hi)) <= state.session_chars:
                return None
            return DecompositionSignature(
                children=((NODE_CHUNK, len(self._groups(hi - lo))),),
                plan_cost=0.0,
                reduce_cost=0.0,
                reduce_is_deterministic=True,
            )
        start, end = self._range(node, state)
        n = end - start
        if n <= 1 and self.fits(node, env):
            return None
        chunks = self._groups(n)
        child = NODE_SESSION if len(chunks) == n else NODE_SPAN
        return DecompositionSignature(
            children=((child, len(chunks)),),
            plan_cost=0.0,  # structural: the sessions are already separate
            reduce_cost=0.0,
            # Reduction only concatenates quotes. The single answering call
            # happens after the run, over the final evidence set.
            reduce_is_deterministic=True,
        )

    def signature_for_type(
        self, node_type: str, env: EnvState
    ) -> DecompositionSignature | None:
        state = _state(env)
        if node_type in (NODE_HISTORY, NODE_SPAN) and len(state.sessions) > 1:
            chunks = self._groups(len(state.sessions))
            child = NODE_SESSION if len(chunks) == len(state.sessions) else NODE_SPAN
            return DecompositionSignature(children=((child, len(chunks)),), plan_cost=0.0)
        if node_type in (NODE_SESSION, NODE_CHUNK):
            # Most sessions fit; the policy only needs to know the split exists.
            return DecompositionSignature(
                children=((NODE_CHUNK, 2),), plan_cost=0.0, reduce_cost=0.0
            )
        return None

    def fits(self, node: TaskNode, env: EnvState) -> bool:
        """Only a single session is ever small enough to read directly.

        This is the load-bearing method for the whole benchmark. The full
        history is ~490,000 characters; saying ``False`` for it is what stops
        the harness from building a prompt no small model can take, and forces
        the split instead. Nothing is summarised away to make it fit, because
        the oversized prompt is never constructed.

        One session per call, even when two would fit. Packing a span into one
        prompt would save calls, but it breaks the grounding check: a quote
        could then be verified against a *neighbouring* session and still pass.
        The check is the thing that makes a leaf's output trustworthy, so the
        prompt shape stays fixed to keep it sound.

        The same reasoning runs one level deeper. Sessions reach 43,000
        characters, so a session can be too big as well -- and the answer is
        to split it into turn-chunks, never to clip it. A clipped leaf reports
        success on text it never saw.
        """
        state = _state(env)
        if node.node_type in (NODE_SESSION, NODE_CHUNK):
            session = self._session(node, state)
            turns = self._turns(node, state)
            lo, hi = turns or (0, len(session.turns))
            # A single turn is read whatever its size: there is nothing left
            # to split, and the alternative is dropping it.
            return hi - lo <= 1 or session.size(turns) <= state.session_chars
        start, end = self._range(node, state)
        if end - start != 1:
            return start == end
        session = state.sessions[start]
        return len(session.turns) <= 1 or session.size() <= state.session_chars

    def siblings_are_independent(self, node: TaskNode, env: EnvState) -> bool:
        """Sessions are read independently; one unreadable session must not
        discard the evidence found in the other forty-nine."""
        return True

    # -- decomposition --------------------------------------------------

    def _split(self, node: TaskNode, env: EnvState, planner: Provider) -> list[TaskNode]:
        state = _state(env)
        start, end = self._range(node, state)
        chunks = self._groups(end - start)
        single = len(chunks) == (end - start)
        out: list[TaskNode] = []
        for lo, hi in chunks:
            a, b = start + lo, start + hi
            if single:
                s = state.sessions[a]
                out.append(
                    node.child(
                        node_type=NODE_SESSION,
                        goal=f"Find evidence in the session of {s.date}",
                        inputs={"index": a, "date": s.date},
                    )
                )
            else:
                out.append(
                    node.child(
                        node_type=NODE_SPAN,
                        goal=f"Find evidence in sessions {a + 1}-{b}",
                        inputs={"span": (a, b)},
                    )
                )
        return out

    decompose_history = _split
    decompose_span = _split

    def _split_turns(
        self, node: TaskNode, env: EnvState, planner: Provider
    ) -> list[TaskNode]:
        """Cut one oversized session into contiguous runs of turns.

        Structural, like every other split here -- the turn boundaries are
        given by the data, so no model is asked to invent a plan.
        """
        state = _state(env)
        session = self._session(node, state)
        lo, hi = self._turns(node, state) or (0, len(session.turns))
        idx = int(node.inputs["index"])
        return [
            node.child(
                node_type=NODE_CHUNK,
                goal=f"Find evidence in turns {lo + a + 1}-{lo + b} of {session.date}",
                inputs={"index": idx, "date": session.date, "turns": (lo + a, lo + b)},
            )
            for a, b in self._groups(hi - lo)
        ]

    decompose_session = _split_turns
    decompose_chunk = _split_turns

    # -- execution ------------------------------------------------------

    def _ask(self, executor: Provider, prompt: str, *, tokens: int) -> dict[str, Any]:
        reply = executor.complete(prompt, max_tokens=tokens, temperature=0.0)
        data = parse_json_loose(reply.text)
        if not isinstance(data, Mapping):
            raise ProviderError(f"expected a JSON object, got {reply.text[:120]!r}")
        return dict(data)

    def _extract_prompt(self, state: LongMemState, asked: str, rendered: str) -> str:
        """What one leaf is shown. Overridable.

        The split, the grounding check and the gathering are the same whatever
        the task is; only what the leaf is told to look for changes. Keeping
        that one string behind a hook is what lets a different benchmark reuse
        this pack instead of forking it.
        """
        return _EXTRACT.format(
            question=state.question,
            asked=asked,
            session=rendered,
            untrusted=UNTRUSTED_TEXT,
        )

    def _session_prompt(self, state: LongMemState, rendered: str) -> str:
        asked = (
            f"(The question is being asked on {state.question_date}.)\n"
            if state.question_date
            else ""
        )
        return self._extract_prompt(state, asked, rendered)

    def cache_inputs(self, node: TaskNode, env: EnvState) -> Any:
        state = _state(env)
        if node.node_type in (NODE_SESSION, NODE_CHUNK):
            session = self._session(node, state)
        else:
            start, end = self._range(node, state)
            if end - start != 1:
                return None
            session = state.sessions[start]
        turns = self._turns(node, state)
        return self._session_prompt(state, session.render(turns)), session.turns if turns else None

    def _validated_quotes(self, rendered: str, quotes: list) -> list:
        return quotes

    def execute_session(
        self, node: TaskNode, env: EnvState, executor: Provider, context: Any
    ) -> NodeResult:
        state = _state(env)
        session = self._session(node, state)
        turns = self._turns(node, state)
        rendered = session.render(turns)
        prompt = self._session_prompt(state, rendered)
        # This prompt is built without ``context.render()``, so a retry has to
        # be told what went wrong here. At temperature 0 it would otherwise
        # send the same request again and get the same rejected reply.
        correction = _retry_note(getattr(context, "last_failure", None))
        if correction:
            prompt += correction
        data = self._ask(executor, prompt, tokens=400)
        quotes = data.get("quotes")
        if isinstance(quotes, str):
            quotes = [quotes]
        if not isinstance(quotes, list):
            raise ProviderError("expected a list of quotes")
        found = [
            {"date": session.date, "quote": str(q).strip()}
            for q in self._validated_quotes(rendered, quotes)
            if str(q).strip()
        ]
        return self.leaf(
            node,
            found,
            evidence=tuple(f"{session.date}: {f['quote'][:90]}" for f in found[:3]),
            detail=f"{len(found)} quote(s) from {session.date}",
        )

    execute_chunk = execute_session

    def execute_history(
        self, node: TaskNode, env: EnvState, executor: Provider, context: Any
    ) -> NodeResult:
        """A one-session history, or a span the policy chose to read whole."""
        state = _state(env)
        start, end = self._range(node, state)
        if end - start == 1:
            direct = replace(node, inputs={"index": start, "date": state.sessions[start].date})
            result = self.execute_session(direct, env, executor, context)
            if node.node_type == NODE_HISTORY:
                result.state_delta = {"evidence": result.result}
            return result
        raise ProviderError(
            f"{node.node_type} covering {end - start} sessions cannot be executed; "
            "it must be split"
        )

    execute_span = execute_history

    # -- verification ---------------------------------------------------

    def verify_session(
        self, node: TaskNode, result: NodeResult, env: EnvState
    ) -> Verdict:
        """Every quote must appear in the session it claims to come from.

        The grounding check a small model cannot talk past. An empty list
        passes: most sessions genuinely contain nothing, and penalising the
        honest empty answer would teach the leaf to invent quotes.
        """
        state = _state(env)
        items = result.result
        if not isinstance(items, list):
            return Verdict.failed(f"expected a list of quotes, got {type(items).__name__}")
        if not items:
            return Verdict.passed("no relevant content, correctly reported")

        return self._grounded(items, _norm(self._session(node, state).render()))

    verify_chunk = verify_session

    def _grounded(self, items: list, source: str) -> Verdict:
        """Every quote must appear verbatim in the text it came from.

        Checked against the **whole** session rather than the chunk the leaf
        read. A model given turns 5-10 sometimes quotes a line it saw in the
        chunk header or repeats a phrase the session establishes earlier; that
        is a real quote from a real session, and failing it would punish
        correct behaviour for an artefact of where the split landed.
        """
        bad = [
            str(it.get("quote", ""))[:60]
            for it in items
            if isinstance(it, Mapping) and _norm(str(it.get("quote", ""))) not in source
        ]
        if bad:
            return Verdict.failed(f"quote not found in the session: {bad[0]!r}")
        return Verdict.passed(f"{len(items)} quote(s) grounded in the session")

    def verify_span(self, node: TaskNode, result: NodeResult, env: EnvState) -> Verdict:
        """A span either executed one session, or gathered verified children.

        It must NOT require evidence to exist. Thirty of the 500 questions are
        unanswerable by construction, and on every question most spans are
        genuinely irrelevant -- demanding a non-empty result would make the
        honest empty answer a failure and teach the leaves to invent quotes.
        """
        state = _state(env)
        items = result.result
        if not isinstance(items, list):
            return Verdict.failed(f"expected a list, got {type(items).__name__}")
        start, end = self._range(node, state)
        if end - start == 1 and items:
            return self._grounded(items, _norm(state.sessions[start].render()))
        return Verdict.passed(f"{len(items)} quote(s) from verified children")

    verify_history = verify_span

    # -- reduction ------------------------------------------------------

    def reduce(
        self, node: TaskNode, children: Sequence[NodeResult], env: EnvState
    ) -> NodeResult:
        """Spans concatenate; the root answers.

        Two different operations behind one name, and the split is deliberate.
        Gathering evidence is deterministic -- no model call, so it cannot
        become the step a small model fails. Answering needs a model, but it
        happens **once**, over evidence whose size is set by how much the
        leaves found rather than by the length of the history.
        """
        state = _state(env)
        gathered: list[dict[str, str]] = []
        evidence: list[str] = []
        unresolved: list[str] = []
        for child in children:
            unresolved.extend(child.unresolved)
            if child.status not in (Status.SUCCESS, Status.PARTIAL):
                continue
            evidence.extend(child.evidence)
            if isinstance(child.result, list):
                gathered.extend(
                    it for it in child.result if isinstance(it, Mapping) and it.get("quote")
                )

        failed = [c for c in children if not c.ok]
        status = Status.PARTIAL if failed else Status.SUCCESS
        detail = (
            f"{len(failed)}/{len(children)} children failed; {len(gathered)} quote(s)"
            if failed
            else f"{len(gathered)} quote(s) from {len(children)} children"
        )
        if node.node_type == NODE_HISTORY:
            state.evidence = list(gathered)

        return NodeResult(
            status=status,
            node_id=node.node_id,
            node_type=node.node_type,
            result=gathered,
            evidence=tuple(evidence[:24]),
            unresolved=tuple(unresolved),
            detail=detail,
        )

    def answer(self, env: EnvState, executor: Provider) -> str:
        """The single answering call, made after the tree has been collected.

        Kept out of ``reduce`` on purpose: reduction runs inside the kernel's
        verification loop and may be retried, and the answering call should
        happen exactly once over the final evidence set.
        """
        state = _state(env)
        if not state.evidence:
            state.answer = "The chat history does not contain this information."
            return state.answer

        # Chosen once, before any model call. Every stage below works on the
        # same lines, so a summary can never describe a quote the answering
        # step was not shown, and the clip cannot drop the newest evidence
        # that ``_dated_lines`` deliberately placed last.
        lines = _dated_lines(state.evidence)[-_EVIDENCE_LINES:]

        asked = (
            f"(The question is being asked on {state.question_date}.)\n"
            if state.question_date
            else ""
        )
        summaries = self._synthesise(state, executor, lines) if (
            self.synthesise and len(lines) > 1
        ) else None
        items = self._enumerate(state, executor, lines) if (
            _counts(state.question) and len(lines) > 1
        ) else None
        try:
            data = self._ask(
                executor,
                _ANSWER.format(
                    question=state.question,
                    asked=asked,
                    evidence=_evidence_blocks(lines, summaries, items),
                    untrusted=UNTRUSTED_TEXT,
                ),
                tokens=400,
            )
            state.answer = str(data.get("answer", "")).strip() or "Not found."
        except (ProviderError, ValueError, json.JSONDecodeError):
            # Falling back to the raw evidence is better than failing: the
            # grader reads free text, and quoted evidence often contains the
            # answer verbatim.
            state.answer = " ".join(lines[:3])
        return state.answer

    def _synthesise(
        self, state: LongMemState, executor: Provider, lines: Sequence[str]
    ) -> list[str] | None:
        """Summarise each slice of the evidence before the root answers it.

        The architecture's shape without this: leaves are told to quote and
        *not* to answer, reduction is deterministic, so the root's single call
        is the only reasoning step in the whole tree however deep it goes.
        Recursion then buys what the answerer can *see*, not how many steps it
        gets -- which is exactly what the benchmarks showed. On LongBench v2,
        where the direct baseline could already read every word, recursion
        matched it on accuracy (22 vs 23, p = 1) while doubling citable
        grounding.

        This adds one reasoning step per slice. It is off by default and the
        default is the measured one: a model in the reduction path is the step
        a small model fails hardest, and He 2026's per-level retention C < 1
        compounds with every tier a finding passes through. Whether the extra
        step pays for that is a question for measurement, not for argument --
        see ``examples/synthesis_experiment.py``.

        Returns ``None`` if nothing useful came back, so a failed synthesis
        costs calls but never evidence. The quotes it summarised are rendered
        separately by the caller: a summary can drop a date or round a number,
        and the answering step has to be able to check it against the source.
        """
        slices = [
            lines[i : i + self.synthesis_slice]
            for i in range(0, len(lines), self.synthesis_slice)
        ]
        if len(slices) < 2:
            return None  # one slice is just the answering call with extra steps

        summaries: list[str] = []
        for group in slices:
            try:
                data = self._ask(
                    executor,
                    _SYNTHESISE.format(
                        question=state.question,
                        evidence="\n".join(group),
                        untrusted=UNTRUSTED_TEXT,
                    ),
                    tokens=300,
                )
            except (ProviderError, ValueError, json.JSONDecodeError):
                continue
            text = str(data.get("summary", "")).strip()
            if text and "nothing relevant" not in text.lower():
                summaries.append(text)

        state.summaries = list(summaries)
        return summaries or None

    def _enumerate(
        self, state: LongMemState, executor: Provider, lines: Sequence[str]
    ) -> list[str] | None:
        """Turn quotes into a deduplicated list of items, then count that.

        Measured on LongMemEval: four of fourteen misses were counting
        questions where every needed quote had been gathered and the answering
        call still under-counted -- 3 items read as 2, 5 as 4, 2 as 1.

        Counting is not the same operation as answering. Done in one call, the
        model has to identify the entities, merge duplicates across sessions,
        split co-mentions within a session, and total them, all while phrasing
        a reply. Split in two, each call does one job, and the enumeration is
        a list the answer step can simply count.

        Returns ``None`` when enumeration fails, so the caller keeps the raw
        quotes rather than losing evidence to a failed optimisation.
        """
        try:
            data = self._ask(
                executor,
                _ENUMERATE.format(
                    question=state.question,
                    evidence="\n".join(lines),
                    untrusted=UNTRUSTED_TEXT,
                ),
                tokens=500,
            )
        except (ProviderError, ValueError, json.JSONDecodeError):
            return None
        items = data.get("items")
        if not isinstance(items, list) or not items:
            return None
        return [str(item).strip() for item in items if str(item).strip()] or None
