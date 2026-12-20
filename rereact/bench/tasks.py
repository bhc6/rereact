"""A seeded extraction suite with known ground truth.

Synthetic, and honest about it: these documents are regular in a way real ones
are not, so a good score here is a sanity check, not evidence. Difficulty is
varied along the axis that matters for the capability question -- how many
fields must be tracked at once, and how far apart they sit.
"""

from __future__ import annotations

import random
from collections.abc import Iterator

from ..domains.ledger import LedgerState, make_ledger_task
from ..domains.textops import FieldSpec, TextOpsState
from .runner import Task

_COMPANIES = ["Acme", "Borealis", "Cygnet", "Delphi", "Equinox", "Fathom"]
_QUARTERS = ["Q1", "Q2", "Q3", "Q4"]
_CITIES = ["Oslo", "Lisbon", "Taipei", "Montreal", "Nairobi", "Perth"]

_FILLER = [
    "The board reviewed the figures and had no further comment.",
    "Operating conditions were broadly in line with expectations.",
    "No material changes to accounting policy were made this period.",
    "The audit committee met twice during the period under review.",
    "Currency effects were immaterial at the group level.",
]

#: Near-miss values placed in the document to punish sloppy reading. Each is
#: the right *kind* of thing in the wrong place -- a prior-year revenue, a
#: subsidiary's headcount, a secondary office. Picking one up still passes a
#: naive "is this string in the document?" check, which is the point: it
#: separates grounding from correctness.
_DISTRACTORS = [
    "Revenue in the prior-year quarter was {alt_revenue}.",
    "The {alt_city} branch employed {alt_headcount} people.",
    "A secondary office operates out of {alt_city}.",
]


def _document(rng: random.Random, *, noise: int, distractors: int = 0) -> tuple[str, dict[str, str]]:
    """Build a document and the exact strings a correct answer must contain."""
    company = rng.choice(_COMPANIES)
    quarter = rng.choice(_QUARTERS)
    revenue = f"{rng.randint(11, 99) / 10:.1f} million dollars"
    headcount = str(rng.randint(40, 990))
    city = rng.choice(_CITIES)

    sections = [
        f"# {company} {quarter} Report\n",
        f"## Revenue\nTotal revenue for the quarter was {revenue}.\n",
        f"## Headcount\nThe company employed {headcount} people at period end.\n",
        f"## Offices\nThe head office remains in {city}.\n",
    ]
    for i in range(noise):
        sections.insert(
            rng.randrange(1, len(sections) + 1),
            f"## Note {i + 1}\n{rng.choice(_FILLER)}\n",
        )

    if distractors:
        alt = {
            "alt_revenue": f"{rng.randint(11, 99) / 10:.1f} million dollars",
            "alt_headcount": str(rng.randint(40, 990)),
            "alt_city": rng.choice([c for c in _CITIES if c != city]),
        }
        for line in rng.sample(_DISTRACTORS, k=min(distractors, len(_DISTRACTORS))):
            sections.insert(
                rng.randrange(1, len(sections) + 1),
                f"## Background\n{line.format(**alt)}\n",
            )

    truth = {"revenue": revenue, "headcount": headcount, "city": city}
    return "\n".join(sections), truth


_SPECS = {
    "revenue": FieldSpec("revenue", "total revenue figure"),
    "headcount": FieldSpec("headcount", "number of employees"),
    "city": FieldSpec("city", "location of the head office"),
}


def ledger_suite(
    n: int = 12,
    *,
    seed: int = 7,
    depth: int = 3,
    breadth: int = 2,
    noise: int = 4,
    interference: int = 0,
) -> Iterator[Task]:
    """Yield ``n`` arithmetic tasks over a ledger document.

    ``interference`` is the discriminating knob, and the one to reach for
    first. It adds near-miss line items whose names shadow the quantities the
    question asks for ("Central revenue" vs "Central revenue, as restated"), so
    the task becomes one of keeping nearly-identical labels apart.

    ``depth`` -- how many operations compose into the answer -- was the knob
    this suite was built around, and it does **not** discriminate: measured on
    qwen3.6-flash, flat execution answers an 81-leaf expression at 100%. It is
    kept because it still varies tree shape, which matters for latency and for
    the concurrency claim, but a depth sweep alone will not separate systems.
    """
    rng = random.Random(seed)
    for i in range(n):
        # Alternate depths so one run covers easy and hard in proportion.
        d = depth if i % 2 else max(2, depth - 1)
        question, state = make_ledger_task(
            rng, depth=d, breadth=breadth, noise=noise, interference=interference
        )
        truth = state.answer

        def make_env(s=state) -> LedgerState:
            return LedgerState(
                document=s.document,
                quantities=dict(s.quantities),
                expression=s.expression,
            )

        yield Task(
            task_id=f"ledger-{i:02d}-d{d}",
            prompt=question,
            make_env=make_env,
            truth=truth,
            tags=(f"depth{d}", f"breadth{breadth}", f"interference{interference}"),
        )


def extraction_suite(
    n: int = 12,
    *,
    seed: int = 7,
    max_fields: int = 3,
    distractors: int = 0,
    filler_sections: int = 0,
) -> Iterator[Task]:
    """Yield ``n`` extraction tasks of increasing width and noise.

    ``seed`` is fixed so a run is reproducible; change it to check that a
    result is not an artefact of one sample.

    Two difficulty knobs, for when a model scores near 100% and the suite has
    stopped discriminating:

    ``distractors``
        Near-miss values that are present in the document but wrong. These
        defeat a naive "is this string in the document?" grounding check, so
        they separate *grounded* from *correct*.
    ``filler_sections``
        Extra irrelevant sections. This is the dilution axis -- the one that
        actually drives small models to fail, because the answer stops being
        findable in a single pass over a long context.
    """
    rng = random.Random(seed)
    names = list(_SPECS)[:max_fields]

    for i in range(n):
        width = 1 + (i % max_fields)
        noise = i // max_fields
        wanted = names[:width]
        document, full_truth = _document(
            rng,
            noise=noise + filler_sections,
            distractors=distractors,
        )
        truth = {k: full_truth[k] for k in wanted}
        fields = [_SPECS[k] for k in wanted]

        def make_env(doc=document, specs=fields) -> TextOpsState:
            return TextOpsState(document=doc, fields=list(specs))

        yield Task(
            task_id=f"extract-{i:02d}-w{width}-n{noise}",
            prompt=f"Extract {', '.join(wanted)} from the report.",
            make_env=make_env,
            truth=truth,
            tags=(f"width{width}", f"noise{noise}", f"distract{distractors}"),
        )
