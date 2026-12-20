# ReReAct

**A capability-bounded recursive agent harness for small language models.**

Most agent frameworks assume the model is the capable part and the harness is
plumbing. ReReAct assumes the opposite: the model is a 2B-parameter component
that is reliable on narrow operations and unreliable on anything wider, and the
harness's job is to keep lowering a task's difficulty until every leaf lands
inside that envelope.

```
                       Task
                         |
          +--------------+--------------+
          |   Can this model do it      |
          |   reliably? (p_hat, from    |
          |   verifier logs)            |
          +--------------+--------------+
            yes          |          no
             |           |           |
          execute    decompose   escalate
             |           |           |
          verify     children    bigger model
             |        (recurse)      |
          retry/escalate on failure  |
             |           |           |
             +-----> reduce <--------+
```

- **Status:** alpha, and honest about it. The kernel, two domain packs,
  baselines and a benchmark runner work, with 93 tests. Measured on live
  models: **1.80x faster from sibling concurrency, 3.99x with caching**, at
  identical accuracy. On a task set hard enough to discriminate, **100% vs 33%
  against flat execution** -- but so far only against a *scripted* model with
  the failure mode recursion is built to fix. See
  [`docs/findings.md`](docs/findings.md) for exactly what is and is not shown.
- **No required dependencies.** Pure standard library; `pytest` only for tests.

## Install

```bash
pip install -e ".[dev]"
```

## Run it

Nothing below needs a GPU or an API key — the demo ships with scripted
providers whose failure modes are deterministic.

```bash
python -m rereact.cli demo              # one run, printed as a tree
python -m rereact.cli bench             # ReReAct vs. flat vs. fixed-depth
python -m rereact.cli demo --live qwen3.5:2b --escalate qwen3.5:9b
```

The demo prints the tree a 2B-class model produces when it cannot do the task
in one call:

```
ok   document (decompose [small-2b]) merged 4 children
  ok   section (decompose [small-2b]) merged 3 children
    ok   field (execute [small-2b])
    ok   field (execute [small-2b])
    ...
SUCCESS  nodes=17 leaves=14 calls=18 escalations=0 (0%) depth=2
```

Against real models, point it at any OpenAI-compatible endpoint (Ollama,
vLLM, llama.cpp, LM Studio, OpenRouter, OpenAI):

```python
from rereact import build_harness
from rereact.domains.textops import FieldSpec, TextOpsDomain, TextOpsState
from rereact.providers import OpenAICompatProvider

small = OpenAICompatProvider("qwen3.5:2b", base_url="http://localhost:11434/v1")
big   = OpenAICompatProvider("qwen3.5:9b", base_url="http://localhost:11434/v1")

harness = build_harness(TextOpsDomain(), [(small, 1.0), (big, 8.0)])
env = TextOpsState(
    document=open("report.md").read(),
    fields=[
        FieldSpec("revenue", "total revenue figure"),
        FieldSpec("headcount", "number of employees"),
    ],
)
report = harness.run("Extract revenue and headcount.", env)

print(report.summary())
print(report.tree())
```

## The three mechanisms

### 1. Capability-bounded recursion

The stopping rule is not "this cannot be split further" but "the current model
can do this reliably". For every node the harness prices three options on the
same two axes and takes the cheapest one that clears a reliability bar `tau`:

```
p = capability.p_hat(model, node_type)     # from verifier logs, not self-report
r = retry limit

EXECUTE    P = 1-(1-p)^r             E[C] = c_exec * (1-(1-p)^r)/p
DECOMPOSE  P = P_plan * prod P_i * P_reduce
                                     E[C] = c_plan + sum E[C_i] + c_reduce
ESCALATE   P = p_hat(bigger model)   E[C] = that tier's cost
```

This is the answer to both open questions in the design:

- **Who judges the capability boundary?** The verifier log does. `p_hat` is a
  Beta posterior's lower confidence bound over `(model, node_type)` outcomes.
  Self-assessment is not used — ADaPT measured its executor's self-reported
  success running >30 points above the environment reward on WebShop, which
  made the algorithm stop decomposing exactly when it should have gone deeper
  (Prasad et al. 2024, App. F).
- **What stops cost exploding?** Every node compares expected costs, so a
  thousand cheap calls lose to one expensive call when they actually cost more.

### 2. Hierarchical context with semantic residual

A node's prompt is assembled from five projections, never inherited from the
parent's transcript:

