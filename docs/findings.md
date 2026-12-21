# Findings

Everything here came from running the code, not from reasoning about it. Each
entry says what was measured, on what, and what it does not show.

All live numbers are from **qwen3.6-flash** via an OpenAI-compatible endpoint,
December 2026. Small samples. Treat them as directional.

---

## 1. Correct leaves, wrong answer: reduction is where trees break

**The run.** Fixed-depth decomposition on an extraction task, 6 documents with
planted near-miss values. Per-section extraction scored **50% exact** against
flat execution's **83%** — decomposing made it *worse*, at 7.5× the calls.

**The cause.** Every leaf was right. The merge was wrong:

```
[success] section: {'city': None}
[success] section: {'city': 'Montreal'}   <- "A secondary office operates out of Montreal"
[success] section: {'city': 'Nairobi'}    <- "The head office remains in Nairobi"

merged  -> {'city': 'Montreal'}   # tie-break: take the first
truth   -> {'city': 'Nairobi'}
```

Each section node saw only its own text, so neither could know the other
existed. The conflict is visible *only at the parent*, and the parent resolved
it positionally.

**Why it matters.** Decomposition isolates context — that is the point — but
isolation destroys exactly the information needed to reconcile the parts. The
harness had no capability problem and no verification problem. It had a
reduction problem, and reduction is the step the small-model literature talks
about least.

**The fix.** `conflict="flag"` is now the default: on disagreement the field
becomes `None`, the node becomes `PARTIAL`, and both candidates are recorded
in `unresolved` *with their sources*. The harness then retries the node whole
at a higher tier, because this is a context problem, not a capability problem —
a wider view resolves it, a smarter model alone would not.

This is also why `Budget.max_fan_in` exists and why the default reducer is
deterministic code. Reduction is capability-bounded too.

Encoded in `tests/test_textops.py::test_conflicting_sections_are_flagged_not_guessed`.

---

## 2. Verified ≠ correct

Across live runs the verifier passed **100%** while exact-match sat at **83%**.

The grounding check asks "does this string appear in the source?" A planted
distractor *does* appear — it is simply the wrong one. The check cannot tell a
head office from a branch office.

The bench therefore reports both columns, always. A verifier that never
disagrees with ground truth is not strong, it is uninformative. The gap is the
measurement.

This is the same failure mode ADaPT documented in its executor's self-assessed
success (>30 points above environment reward on WebShop, App. F) — just moved
from the model into the checker. Moving a judgement into code makes it
auditable, not automatically correct.

---

## 3. Concurrency: 1.80×, free

Siblings share only the parent's bindings, so they are independent. Wall-clock
should track tree *depth*, not node count.

| configuration | wall | per task | calls | correct |
|---|---|---|---|---|
| sequential | 67.4s | 8.4s | 2.0 | 8/8 |
| parallel ×8 | 37.5s | 4.7s | 2.0 | 8/8 |
| parallel ×8 + cache | 16.9s | 2.1s | 1.0 | 8/8 |

**1.80×** from parallelism alone, **3.99×** with caching, identical accuracy.

The speedup is bounded by tree *width*, not worker count: these trees are
binary, so ~2× is the ceiling and 1.80× is close to it. Wider fan-out would
gain more. This is the mechanism that makes recursion affordable for
interactive use — the usual objection to recursive harnesses is latency, and
most of it is an artefact of running independent work in sequence.

Results are order-stable: `test_parallel_run_gives_the_same_answer_as_sequential`
asserts the rendered tree is byte-identical either way.

**Caveat.** Parallel siblings cannot see each other's results. A domain whose
children depend on one another must keep `max_workers=1` or express the
dependency as depth.

---

## 4. Caching: 50% hit rate, half the calls

Cache keys now include the model, domain, node type, assembled context and
the domain's additional source and verification inputs.

The first measurement showed **0%**, correctly: one pass over distinct tasks
has nothing to reuse. Measuring the thing caching is actually for (repeated
sub-problems) gave **50%** hits and **2.0 → 1.0** calls per task.

