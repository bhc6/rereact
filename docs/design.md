# Design

Why the kernel is shaped the way it is. For what was *measured*, see
[findings.md](findings.md).

## The premise

Most harnesses treat the model as the capable part and themselves as plumbing.
ReReAct assumes the model is a component that is reliable on narrow operations
and unreliable on wide ones, and that the harness's job is to keep lowering a
task's difficulty until every leaf lands inside that envelope.

The external evidence for taking the harness seriously is strong: HAL reports
GAIA scores of **74.55% vs 30.91%** for the *same model* under different
harnesses. If harness design can move a benchmark by 44 points, it is not
plumbing.

## Three decisions, three options

Every node is priced on the same two axes — probability of success and
expected cost — and the cheapest option clearing a reliability bar `tau` wins.

```
p = capability.p_hat(model, node_type)     # from verifier logs
r = retry limit

EXECUTE    P = 1-(1-p)^r             E[C] = c_exec * (1-(1-p)^r)/p
DECOMPOSE  P = P_plan * prod P_i * P_reduce
                                     E[C] = c_plan + sum E[C_i] + c_reduce
ESCALATE   P = p_hat(bigger model)   E[C] = that tier's cost
```

**Ordering matters more than the arithmetic.** When nothing clears `tau`, the
harness prefers *splitting* over a doomed flat attempt, and suppresses
escalation entirely while a node can still be split. Depth is supposed to be
cheaper than parameters; a harness that buys a bigger model first is a
different system wearing this one's name.

### Why estimates are not trusted at cold start

The up-front estimate is worst exactly when there is no data — and it was
measurably wrong, refusing to recurse on its first real run. So a **failed
execution** triggers decomposition directly, regardless of what the estimate
said. This is ADaPT's actual mechanism ("intervening only if the task is too
complex for the executor"), and it is the strongest evidence available that a
node is too big.

### Why `p_hat` comes from verifiers, never self-report

ADaPT measured its executor's self-assessed success running **>30 points above
the environment reward** on WebShop, which made the algorithm stop decomposing
exactly when it should have gone deeper (App. F). `p_hat` is a Beta posterior's
lower confidence bound over verified `(model, node_type)` outcomes. The lower
bound, not the mean, so three lucky successes do not read as reliability.

## Context: five projections, each budgeted

```
C_v = G*  global goal + invariants, visible at every depth
    + L_v this node's own task
    + P_v constraints and bindings from the parent
    + E_v only the evidence this node needs
    + T_v tool interfaces, injected on demand
```

A node never inherits the parent's transcript. Each section has its own
character budget, so a leaf's context is bounded no matter how deep or wide the
tree grows — `test_deep_node_context_does_not_grow_with_depth` pins this.

This is also what makes the cache work. A flat agent's context grows
monotonically, so no two steps share a key. Here the *same* sub-problem
produces the *same* key, across retries, parents and runs.

## Verification is the load-bearing wall

Success is decided by `domain.verify()` — code checking the environment.

The arithmetic is unforgiving. With p=0.8 and 20 leaves:

- unverified: 0.8²⁰ ≈ **1%** end-to-end
- verified, 3 retries: each leaf effectively 0.992, so 0.992²⁰ ≈ **85%**

Depth is only survivable because leaves are checked. A recursive harness
without per-leaf verification is a machine for compounding error.

Retries are not independent in reality, so `RetryPolicy.require_difference`
forces each one to change something: the failure text is fed back, and the last
attempt escalates rather than repeating itself.

**Verification is not correctness.** Measured: verifier 100%, exact-match 83%.
The bench reports both columns permanently, because a verifier that never
disagrees with ground truth is uninformative rather than strong.

## Reduction is capability-bounded too

The part the design nearly got wrong, caught by a live run: **every leaf
correct, merged answer wrong** (findings §1). Children see isolated context by
construction, so a conflict between them exists only at the parent.

Consequences, all defaults:

- `conflict="flag"` — on disagreement, refuse to guess; record both candidates
  with their sources and escalate the node *whole*, since a wider view is what
  resolves it
- `Budget.max_fan_in` — a node with fifty children is as unexecutable as a leaf
  that is too hard, because reduction happens in a context too
- the default reducer is **deterministic code**

In coding tasks this is invisible — reduction means "run the tests". In
extraction, research and writing it is usually the hardest step.

## Concurrency is a structural property, not an optimisation

Siblings share only the parent's bindings, so they are independent. Wall-clock
tracks tree *depth*, not node count: measured **1.80×**, **3.99×** with
caching, at identical accuracy.

This answers the standard objection to recursive harnesses — that depth costs
latency. Most of that cost is an artefact of running independent work in
sequence.

The constraint is explicit: parallel siblings cannot see each other's results.
A domain whose children depend on one another must set `max_workers=1` or
express the dependency as depth. Order is preserved regardless, so a parallel
run and a sequential one produce byte-identical trees.

## Why no existing harness was forked

smolagents, LangGraph and the Skydive-style computer-use harnesses all assume a
**linear** agent loop: one context, one trajectory, growing history. The thing
that had to be built here is the control flow itself — recursion bounded by
measured capability — which is precisely the part a fork would have to replace.

So the kernel is written from scratch (stdlib only, no dependencies) and
existing stacks plug in at two seams:

- `Provider` — any model endpoint, ~30 lines to wrap
- `DomainPack.execute` — hand a leaf to any agent library you already run; the
  kernel only requires a `NodeResult` back

A smolagents `CodeAgent` or an MCP client is a perfectly good leaf executor.

## Open problems

1. **No accuracy win demonstrated yet.** Equal accuracy, better latency, fewer
   calls — that is the honest state. The regime where recursion wins on
   accuracy has not been found for this model class.
2. **Benchmarks saturate.** Four suites were discarded for being too easy.
   Difficulty knobs ship with the bench because any benchmark a harness
   saturates has stopped being evidence.
3. **Planning is still the weak link.** EffGen found decomposition gains *grow*
   with model size (3.6% at 1.5B vs 7.9% at 32B) while prompt-compression gains
   shrink. So domain packs should make decomposition template selection, not
   free-form planning — and the packs here are structural for that reason.
4. **Capability tables are per-model, not transferable.** A new model starts
   from priors. Whether `p_hat` transfers across models of similar size is
   untested.