```
C_v = G*  global goal + invariants, visible at every depth
    + L_v this node's own task
    + P_v constraints and bindings from the parent
    + E_v only the evidence this node needs
    + T_v tool interfaces, injected on demand
```

Each section has its own character budget, so leaf context stays bounded no
matter how deep or wide the tree grows. Finished siblings are compressed to one
line each (`digest_siblings`) rather than replayed.

### 3. Verified leaves, structured reduction

Children return `NodeResult`, never prose:

```python
NodeResult(status=..., result=..., evidence=..., state_delta=..., unresolved=...)
```

Success is decided by `domain.verify()` — code checking the environment. In
`TextOpsDomain` that means the JSON parses, types match, and any quoted span
appears **verbatim** in the source section. A model cannot talk its way past
that check.

Verification is what makes depth survivable. With p=0.8 and 20 leaves,
unverified execution gives 0.8²⁰ ≈ **1%** end-to-end. Verify and retry up to 3×
and each leaf is effectively 0.992, so 20 of them give ≈ **85%**.

Retries are not independent in reality, so `RetryPolicy.require_difference`
forces each retry to change something: the failure text is fed back, and the
last attempt escalates a tier rather than repeating itself.

## Measured

### Accuracy, offline suite (`python -m rereact.cli bench -n 6`)

| system | exact | calls | mean depth |
|---|---|---|---|
| **rereact** | **100%** | 8.3 | 1.33 |
| flat | 33% | 2.3 | 0 |
| fixed-depth-1 | 33% | 10.5 | 1.0 |
| fixed-depth-2 | 100% | 9.0 | 1.67 |

ReReAct matches always-decompose accuracy at fewer calls and lower mean depth:
it goes deep only where depth is needed. Fixed-depth-1 is the cautionary row --
4.5x the calls of flat for the same score, because one level is the wrong
level.

The honest caveat: the model here is *scripted* to fail in exactly the way
recursion fixes. It shows the mechanism works; it does not show that real small
models fail this way. On live `qwen3.6-flash` the accuracy gap did not appear.

### Latency, live models

`examples/latency_experiment.py`, qwen3.6-flash, December 2026.

| configuration | wall | per task | calls | correct |
|---|---|---|---|---|
| sequential | 67.4s | 8.4s | 2.0 | 8/8 |
| parallel x8 | 37.5s | 4.7s | 2.0 | 8/8 |
| parallel x8 + cache | 16.9s | 2.1s | 1.0 | 8/8 |

**1.80x** from concurrency alone, **3.99x** with caching, identical accuracy.

Three findings worth more than the speedup, all in
[`docs/findings.md`](docs/findings.md):

1. **Correct leaves, wrong answer.** Every section node extracted its own text
   correctly; the *merge* picked a secondary office over the head office.
   Reduction, not capability, was the failure. The default is now to refuse to
   guess and escalate the node whole.
2. **Verified != correct.** Verifier 100%, exact-match 83%. The bench reports
   both columns permanently -- a verifier that never disagrees with ground
   truth is uninformative, not strong.
3. **Benchmarks saturate.** Four suites were discarded for being too easy.
   Modern small models read well; extraction is no longer a capability
   boundary for them.

## Concurrency and caching are structural, not bolt-ons

Siblings share only the parent's bindings, so they are independent. Wall-clock
tracks tree **depth**, not node count -- which answers the usual objection that
recursive harnesses are slow. Most of that cost is independent work run in
sequence.

```python
from rereact import Parallelism, ResultCache, build_harness

harness = build_harness(
    TextOpsDomain(), [(small, 1.0), (big, 8.0)],
    parallelism=Parallelism(max_workers=8),
    cache=ResultCache(),
)
```

A parallel run and a sequential one produce byte-identical trees
(`test_parallel_run_gives_the_same_answer_as_sequential`).

The cache is keyed on `(model, node_type, assembled context)`. That works here
and not in a flat agent: a flat trajectory's context grows monotonically, so no
two steps ever share a key, while a node's context is assembled from bounded
projections -- so the same sub-problem yields the same key across retries,
parents and runs. Two rules keep it correct: only **verified successes** are
stored, and the **model is part of the key**.

Constraint, stated plainly: parallel siblings cannot see each other's results.
A domain whose children depend on one another must keep `max_workers=1` or
express the dependency as depth.

## Why reduction is capability-bounded too