Why tree-structured work caches well where flat trajectories do not: a flat
agent's context grows monotonically, so no two steps ever share a prefix. A
node's context here is assembled from bounded projections, so the *same*
sub-problem produces the *same* key — across retries, across parents, across
runs.

Two rules keep it honest:

- **Only verified successes are stored.** Caching a failure would make every
  retry return it instantly and never improve.
- **The model is part of the key.** A weak model's answer must never be served
  on behalf of a strong one.

---

## 5. Easy benchmarks measure nothing

Three suites were discarded before finding one that discriminated:

| suite | flat baseline | verdict |
|---|---|---|
| extraction, clean documents | 100% | saturated |
| extraction + 3 distractors | 83% | weak signal |
| ledger arithmetic, depth 4 | 100% | saturated |
| ledger arithmetic, depth 6 | 100% | still saturated |

Modern small models read well. Extraction is no longer a capability boundary
for them, so an extraction suite measures the suite, not the harness.

This is a result about **evaluation**, and it is why the project ships
difficulty knobs (`--depth`, `--distractors`) rather than a fixed suite: any
benchmark a harness saturates has stopped being evidence. External work agrees
that the harness dominates the measurement — HAL reports GAIA swinging
**30.91% → 74.55%** on the *same* model across harnesses.

**Honest status: the headline claim is not yet demonstrated.** No configuration
tested so far shows ReReAct beating flat execution on *accuracy*. It shows
equal accuracy at better latency and lower call counts. Finding the regime
where recursion wins on accuracy — or establishing that it does not, for this
model class — is the open work.

---

## 6. Design bugs the tests caught

Three the test suite found before any live run:

1. **Lookahead that flattened the tree.** The policy priced a hypothetical
   child as execute-or-escalate only, never as decomposable, so any task
   needing two levels was scored infeasible and collapsed to a flat call.
   Fixed by making the lookahead mirror the real recursion.

2. **Up-front estimates refusing to recurse at cold start.** With no data, the
   whole-tree probability estimate said "don't bother" — the branch that only
   exists for cold start. Now a *failed execution* triggers decomposition
   directly, which is ADaPT's actual mechanism, and the strongest available
   evidence that a node is too big.

3. **Escalating before splitting.** The first working demo solved the task by
   buying a bigger model. Correct for a generic harness, wrong for this one:
   depth is supposed to be cheaper than parameters. Escalation is now
   suppressed while a node can still be split.

All three were the same mistake — trusting a prior over an observation.

---

## 7. The context question, answered by measurement

**Claim tested:** recursion substitutes for compression, so the per-call
context stays bounded while the task grows without limit.

**Result: supported.** `examples/context_experiment.py`, offline, with a probe
model that degrades past 1500 characters:

| sections | document | ReReAct peak | depth | solved | flat peak | solved |
|---|---|---|---|---|---|---|
| 2 | 158 | 672 | 2 | yes | 786 | yes |
| 8 | 489 | 1414 | 0 | yes | 1414 | yes |
| 32 | 2,199 | 1200 | 3 | yes | 1857 | no |
| 64 | 4,483 | 1442 | 4 | yes | 1931 | no |
| 128 | 9,156 | 1106 | 5 | yes | 1428 | yes |
| 256 | 18,676 | 1243 | 5 | yes | 1825 | no |
| 512 | 37,716 | 1500 | 5 | no | — | no |

Over a **239x larger document** the peak recursive prompt plateaus at **1.06x**
across the upper half of the range, staying between 672 and 1500 characters.
ReReAct solves up to 256 sections; flat execution stops at 16.

The context is *not* infinite. Each node's is small and roughly constant; the
**task** is what is unbounded. Depth absorbs size.

### What had to be fixed first

The claim was **false** when first measured — ReReAct's peak prompt was
identical to flat's (8978 chars at 64 sections), because three separate leaks
each put a task-sized constant in front of every node:

