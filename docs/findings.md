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

Keyed on `(model, node_type, assembled context)` — not on the goal string.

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