Decomposition is only half the constraint. Combining children's results happens
in a model's context as well, so `Budget.max_fan_in` caps how many children a
node may have, and the default reducer is **deterministic code**, not a model
call. In coding tasks this is invisible because reduction means "run the
tests"; in extraction, research and writing it is usually the hardest step.

## Project layout

```
rereact/
  types.py        TaskNode, NodeResult, Verdict, DecompositionSignature
  capability.py   Beta posteriors over (model, node_type); the model ladder
  policy.py       execute / decompose / escalate scoring
  context.py      G* + L_v + P_v + E_v + T_v assembly, with budgets
  concurrency.py  sibling parallelism; context-keyed result cache
  domain.py       the DomainPack protocol
  harness.py      the recursive kernel
  trace.py        budgets, traces, RunReport
  providers/      OpenAI-compatible client; scripted fakes for tests
  domains/        textops.py (extraction), ledger.py (arithmetic composition)
  baselines/      flat and fixed-depth controls
  bench/          A/B runner over seeded tasks, with difficulty knobs
examples/
  live_experiment.py     accuracy vs. baselines on real models
  latency_experiment.py  what concurrency and caching are worth
```

## Running against real models

Any OpenAI-compatible endpoint -- Ollama, vLLM, llama.cpp, LM Studio,
OpenRouter, DashScope, OpenAI.

```bash
cp .env.example .env     # fill in REREACT_BASE_URL and REREACT_API_KEY
python examples/live_experiment.py --domain ledger --depth 6 -n 12
python examples/latency_experiment.py --workers 8 --repeats 2
```

Both scripts cost real tokens. Start with `-n 2`.

## Writing a domain pack

Implement six methods. The kernel supplies everything else.

| Method | What it does | Keep it... |
|---|---|---|
| `node_types()` | closed vocabulary + priors | small and stable — stats key on it |
| `signature()` | declared shape of a split | cheap; called before planning |
| `decompose()` | produce children | structural if at all possible |
| `execute()` | run a leaf | one operation, one output |
| `verify()` | check against the environment | **code, not a model** |
| `reduce()` | combine children | deterministic by default |

The guidance for small models: make decomposition **template selection**, not
free-form planning. EffGen found decomposition gains *grow* with model size
(3.6% at 1.5B vs 7.9% at 32B) while prompt compression gains *shrink* — so
asking a 2B model to plan is the weakest link, and the pack should hand it a
choice among templates instead.

## What this is not

- Not a replacement for a frontier model on open-ended work.
- Not a real-time interactive agent. Recursion means more sequential calls.
- Not benchmarked yet. The claims above are design rationale plus arithmetic;
  `rereact.bench` exists so they can be falsified.

## Related work

ReReAct combines ideas that exist separately in the literature; the
contribution is the combination, under a small-model constraint.

| Mechanism | Prior work | Here |
|---|---|---|
| Decompose only when the executor fails | [ADaPT](https://arxiv.org/abs/2311.05772) (NAACL 2024 Findings) | priced against escalation, estimated from verifier logs |
| Parent-plan re-injection across levels | [ReCAP](https://arxiv.org/abs/2510.23822) (NeurIPS 2025) | `G*` + four projections, each budgeted |
| Capability-guided recursive tool decomposition | [TaReD](https://arxiv.org/abs/2610.11268) | capability as measured success, not a tool hierarchy |
| Full harness as the recursive unit | [RAH](https://arxiv.org/abs/2606.13643) | same, with a small base model |
| Branch-isolated context in a search tree | [TreeFlex](https://arxiv.org/abs/2610.20334) | per-node context assembly |
| Weak-to-strong escalation | [LEASH](https://arxiv.org/abs/2610.22280), [step-level cascades](https://arxiv.org/html/2604.27151) | escalation as one priced option among three |

**Name collision, stated plainly:** [DataCross](https://arxiv.org/abs/2601.21403)
(Findings of EMNLP 2026) uses `reReAct` for a "recursive Reasoning–Act
mechanism" — same abbreviation, similar expansion. That work is a dual-loop
code-debug mechanism inside a cross-modal analysis agent, built on GPT-4o. The
differences here are the capability-estimated stopping rule, the small-model
constraint, per-node context budgets, and priced escalation.

See [`docs/research.md`](docs/research.md) for the experiment plan and
[`docs/design.md`](docs/design.md) for the full rationale.

## License

Apache-2.0.