1. **`GlobalGoal` clipped instead of summarising.** A task string listing 128
   field names filled the 600-char global budget at every node and every depth.
   Truncation is the dangerous failure: it leaves a list that *looks* complete
   but silently drops its tail. Now reduced to head + declared count
   (`"extract a, b, c and 125 more field(s) from the report"`).
2. **The glossary was global.** Every field's description reached every node.
   A schema is per-node evidence, not a global invariant.
3. **Only one split axis existed.** `TextOpsDomain` split by section, so a wide
   schema never got narrower — a 2-section node with 128 fields to find is just
   as unreadable as a 128-section document. Nodes now split along whichever
   axis is over budget.

**Order matters, and the first attempt got it backwards.** Splitting the schema
first produces N children that each re-read the *same* full text, so the text
axis never shrinks and the work is multiplied by N for nothing. Text first,
schema second.

### `fits()`: two different kinds of "cannot"

A node can be out of reach two ways, and conflating them is a real bug:

- the model is **bad at this task** — measured by `p_hat`, answered by retry,
  escalation or splitting
- the input **cannot be assembled at all** — which no retry fixes, and which
  escalation only fixes by buying a bigger window

`DomainPack.fits()` reports the second. The policy then never prices EXECUTE
for that node, so the oversized prompt is never built. This is what makes
"nothing is summarised away" true operationally rather than aspirationally.

The residual plateau (~1500 chars) is the harness's own floor: global goal,
node task line, schema slice, retry feedback. It sets the smallest model
ReReAct can drive, and it does not move with task size.

## 8. Batching: earned width, not configured width

Harness overhead is **0.11 ms** per run against ~8.4s of model latency —
0.0013%. Code optimisation is worthless here; removing calls is everything.

First implementation batched at the domain's full declared width immediately.
On the demo that turned 18 calls into 22: the scripted model could not hold 3
questions at once, every batch failed, and 12 items were re-run alone. Batching
at a width the model has not earned is strictly worse than not batching.

The fix mirrors how depth already works — width ratchets:

| state | chosen width |
|---|---|
| cold start | 2 (one exploratory step) |
| width 2 proven | 3 |
| width 3 proven | 4 |
| failure at width 2 | 1, and every wider width is capped too |

Monotonicity is what makes it cheap: success rate cannot *rise* with width, so
a measured failure at 3 caps the estimate for 4 and 8. Without that cap the
policy rediscovers the same failure once per width.

Batch outcomes are recorded under a separate capability key (`field@4`) so one
confused 8-way call cannot drag down the solo `p_hat` that drives
decomposition. Every item is verified individually; failures re-run alone.

Live, qwen3.6-flash, ledger depth 5, 8 tasks, 8/8 correct throughout:

| configuration | wall | speedup |
|---|---|---|
| sequential | 71.0s | — |
| parallel x8 | 37.9s | 1.87x |
| + cache | 18.1s | 3.92x |
| + batch | 16.5s | **4.29x** |

Batching adds 0.37x on top of concurrency and caching — real, and much smaller
than the other two. On this domain most sibling groups are already small.

---

## 9. The accuracy claim: three negative results, and what they mean

The headline claim -- recursion raises accuracy -- was only ever shown against a
*scripted* model built to fail the way recursion fixes. This section is the
attempt to show it on a real one, and the attempt **failed**. Recording that
properly matters more than the mechanisms above, because it bounds what the
project may claim.

> **Read with §11.** These probes are what eventually located the real claim.
> Every one of them made the *reasoning* harder while keeping the input small
> enough to read in one call -- and flat never broke, because reasoning was
> never the binding constraint. §11 changes the variable these sweeps held
> fixed, and the same flat baseline collapses from 100% to 8%. The negative
> results below are not a failed chapter; they are how the positive one was
> found.

### What was tried

`examples/frontier_probe.py` sweeps difficulty against the **flat baseline
only**. That is the cheapest possible probe: if flat still scores 100%, no
harness comparison at that setting could mean anything.

