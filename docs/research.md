# Research plan

What would need to be true for ReReAct's central claim to hold, and how to
find out. Written so a negative result is as publishable as a positive one.

## The claim

> A capability-aware recursive harness can turn tasks that exceed a small
> model's reliable envelope into trees of atomic actions it *can* execute,
> recovering accuracy that model cannot reach in a single pass.

**Current status: not demonstrated.** See [findings.md](findings.md) §5. What
is demonstrated is equal accuracy at 1.80× lower latency (3.99× with caching)
and half the calls. That is a systems result, not the capability result.

## Why the claim is not obviously true

Two measured pressures cut against it:

- **Decomposition gains grow with model size.** EffGen: 3.6% at 1.5B vs 7.9%
  at 32B, while prompt-compression gains run the other way (11.2% vs 2.4%).
  If splitting helps *big* models more, a small-model-first harness is pushing
  uphill — unless the splitting comes from structure rather than the model.
- **Gating gains shrink as the model strengthens.** DeReAct: +6.5–7.0 points on
  Qwen3-Coder-480B, ≈0 on Opus 4.5.

Both suggest the win, if any, lives at the *small* end and depends on
decomposition being **structural** — templates and environment boundaries, not
model planning. Every domain pack here is built that way on purpose.

## Experiment 1 — the capability-boundary curve

The headline measurement. Hold the task set fixed; vary model size.

```bash
python examples/live_experiment.py --models <small>,<mid>,<large> \
    --domain ledger --depth 6 -n 40 --escalate
```

Report, per model: exact-match, verifier-pass, **escalation rate**, calls,
tokens, wall-clock, tree depth.

**What the curve means.** Escalation rate against model size *is* the
capability boundary, measured rather than argued. A task class where a 2B model
escalates rarely and total cost (escalations included) beats flat execution is
a class the harness owns. One where it escalates constantly is not.

**Falsifier.** If ReReAct never beats flat on accuracy at any size, the
capability claim is dead and the project is a latency/caching result. Say so.

## Experiment 2 — does depth buy anything?

Ablate the mechanism directly: `max_depth` ∈ {1, 2, 3, 4, 6} on fixed tasks.

ADaPT's analogue (ALFWorld success rising with `d_max`, and `k_max` scaling
with recipe depth) is the shape to look for. A flat line means the recursion
is decorative.

## Experiment 3 — verification ablation

Turn `verify()` into `always_pass` and re-run.

Predicted: catastrophic collapse, because 0.8²⁰ ≈ 1% versus ≈85% with retries.
This is the cheapest experiment and the one that most directly tests the
design's core arithmetic.

## Experiment 4 — self-report vs measured capability

Replace `p_hat` with the model's own "can I do this?" judgement.

ADaPT measured self-assessment running >30 points above environment reward on
WebShop. If substituting self-report degrades routing here too, that
generalises the finding beyond ADaPT's setting. If it *doesn't*, the whole
capability table is unnecessary machinery and should be deleted.

## Experiment 5 — where reduction breaks

[findings.md](findings.md) §1 found correct leaves merging into a wrong answer.
Sweep fan-in and conflict rate; compare `flag` / `first` / `last` / `collect`
and a model-based reducer.

Hypothesis: `flag` + escalate-whole dominates on conflict-heavy inputs, and a
model reducer degrades with fan-in — which would make `max_fan_in` a
capability bound rather than a tuning knob.

## Experiment 6 — second domain

Everything so far is text. A second domain with the three properties
(splittable / verifiable / reducible) is needed before any claim generalises.

Candidates, in order of fit:

| domain | split by | verifier | reduction |
|---|---|---|---|
| SQL / data pipelines | tables, stages | execute; check schema + invariants | code (join/concat) |
| Repo-scale code edits | files, failing tests | compiler, test suite | apply patches, re-run |
| Desktop automation | app, window, form | accessibility-tree state assertions | state diff |

Desktop automation is the interesting one: accessibility trees cost **78–96%
fewer tokens** than screenshots, which suits small models, and state assertions
give exactly the code-checkable verifier the kernel needs.

## Reporting rules

1. **Both columns, always.** Verifier-pass and exact-match. The gap is the
   measurement, not an embarrassment.
2. **Cost alongside accuracy.** Calls, tokens, wall-clock, escalation rate.
   An accuracy win at 10× cost is a different claim.
3. **Fixed seeds, reported n.** Everything here is small-sample so far.
4. **Saturation is a result.** Four suites were discarded for being too easy
   (findings §5); that belongs in the write-up.
5. **Name the harness.** Cross-harness comparisons are meaningless otherwise —
   same model, different harness, 30.91% vs 74.55% on GAIA.

## Related work

The combination is the contribution; each ingredient exists.

| Mechanism | Prior work | Difference here |
|---|---|---|
| Decompose only on executor failure | [ADaPT](https://arxiv.org/abs/2311.05772) | priced against escalation; `p_hat` from verifier logs |
| Parent-plan re-injection | [ReCAP](https://arxiv.org/abs/2510.23822) | five projections, each with a character budget |
| Capability-guided recursive tool decomposition | [TaReD](https://arxiv.org/abs/2610.11268) | capability = measured success, not a tool hierarchy |
| Harness as the recursive unit | [RAH](https://arxiv.org/abs/2606.13643) | small base model; priced recursion |
| Branch-isolated context | [TreeFlex](https://arxiv.org/abs/2610.20334) | per-node assembly + context-keyed cache |
| Weak-to-strong escalation | [LEASH](https://arxiv.org/abs/2610.22280), [step-level cascades](https://arxiv.org/html/2604.27151) | one priced option among three, suppressed while splitting is possible |
| Harness distillation | [Harness-Zero](https://arxiv.org/abs/2609.24974), [HAD](https://arxiv.org/abs/2610.02858) | complementary: verified trees are training data |

**On distillation.** Harness-Zero distilled an evolved harness into Qwen3.5-9B
for 23.3% → 44.3%, beating the 41.7% of the base model *with* the harness
attached. HAD got a 1.7B student to 63.4% on ALFWorld, above its 8B teacher.

That is not a threat to this line of work, it is the next step: ReReAct
produces **verified execution trees**, which are exactly the supervision such
methods consume. A distilled model then needs fewer levels for the same task —
and that reduction in required depth is itself measurable with the tooling
already here.

**Name collision, stated plainly.** [DataCross](https://arxiv.org/abs/2601.21403)
(Findings of EMNLP 2026) uses `reReAct` for a "recursive Reasoning–Act
mechanism" — same abbreviation, similar expansion, built on GPT-4o as a
code-debug loop inside a cross-modal analysis agent. The distinguishing claims
here are the capability-estimated stopping rule, the small-model constraint,
budgeted per-node context, and priced escalation. A rename is worth
considering; citing it is mandatory either way.