**Sweep 1 -- composition depth.** The design's own prediction was that depth
breaks small models.

| setting | leaves | flat exact |
|---|---|---|
| depth 3, breadth 2 | 4 | 100% |
| depth 5, breadth 2 | 16 | 100% |
| depth 6, breadth 2 | 32 | 100% |
| depth 4, breadth 3 | 27 | 100% |
| depth 5, breadth 3 | 81 | 67% |

Flat execution composes **81 arithmetic leaves** and gets 67% -- and the
failures at that size are as much timeouts and truncation as reasoning errors.
Composition depth is not the frontier.

**Sweep 2 -- interference.** The probe's own suggested next axis: near-miss
line items whose names shadow the quantities asked for ("Central revenue" at
870 sitting beside "Central revenue, as restated" at 23).

| setting | leaves | flat exact |
|---|---|---|
| depth 3, interference 0 | 4 | 100% |
| depth 3, interference 8 | 4 | 100% |
| depth 4, interference 16 | 8 | 100% |

**Sweep 3 -- raw one-shot, no harness at all.** A 64-leaf expression over a
6,612-character document carrying 32 distractors: **4/4 correct in a single
call**. Restating the question semantically rather than spelling out the
formula ("add every revenue and grant, subtract every returns and costs,
ignoring restated lines") also scored 4/4.

### What this means

**qwen3.6-flash does not fail at this task class.** Not at depth, not under
interference, not without the formula spelled out. The ledger domain cannot
discriminate between harnesses on this model, and no amount of extra sweeping
will change that -- the task is simply inside the model's envelope.

Three conclusions, in order of how much they cost the project:

1. **The accuracy claim remains unproven on real models.** It is shown only on
   a scripted model. That is a statement about the *mechanism* working as
   designed, not evidence that real small models need it. The README says so.
2. **"Small model" has moved.** A 2026 flash-class model reads 6KB and composes
   64 operations reliably. The harness was designed against an implicit picture
   of a 2B model that cannot. Tasks that are hard for *that* model are not hard
   for this one, and the right response is to find where the boundary actually
   sits now -- not to assume it is where it used to be.
3. **The measured wins stand on their own.** Latency (4.29x), bounded context
   (1.06x over a 239x task), zero-call cache reuse across processes, and the
   refusal-to-guess reducer are all real, all measured on live models, and none
   of them depend on the accuracy claim.

### What would actually test it

The honest next step is a task class where a flash-class model demonstrably
fails, which on current evidence means leaving synthetic suites behind:

- **Genuinely long context** -- 50-100KB, where the answer requires combining
  facts that cannot co-occur in one window at all. The context experiment shows
  the harness handles this structurally; what is untested is whether it helps
  *accuracy* there.
- **A smaller model.** The claim is about small models; qwen3.6-flash may
  simply be too strong. A 1-3B local model is the right subject.
- **Real documents.** Synthetic regularity is itself a form of ease. Every
  document here is machine-generated with a uniform shape.

### Two bugs this hunt exposed

- `make_ledger_task` shuffled `lines[1:]` -- a *copy* -- so the document was
  never shuffled and figures appeared in exactly the order the question needed
  them. Fixed; the suite had been easier than intended for its whole life.
- Interference values were drawn without excluding the true value, so a
  distractor could silently coincide with the right answer (1-in-990 per item,
  which at 16 items per task over a suite would happen). Now excluded by
  construction.

---

## 10. C is a property of verification, not of decomposition

[He 2026](https://arxiv.org/abs/2609.17464), *Decomposition Buys Integrity, Not
Yield*, models a decomposition as a tree where an agent handed `b` items
retains each with probability `r(b) = C·b^-δ`. A depth-k tree then yields
`C^k · N^(1-δ)`, so task size and architecture separate, and because **C ≤ 1**
every extra tier can only hold yield steady or lower it. Flat is optimal for
yield. Measured on 600 production deep-research traces: **δ = 0.34, C = 0.571**
— each tier keeps about 57% of what a flat arrangement would.

That is the same conclusion §9 reached empirically, from the other direction,
and it explains why: recursion was never going to raise accuracy on a task the
flat model could already do. It also matches the broader 2026 picture —
[Kim et al. (Nature MI)](https://www.nature.com/natmachintell/) find
collaboration gains shrink and turn negative as single-agent baseline ability
rises, and a DeepMind/MIT sweep of 180 configurations reports multi-agent
coordination helping up to 80% on cleanly parallel tasks and hurting up to 70%
on sequential ones.

**But He's traces have no verifier.** A hop that silently drops a finding is
gone. This harness verifies every leaf and retries, which should raise C. The
question is by how much, and `examples/retention_experiment.py` measures it
with a model whose per-finding loss rate is known and tunable.

| per-hop loss | no verification | shape + grounding | **+ completeness** |
|---|---|---|---|
| 25% | 75% (C=0.909) | 75% (C=0.909) | **100% (C=1.000)** |
| 50% | 48% (C=0.785) | 48% (C=0.785) | **98% (C=0.994)** |
| 70% | 30% (C=0.667) | 30% (C=0.667) | **88% (C=0.969)** |

At 70% per-hop loss, yield goes **30% → 88%** for 20% more calls (136 → 163).

(16 findings, 8 trials, identical tasks and identical per-trial losses across
all three columns — the provider is reseeded from the trial index, so row *i*
drops exactly the same findings in every configuration.)

### Why ordinary verification does nothing here

The middle column is the interesting one: shape-and-grounding verification —
the kind this harness shipped with — moves C by **0.000**. The reason is
structural, not a tuning problem.

**A leaf verifier cannot distinguish a dropped finding from an absent one.**
`null` is a *correct* answer when the text is genuinely silent, and under
decomposition most sections are silent about most fields. The leaf has no way
to know its null is wrong, so it passes, and the finding is lost with every
check reporting success.

Verification as normally built catches **wrong** answers — hallucinated spans,
bad types, failed arithmetic. It does not catch **missing** ones. That
asymmetry is exactly what He's C < 1 encodes: loss is invisible at the level
where it happens.

The completeness check closes it by asking a different question — *was
something stated in this text that I failed to return?* — at the node that can
still see the text. That is cheap, local, and worth 50 points of yield.

### Refinement of He's result

C ≤ 1 still holds: a level cannot return more than it was given, so flat
remains yield-optimal and no verifier overturns that. What the measurement
shows is that **C is not a constant of decomposition — it is a property of the
verifier**. He measures 0.571 for unverified production hops; a completeness
check moves the same quantity to ~1.0. The price of buying context integrity
with depth is therefore set by verifier design, and it can be driven close to
zero.

### Two generator bugs this exposed

Both measured the experiment rather than the harness, and both inflated the
difficulty:

1. **Shared values.** Two findings with the same value cannot be told apart in
   the result, so a correct answer scores as a miss for one of them. Every
   finding now gets a distinct value.
2. **Colliding field names.** With 8 field kinds and 16 findings, the second
   half reused the first half's names (`headcount` / `headcount_site1`) under
   near-identical descriptions. The model's "wrong" answers were almost all the
   *other site's* value — a genuine ambiguity in the question. The pool is now
   24 distinct fields, so a 16-finding task repeats nothing.

The second one is the more instructive: it did not show up as an error. It
showed up as the reducer flagging conflicts, because two sections legitimately
disagreed about what `headcount` meant. The harness was behaving correctly on a
malformed question.

### A harness bug this exposed

The first completeness run made yield *worse* — 88% → 23%. The check was
correct (it caught 14 real drops); the propagation was not. The kernel stopped
at the first failed sibling, so one bad section discarded the fifteen good ones
beside it.

That short-circuit is right for ordered plans and wrong for map-style fan-out,
and only the domain knows which it has. `DomainPack.siblings_are_independent()`
now says, defaulting to the conservative `False`; `TextOpsDomain` returns
`True`. Visible in the offline bench as fixed-depth-1 going from 3.5 to 10.5
calls at unchanged accuracy — it was previously "saving" calls by discarding
work it had already paid for.

### Live validation

The table above uses a scripted model whose loss is silent and uniform. Against
live `qwen3.6-flash` (16 findings, 3 trials, same generator):

| configuration | yield | calls | C/level |
|---|---|---|---|
| no verification | 88% | 136.0 | 0.956 |
| shape + grounding | **98%** | 140.7 | **0.995** |
| + completeness | 98% | 140.3 | 0.995 |

Verification is worth **+10 points** live, and the ordering differs from the
scripted run in an informative way. Offline, shape-and-grounding moved C by
exactly 0.000 and only completeness helped. Live, shape-and-grounding captures
nearly all of the gain and completeness adds nothing measurable.

Both results are consistent once you ask *what the model does when it fails*.
The scripted model fails in exactly one way, by returning a well-formed `null`
-- invisible to any check that does not know what should have been there.
A real model's failures are mixed: malformed JSON, wrong types, values quoted
from the neighbouring section. Shape-and-grounding catches those, and on this
model they are most of the loss. The silent-null case that completeness exists
for is rare enough at 3.3% residual loss that it cannot be resolved in 3 trials.

So **which verifier pays depends on how the model fails**, and the two
measurements bracket the cases rather than contradicting each other:

| failure mode | caught by | measured |
|---|---|---|
| malformed, mistyped, misquoted | shape + grounding | live: 88% → 98% |
| silent omission | completeness | scripted: 30% → 88% |

A harness that wants C near 1 on an unknown model needs both, which is what
this one ships.

### What this changes

**C is a property of the verifier, not of decomposition.** Confirmed on both
scripted (0.667 → 0.969 at 70% loss) and live (0.956 → 0.995) models. He's
0.571 measures *unverified* hops; verification is the lever, and it moves the
quantity his model treats as a constant.

This does not overturn his result. C ≤ 1 still holds — a level cannot return
more than it was given — so flat remains yield-optimal and depth still only
buys bounded context. What changes is the **price**: at C = 0.571 a 4-level
tree keeps 11% of what flat would; at C = 0.995 it keeps 98%. Depth is
affordable exactly to the extent the verifier is good.

The practical form of the claim: *do not decompose without a completeness
check*. Decomposition without one is the configuration He measured, and it
costs what he says it costs.

---

## 11. LongMemEval with a 24,000-character baseline

[LongMemEval](https://arxiv.org/abs/2410.10813) (ICLR 2025) contains
500 questions over chat histories of ~50 sessions and **~490,000 characters** --
about 122K tokens of real, human-written conversation.

Stratified sample of 120 questions (20 per type), `qwen3.6-flash` as both
solver and judge, official grading prompts from the benchmark repo:

| question type | ReReAct | flat (truncate) |
|---|---|---|
| knowledge-update | **20/20** | 4/20 |
| single-session-assistant | **19/20** | 1/20 |
| single-session-user | **18/20** | 1/20 |
| single-session-preference | **13/20** | 1/20 |
| multi-session | **12/20** | 0/20 |
| temporal-reasoning | **12/20** | 0/20 |
| **total** | **94/120 = 78%** | **7/120 = 6%** |

### Limits of this historical comparison

The original run imposed a 24,000-character limit on the baseline. The reported
5% coverage came from that limit and overstated the content when whole sessions
did not fit. This run also predates corrections to cache isolation, quote
validation and solver timing. Use `--baseline full` for a new comparison if
the model can accept the entire history. The table does not measure that case.

### The retrieval ceiling

The real competition on this benchmark is retrieval, not truncation. The data
file carries BM25 session-level recall, measured over all 500 questions:

| top-k | recall |
|---|---|
| @1 | 60.4% |
| @5 | 76.0% |
| @10 | 79.2% |
| @50 | 85.6% |

At top-5 the retriever omitted the gold session 24% of the time. Recursion
schedules all sessions, but failed extraction and verification can still
leave the answerer without the relevant information.

### Where it still fails, and why

The weak types are temporal reasoning and multi-session (12/20 each). The
recurring cause in both is **counting or dating across sessions** -- from the
60-question sample, where every case could be inspected:

| question | truth | answered | quotes gathered |
|---|---|---|---|
| how many items of clothing to pick up? | 3 | 2 | 4 |
| how many projects have I led? | 2 | 1 | 5 |
| how many model kits? | 5 | 4 | 6 |
| total driving hours? | 15 | 7 | 3 |

The evidence arrives. The single answering call under-counts it. This is the
same failure as §1 -- correct leaves, wrong reduction -- and it is **not** a
prompt problem: deduplicating and counting entities across quotes is a
different operation from answering a question, and nothing in the tree performs
it. A domain that answered counting questions properly would need an
aggregation node between the gathering and the answer.

That bounds the claim honestly: this architecture buys **coverage**, and
coverage is what the retrieval-ceiling result says is scarce. It does not buy
aggregation, and on questions where aggregation is the hard part it performs
like a flat model handed the right evidence.

### Trying to fix the aggregation gap: +3.3 points, from the wrong place

The obvious fix is to make counting its own step. `_counts()` detects a
counting question, and a separate call enumerates the distinct items before
the answer step counts the list. Each call then does one job instead of
identifying entities, merging duplicates, splitting co-mentions and phrasing a
reply all at once.

On the 60-question sample it moved the score from 46/60 to **48/60**, and
both gains were on
*preference* questions. On counting questions it changed every answer and
fixed none:

| question | truth | before | after |
|---|---|---|---|
| how many items of clothing? | 3 | 2 | 2 |
| how many projects have I led? | 2 | 1 | 5 |
| how many model kits? | 5 | 4 | 4 |
| total driving hours? | 15 | 7 | 11-12 |

Inspecting the model-kit case explains it. The five kits (a 1/16 tank, a 1/48
Spitfire, a 1/72 B-29, ...) are scattered through a 15,925-character session
that is mostly *assistant* advice, in which the word "model" appears dozens of
times in sentences about nothing countable. Identifying the five is a careful
reading of a long session, not a merge over clean quotes. The enumeration step
is sound and does what it says; the task underneath is simply harder than the
plumbing gap I assumed.

Recorded as a negative result on the mechanism, not a win for it: the step
stays because it pays for itself elsewhere, and because *not* separating
counting from answering has no argument in its favour. But the aggregation
ceiling is real and this did not lift it.

### A kernel bug the benchmark exposed

Two of sixty questions died outright with HTTP 400: the provider's content
filter rejected a single session out of fifty, on topics (an asylum
application, a change of religious belief) that are ordinary chat history. The
exception unwound through forty-nine finished siblings and out of the harness.

`domain.execute()` was the one call in the leaf path with no guard around it.
A refusal is now a failed leaf -- retried, escalated, routed around, and
recorded against the model's capability like any other failure. Same lesson as
`siblings_are_independent`, one layer down: **a local failure must stay
local**. After the fix, zero harness errors in 60 questions.

### The bug that nearly buried the result

The first version scored **0/3**, and the cause was mine. Sessions reach 43,000
characters, so the renderer clipped them to the leaf's 6,000-character budget.
The first question's answer sat 34% of the way into a 17,929-character session
-- in the part that was dropped.

Truncating inside a leaf reintroduces the exact failure recursion exists to
prevent, one level below where any check can see it: the leaf reads what it was
given, finds nothing, and correctly reports nothing. Every verifier above it
passes. The evidence simply never existed.

Sessions now split by turns, like everything else. **0/3 → 4/5.** The rule the
harness already applied to documents had to be applied to its own renderer:
*when it does not fit, split it -- never clip it.*


---

## 12. Intermediate synthesis: a null result, and what the failures really are

§11 ended on an architectural observation: leaves are told to quote and *not*
to answer, reduction is deterministic, so however deep the tree goes, the
root's single call is the only reasoning step in it. Recursion then buys what
the answerer can **see**, not how many steps it gets -- which is exactly what
LongBench v2 showed, where the direct baseline could already read every word
(22 vs 23 correct, p = 1, with twice the citable grounding).

The obvious next move is to add a reasoning step: summarise each slice of the
gathered evidence with a model call before the root answers. `LongMemDomain`
now has that behind `--synthesise` (off by default -- the default is the
configuration the benchmarks were measured in).

### The experiment

The two weak types that motivated it, on the same 40 questions from the
120-question sample (multi-session 20, temporal-reasoning 20), `qwen3.6-flash`
as solver and judge, paired against a fresh control run on the current code:

| | control | with synthesis |
|---|---|---|
| accuracy | 23/40 (57.5%) | 24/40 (60.0%) |
| multi-session | 12/20 | 13/20 |
| temporal-reasoning | 11/20 | 11/20 |
| calls (leaves cached) | 9065 | 45 + 31 synthesis |

One question changed, from wrong to right ("140 hours", answered 115 without
synthesis). Discordant pairs 1 vs 0: exact McNemar **p = 1**. Synthesis fired
on 9 of 40 questions (it needs more than one slice; slice size 4); on those
9 it scored 6/9 against the control's 5/9.

**No measurable gain.** The cost is small (31 extra calls across 40 questions,
0.78 per question) but it is not free of risk: a model in the reduction path
is the step small models fail hardest, and each tier multiplies He 2026's
per-level retention C < 1. On this evidence the toggle is not worth turning
on, and the default stays off.

### The more useful finding: most weak-type misses are not aggregation

Classifying the 16 weak-type misses from the 120-question run by how much
evidence reached the answerer:

| evidence gathered | count | what it means |
|---|---|---|
| 0 quotes | 4 | extraction found nothing |
| 1 quote | 4 | one quote; nothing to merge or aggregate |
| 2–4 quotes | 3 | |
| > 4 quotes (synthesis can act) | 5 | |

**8 of 16 misses (50%) had at most one quote.** For those the answerer never
had the material -- the failure is at the leaf (extraction or retrieval from
the session text), or the evidence sits in a session the leaf did not read
carefully enough. Synthesis, enumeration, or any better aggregation cannot
fix a question whose evidence never arrived.

So the weak types decompose into two different problems, and the aggregation
channel we kept trying is the smaller one:

1. **Coverage within a session** -- the leaf reads a 15,000-character session
   and misses the sentence that holds the answer, or the quote is rejected by
   grounding validation, or the session's relevant text was in the chunk the
   leaf did not have emphasised. This is where half the losses are.
2. **Aggregation across quotes** -- evidence arrives and the root under- or
   over-counts. Real, but ~5 of 16.

This is consistent with the retrieval-ceiling argument: the harness schedules
every session, but a scheduled leaf that does not quote the right sentence is
the same loss as a retriever that omitted the session. **The leaf's recall is
the next frontier, not the reducer's.**

### What was measured against what

- Control arm: `examples/longmemeval.py --data .lme_weak40.jsonl -n 40`,
  40 questions, current code (post quote-validation fix), fresh cache, no
  synthesis: 23/40.
- Synthesis arm: same file, same 40 questions, same leaf cache,
  `--synthesise --synthesis-slice 4`: 24/40.
- The paired design matters: the 120-question run's weak-type figure (24/40)
  was taken on older code and is *not* the control. Comparing against it would
  have made synthesis look like a wash rather than show what changed.

The slice size (4) is its own parameter rather than the tree's fan-out (8):
measured against the 120-question run, the questions that most need
aggregation gather a median of 3 quotes, so slicing at 8 would leave synthesis
inactive on 34 of those 40.
