# ReReAct

**A capability-bounded recursive agent harness for small language models.**

[Public benchmark ablations and limitations](docs/public-ablation.zh.md) · [Machine-readable results](docs/public-ablation.json)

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

- **Status** is alpha. The package includes four domain packs, baselines,
  an MCP server, an optional coding CLI and offline tests.
- **On LongMemEval**, a 24-question full-history rerun reported 17 correct
  for ReReAct and 8 for the same model answering directly. The earlier
  truncated comparison was withdrawn. The small sample and use of a model
  judge limit the result.
- **On LongBench v2**, a separate 48-question comparison found more
  traceable citations with ReReAct. Direct Flash and Pro were faster and
  scored 23 and 24 correct respectively, against 22 for recursive Flash.
  See the [paired study](docs/longbench-paired.zh.md) for local 0.6B results.
- **On speed:** **4.29x faster** live (concurrency, caching, batching) at
  identical accuracy, and **zero-call** reuse across processes.
- **On context:** the per-call prompt stays **flat (1.06x) while the task
  grows 239x**. Recursion replaces compression -- nothing is summarised away,
  because the oversized prompt is never built.
- **Where it does not help:** when the flat model can already do the task.
  Three sweeps on synthetic composition found **no setting where flat
  breaks** -- it composes 81 arithmetic leaves and answers a 64-leaf
  expression in one call. Recursion buys *coverage*, not reasoning, and
  [§9](docs/findings.md) records that in full.
- **No required dependencies.** Pure standard library; `pytest` only for tests.

## Install

```bash
pip install -e ".[dev]"
```

The deprecated `Harness(system_prompt=...)` argument remains accepted in its
original position and has no effect. Configure prompts in the domain or provider.
The optional [repair audit](docs/mbpp-cascade.zh.md) describes how to verify
the published counts with the standard library and replay historical sources.

## Coding with DeepSeek Harness

See the [runtime capability review](docs/runtime-scope.zh.md) and the
[paired DSH and Pi trials](docs/repair-benchmarks.zh.md) for the limits of
the local model endpoint and the evidence from tool-free function repair.

The [native CLI and Web release candidate](native/README.md) extends the
official DSH coding loop. Use the standard chat or `--agent` to work
directly in your project. The model can break a step into smaller actions,
use one tool at a time, and return to the original task. Ordinary requests
can still use a batch of tools. DSH owns permissions, execution and history.

The separate ReReAct review panel and positional CLI tasks retain their
read-only default. They support shared investigations, asynchronous evidence,
and an optional private copy for a patch you can inspect and apply.

```sh
cd native
npm ci --ignore-scripts
node cli.mjs --help
node cli.mjs --web --cwd ../project --env /path/to/private.env
node cli.mjs --cwd ../project --agent "Find the failing tests, fix the bug and verify the result"
node cli.mjs --cwd ../project "Explain the entry points"
```

Use Node 24.22.3. In **New session**, click the current model in the
composer, open the model list, select a model and send a task. You can
switch models between messages. Expand **ReReAct task tree** to inspect
a recursive turn below its reply. The **Independent review** dialog in the
composer has a separate picker and history.
Use a trusted credentials file or omit `--env` to use exported variables
or DSH setup. See [model selection](native/README.md#choose-a-model), the
[integration notes](docs/dsh-integration.zh.md) for verification boundaries
and [local GPU results](docs/local-gpu.zh.md) for a separate 0.6B experiment
using the Python research harness. The preview targets trusted repositories
and one headless root per process. Cross-platform production qualification
is still pending.

### Experimental Python adapter

The experimental `rereact code` command runs one task from a checkout. ReReAct
owns model turns, parallel reads, ordered edits, budgets and the final check.
Each invocation starts one Node process and registers ReReAct's agent factory
with DeepSeek Harness (DSH). The DSH session records the task, model replies,
paired tool calls and results, delayed views and checks. The agent uses the
native DSH inbox, tool runtime, local filesystem and string replacement editor.
The session lives in memory and ends with the process. It runs independently
of the DSH terminal UI.

Use Python 3.10+ and Node.js 22+. From the repository root after the editable
install, run the following commands. The Node dependencies are optional for
the rest of the project.

```sh
cd rereact/dsh
npm ci --ignore-scripts
cd ../..
rereact code "Explain the CLI entry points" --model MODEL --cwd . --env .env
rereact code "Fix the failing test" --model MODEL --cwd ./project --env .env --write --check python -m pytest -q
```

Replace `MODEL` with a chat completions model supporting tool calls. Set
`REREACT_BASE_URL` and `REREACT_API_KEY` in the environment or explicitly pass
a trusted settings file. The Qwen token-plan pair used by the examples also
works. The model receives the task, requested file contents and failed check
output. Use a provider and checkout you trust.

- Editor access starts read-only. `--write` allows direct creates and exact
  replacements without further prompts. Edits remain on disk after failure.
  Review the diff and untracked files before committing.
- Independent views can overlap up to `--workers` (default 4). In a read-only
  batch the scheduler waits up to 50 ms after the first result for the rest.
  If at least three model calls remain, the model can use early results to
  start another read while slower views finish. Delayed results enter the
  next step through the inbox. Edits and final answers proposed during that
  overlap are skipped until the model has seen the remaining results.
  Use `--workers 1` for sequential execution.
- Writes run in order. A failed action stops dependent actions in that batch.
  Existing files need a current view before replacement. Each prompt includes
  the task and up to 32,000 characters of observations and feedback. After
  an edit, the scheduler removes older views of that file. Older observations
  may be reduced to metadata or omitted. A new view can request a line range.
- `--check` takes the rest of the command line as a fixed argument vector.
  It executes with the user's permissions in the workspace, including in
  read-only mode. The check may execute edited code. There is no OS sandbox.
  Use an isolated checkout for untrusted code. The model cannot choose an
  arbitrary shell command.
- A failing check is fed back for correction within `--steps` (default 16
  model calls). Without a check the CLI labels the result unverified.
  The check's exit status determines verification. The model summary may be
  inaccurate. Inspect the workspace diff before accepting changes.
- The current scheduler overlaps file reads with a single model conversation.
  It does not yet coordinate independent model peers or resume across runs.

## Run the offline demo

Nothing below needs a GPU or an API key — the demo ships with scripted
providers whose failure modes are deterministic.

```bash
python -m rereact.cli demo              # one run, printed as a tree
python -m rereact.cli bench             # ReReAct vs. flat vs. fixed-depth
python examples/context_experiment.py   # does the context stay bounded?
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

**Is the context infinite, because recursion replaced compression?** No -- and
the distinction matters. Each node's context is small and roughly *constant*;
what is unbounded is the **task**. Size is absorbed by depth, so nothing has to
be summarised away, because nothing oversized is ever assembled.

`python examples/context_experiment.py` measures it -- the largest prompt any
single call sees, as the task grows:

| sections | document | ReReAct peak prompt | solved | flat peak | solved |
|---|---|---|---|---|---|
| 2 | 158 | 672 | yes | 786 | yes |
| 8 | 489 | 1414 | yes | 1414 | yes |
| 32 | 2,199 | 1200 | yes | 1857 | no |
| 128 | 9,156 | 1106 | yes | 1428 | yes |
| 256 | 18,676 | 1243 | yes | 1825 | no |

Over a **239x larger document** the recursive prompt plateaus at **1.06x**,
staying between 672 and 1500 characters throughout. ReReAct solves up to 256
sections; flat execution stops at 16.

That is a property of the harness, not a free lunch, and it took three real
leaks to close -- each of which put a *task-sized constant* in front of every
node:

- `GlobalGoal` **clipped** a growing objective instead of summarising it.
  Truncation is worse than useless here: it leaves a list that looks complete
  but silently drops its tail. It now keeps the head plus a declared count.
- The glossary carried every field's description to every node at every depth.
  A schema is per-node evidence, not a global invariant.
- `TextOpsDomain` split only by section, so a wide schema never got narrower.
  Nodes now split along whichever axis is over budget -- **text first**, since
  cutting the schema first makes N children that each re-read the same text.

`DomainPack.fits()` is what enforces it. A node can be out of reach two ways:
the model is *bad at the task* (that is `p_hat`, answered by retry, escalation
or splitting), or the input **cannot be assembled at all** -- which no amount of
retrying fixes. `fits()` reports the second, and the policy then never prices
executing that node, so the oversized prompt is never built.

The residual plateau is the harness's own floor: global goal, the node's task
line, its schema slice, retry feedback. It sets the smallest model ReReAct can
drive, and it does not move with task size.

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

The honest caveat, and it is a large one: the model here is *scripted* to fail
in exactly the way recursion fixes. This shows the mechanism works as designed;
it does **not** show that real small models need it.

Three sweeps against live `qwen3.6-flash` looked for a setting where flat
execution breaks, and found none:

| probe | hardest setting reached | flat exact |
|---|---|---|
| composition depth | 81 leaves | 67% |
| name interference | 16 near-miss lines | 100% |
| raw one-shot, no harness | 64 leaves, 6.6KB, 32 distractors | **4/4** |

A 2026 flash-class model reads 6KB and composes 64 operations reliably. The
harness was designed against an implicit picture of a 2B model that cannot, and
"small model" has moved since. [`docs/findings.md` §9](docs/findings.md) has
the full record, including two bugs the hunt exposed in the task generator.

**That hunt pointed at the right answer by elimination.** Every one of those
probes made the *reasoning* harder while keeping the input small enough to
read. Flat never broke, because reasoning was never the binding constraint.
For long inputs, compare both approaches with the same model and document how
much text the baseline actually receives. A truncated comparison alone cannot
establish an advantage over a model that can read the full document.

### Latency, live models

`examples/latency_experiment.py`, qwen3.6-flash, December 2026.

| configuration | wall | per task | calls | correct | speedup |
|---|---|---|---|---|---|
| sequential | 71.0s | 8.9s | 2.0 | 8/8 | — |
| parallel x8 | 37.9s | 4.7s | 2.0 | 8/8 | 1.87x |
| parallel x8 + cache | 18.1s | 2.3s | 1.0 | 8/8 | 3.92x |
| parallel x8 + cache + batch | 16.5s | 2.1s | 1.0 | 8/8 | **4.29x** |

Identical accuracy at every configuration. Note what is *not* claimed: a 100x
speedup is not reachable by optimising this code, because the code is 0.0013%
of the time. Every gain above comes from removing or overlapping **model
calls**.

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

The cache key includes the model, domain, node type, rendered context and
domain-specific inputs. Implement `cache_inputs(node, env)` when a custom
domain uses extra source text or verifier settings. Only verified successes
are stored. The updated keys invalidate entries from older runs.

`max_workers` caps concurrent execution across the entire run.
Parallel siblings cannot see each other's results.
A domain whose children depend on one another must keep `max_workers=1` or
express the dependency as depth.

## LongMemEval comparisons

[LongMemEval](https://arxiv.org/abs/2410.10813) (ICLR 2025) asks 500 questions
against chat histories of ~50 sessions and **~490,000 characters** -- about
122K tokens of real conversation. Use the full baseline when the provider
supports the input. The runner measures each solver's time before grading.

```bash
python examples/longmemeval.py --model qwen3.6-flash -n 120 --stratified \
    --baseline full --data /path/to/longmemeval_s
```

The earlier 120-question comparison gave the direct model only 24,000
characters and was withdrawn. The smaller rerun gave the baseline the entire
history in one call. These reported measurements use a model judge.

| | accuracy | 95% CI | latency | reads |
|---|---|---|---|---|
| **ReReAct** | **17/24 = 70.8%** | [51%, 85%] | **10.4 s** | 100% |
| flat, full context | 8/24 = 33.3% | [18%, 53%] | 275 s | 100% |

The reported discordant pairs were 10 for ReReAct and 1 for the direct
model (two-sided exact McNemar p = 0.0117). The baseline had no reported
provider errors. The timing ratio of 26 applies to this sample and setup.

Three separate errors had to be fixed before this number meant anything, and
each one flattered ReReAct:

1. the baseline read only about 5% of the typical history;
2. it inherited the leaves' 180s timeout against calls needing ~275s, so 39 of
   40 questions failed as timeouts and were graded as wrong answers -- a
   configuration error arriving as a clean 0%;
3. the question sat *before* 490,000 characters of history, so the model
   answered something else entirely. Question-last scores 0/4 → 1/4 on its own,
   and is what the official LongBench v2 prompt does.

Some responses confused unrelated events or selected the wrong time span.
These observations leave the cause of the difference open.

The coverage estimate previously counted the whole budget even when a session
did not fit. The runner now records the content characters actually included in
each baseline prompt as `baseline_content_chars`. For an objectively scored
comparison, see the [LongBench v2 report](docs/longbench-paired.zh.md).

The recursive solver schedules every session for extraction. Failed model
calls or rejected quotes can still reduce the evidence available to the answerer.

**Where it still fails:** the weak types are temporal reasoning and
multi-session (12/20 each), and the recurring cause is the same thing -- counting
distinct items across sessions. The evidence arrives; the count comes out
wrong. Adding a separate enumerate-then-count step moved every one of those
answers and fixed none of them, because the items are scattered through
16,000-character sessions rather than sitting in clean quotes. Decomposition
buys *coverage*, not *aggregation*, and [§11](docs/findings.md) records the
attempt and the failing cases.

## LongBench v2 accuracy and citation matches

The [runtime roadmap evaluation](docs/road-report.zh.md) covers nested
host handoffs, offline budget selection and paired DSH and Pi runs.
The Pi general runtime passed 13 of 164 JavaScript repair tasks versus
9 for stock Pi. The paired difference remains inconclusive.

The [continuation study](docs/continuation-benchmarks.zh.md) compares
native DSH and Pi with decision recursion enabled and disabled. On four
Flask development tasks, the runtime found relevant files more often,
but none of the six groups delivered a passing patch.

In the [SWE-bench Lite study](docs/scaling-study.zh.md), Qwen3-0.6B
resolved **0 of 50** preregistered tasks in every configuration on both
hosts using the official evaluator locally. The [repository experiments](docs/discovery-study.zh.md)
track subsequent changes on four repeatedly used Flask tasks. Those
development results do not change the held-out score. Named peer
conversations remain [opt-in](native/README.md#keep-a-conversation-with-a-peer).

The [native runtime evaluation](docs/runtime-benchmarks.zh.md) covers the
complete LongBench v2 Short split and two BFCL V4 non-live categories.
It measures direct and recursive inference separately from the Python
experiments below. Contiguous input coverage can be audited even when
the generated notes miss key evidence.

The [follow-up experiments](docs/recovery-benchmarks.zh.md) separate extra
recursion from extra evidence. On 63 previously processed prompts, splitting
unquoted leaves again changed the score from 16 to 14. The default runtime
instead checks for unfinished plan steps, failed inspections and explicit
unknowns before deciding whether a new observation would help.

In a local read-only DSH diagnostic, Qwen3-0.6B returned the exact requested
setting on 0/12 new tasks with stock DSH, 1/12 with focused inspection, and
11/12 when the runtime also showed the observed assignment again at answer
time. Both enhanced modes found the value on 11/12 tasks. These generated
single-setting lookups measure evidence use and output format. They do not
establish general coding gains or an advantage from deeper recursion.

The [HumanEvalFix repair study](docs/repair-benchmarks.zh.md) runs the local
model in fresh DSH workspaces. It checks final patches against withheld
tests and separates tool selection, verification retries, failure evidence
and an additional diagnostic call. The agent protocol differs from the
single-generation benchmark. A separate docs-only run covers all 164
JavaScript tasks. Qwen3-0.6B passed 12 on the first response and 29 with
an experimental independent rewrite. Matched resampling passed 12.
Checking examples from the documentation and generating further corrections
raised the total to 40. Stock DSH with tools disabled passed 2. Applying
the independent rewrite offline to those DSH responses passed 17. The
report compares these results with OctoPack Table 14 and details the
sampling and execution differences.

[LongBench v2](https://arxiv.org/abs/2412.15204) uses four options and a
reference letter for each question. We separated input preparation, inference
and offline scoring on 48 held-out questions. We selected documents up to
220,000 characters so both online baselines could read the entire document.
The [paired report](docs/longbench-paired.zh.md) covers sample selection,
prompt design, validation and limitations. Only one item in this sample is
medium length and none belongs to the long split.

| method | correct | citable quote | correct *and* citable | P50 |
|---|---:|---:|---:|---:|
| Flash direct | **23**/48 | 17 | 10 | 1.20 s |
| Flash + ReReAct | 22/48 | **36** | **20** | 2.87 s |
| Pro direct | 24/48 | 17 | 9 | 1.42 s |

Flash with ReReAct was slower on all 48 questions. It answered seven
questions correctly that direct Flash missed and missed eight that direct
Flash got right (paired exact McNemar p = 1).

Citation matches rose from 17 to 36 (p = 0.000066). Correct answers with
matching citations rose from 10 to 20 (p = 0.0309, exploratory, unadjusted).
Sixteen of the 36 matching quotes accompanied wrong answers. Matching a
source span establishes where the text came from. Whether the passage
supports the conclusion still requires review. The LongMemEval and
LongBench runs differ in tasks and grading, so they cannot establish a
length threshold for switching strategies.

### The 0.6B question, measured

On an RTX 5070 Laptop (8,151 MiB) with Qwen3-0.6B Q8_0 we measured a peak
of **4,555 MiB**. All branches shared one GPU sequence. A safe memory limit
for parallel GPU sequences remains unknown. The direct prompt fit the 32K
window on 34 questions. Splitting the document let ReReAct process all 48.

With JSON-constrained decoding, the recursive system answered 13/48
correctly. Uniform guessing would yield 12 in expectation. On the 34 shared
questions, direct inference scored 12 and recursion scored 9 (paired wins
2, losses 5, p = 0.453). In a separate [synthetic ledger task](docs/local-gpu.zh.md),
deterministic reduction and numeric checks helped this model improve from
2/32 to 32/32. The scope of that result is the structured task.

## Only the root reasons, and adding steps did not help

Leaves are told to quote and *not* to answer; reduction is deterministic. So
however deep the tree goes, the root's single call is the only reasoning step
in it. Recursion buys what the answerer can **see**, not how many steps it
gets -- which is why it matches a full-context baseline when that baseline can
already read everything.

`--synthesise` adds a reasoning step per slice of evidence. Measured on the 40
questions that most need aggregation, paired against a control on identical
inputs: **23/40 → 24/40**, one question changed, exact McNemar **p = 1**. No
gain, so it stays off by default.

The more useful result came from classifying the failures. Of 16 weak-type
misses, **8 had at most one quote to work with** -- the answerer never
received the material. That is a *leaf recall* failure, not an aggregation
failure, and no reducer can fix it. Only ~5 of 16 were aggregation.

**The leaf's recall is the next frontier, not the reducer's.**
[§12](docs/findings.md) has the method and the numbers.

## What decomposition actually buys

[He 2026](https://arxiv.org/abs/2609.17464) models a decomposition as a tree
where an agent handed `b` items retains each with probability `r(b) = C·b^-δ`.
A depth-k tree yields `C^k · N^(1-δ)`, and since **C ≤ 1**, every tier can only
hold yield steady or lower it. **Flat is optimal for yield.** Measured on 600
production traces: `δ = 0.34`, `C = 0.571` — each tier keeps ~57%.

That independently explains the negative result above: recursion was never
going to raise accuracy on a task the flat model could already do.

**But those traces have no verifier**, and that turns out to be the whole
story. `examples/retention_experiment.py` measures C directly, against a model
whose per-finding loss rate is known:

| per-hop loss | no verification | shape + grounding | **+ completeness** |
|---|---|---|---|
| 25% | 75% (C=0.909) | 75% (C=0.909) | **100% (C=1.000)** |
| 50% | 48% (C=0.785) | 48% (C=0.785) | **98% (C=0.994)** |
| 70% | 30% (C=0.667) | 30% (C=0.667) | **88% (C=0.969)** |

At 70% per-hop loss, yield goes **30% → 88%** for 20% more calls.

Note the middle column: ordinary shape-and-grounding verification moves C by
**zero**. The reason is structural. A leaf verifier cannot tell a *dropped*
finding from an *absent* one — `null` is correct when the text is silent, and
under decomposition most sections are silent about most fields. Verification as
normally built catches **wrong** answers; it does not catch **missing** ones,
and that asymmetry is precisely what `C < 1` encodes.

The fix is a *completeness* check — "was something stated here that I failed to
return?" — asked at the node that can still see the text.

Live on `qwen3.6-flash` the split lands differently: shape-and-grounding is
worth +10 points (88% → 98%, C 0.956 → 0.995) and completeness adds nothing
measurable. That is not a contradiction. The scripted model fails in exactly
one way — a well-formed `null` — while a real model also produces malformed
JSON, wrong types and values quoted from the wrong section, which the ordinary
checks catch. **Which verifier pays depends on how the model fails**, so the
harness ships both.

C ≤ 1 still holds and flat remains yield-optimal. What changes is the price of
depth: at C = 0.571 a 4-level tree keeps 11% of what flat would; at C = 0.995
it keeps 98%. **C is a property of the verifier, not of decomposition.**

## Batching: fewer calls is the only real latency lever

Harness overhead measures **0.11 ms** per run against a live model call of
several seconds -- 0.0013% of the total. Making the code faster is worthless;
making *fewer calls* is everything.

Sibling leaves of one node differ only in their inputs, so one prompt can carry
all of them. But batching re-couples what decomposition deliberately separated:
eight questions in one context is eight chances to confuse them, the exact
failure the harness exists to avoid. So **width is earned exactly as depth is**
-- start at 2, widen one step per verified success, collapse to 1 on failure:

```python
policy.batch_width("qwen3.6-flash", "field", offered=8)
# cold start           -> 2   (one exploratory step, never the full width)
# after 2 proves out   -> 3
# after a failure at 2 -> 1   (and every wider width is capped too)
```

Three rules keep it honest:

- every item is **verified individually**; a batched answer is held to the same
  check as a solo one
- any item the batch gets wrong is **re-run alone**, with retries and escalation
  intact -- so the worst case is one wasted call
- batch outcomes are recorded under a **separate capability key** (`field@4`),
  so one confused 8-way call cannot drag down the solo `p_hat` that drives
  decomposition

## Use it from another harness (MCP)

ReReAct is a control-flow mechanism, not a product surface. What a mainstream
harness already does well -- tools, file editing, terminals, permissions,
session history, a UI people trust -- is enormous and not worth rebuilding to
show off a scheduler. So ReReAct ships as an **MCP server** instead: your
harness keeps the conversation, and hands off the one thing it has no mechanism
for -- *this subtask is too big for the model I want to use; make it reliable*.

```json
{"mcpServers": {"rereact": {
  "command": "python", "args": ["-m", "rereact.mcp"],
  "env": {"REREACT_BASE_URL": "...", "REREACT_API_KEY": "...",
          "REREACT_MODEL": "qwen3.6-flash"}}}}
```

Three tools, mirroring the three honest things the harness can say:

| Tool | Answers |
|---|---|
| `rereact_solve` | the result, plus the verifier's verdict on every leaf |
| `rereact_capability` | what each model has *proven* it can do, from logs |
| `rereact_explain` | why it split where it split, and what that cost |

The capability table and the result cache are **persisted across processes**, so
a second call for the same work costs nothing:

```
first  call (cold): verified 1/1 leaves; SUCCESS nodes=1 leaves=1 calls=1
second call, new process, 0.16s: SUCCESS nodes=1 leaves=1 calls=0
```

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
  batching.py     grouping sibling leaves into one call
  mcp.py          MCP server: use ReReAct from another harness
  harness.py      the recursive kernel
  trace.py        budgets, traces, RunReport
  providers/      OpenAI-compatible client; scripted fakes for tests
  domains/        textops.py (extraction), ledger.py (arithmetic composition),
                  longmem.py (QA over very long chat histories)
                  longbench.py (multiple-choice QA over long documents)
  baselines/      flat and fixed-depth controls
  bench/          A/B runner over seeded tasks, with difficulty knobs
examples/
  live_experiment.py     accuracy vs. baselines on real models
  latency_experiment.py  what concurrency, caching and batching are worth
  context_experiment.py  does per-node context stay bounded as tasks grow?
  retention_experiment.py  per-level retention C, with verification on and off
  longmemeval.py         LongMemEval with full or truncated history
  longbench.py           LongBench v2 with optional flat comparison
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

Implement six methods, plus `fits()` if your nodes carry text. The kernel
supplies everything else.

| Method | What it does | Keep it... |
|---|---|---|
| `node_types()` | closed vocabulary + priors | small and stable — stats key on it |
| `signature()` | declared shape of a split | cheap; called before planning |
| `decompose()` | produce children | structural if at all possible |
| `execute()` | run a leaf | one operation, one output |
| `verify()` | check against the environment | **code, not a model** |
| `reduce()` | combine children | deterministic by default |
| `fits()` | can this input be assembled at all? | cheap; it gates everything |

The guidance for small models: make decomposition **template selection**, not
free-form planning. EffGen found decomposition gains *grow* with model size
(3.6% at 1.5B vs 7.9% at 32B) while prompt compression gains *shrink* — so
asking a 2B model to plan is the weakest link, and the pack should hand it a
choice among templates instead.

## What this is not

- Not a replacement for a frontier model on open-ended work.
- Not a real-time interactive agent, though less so than it was: concurrency,
  caching and batching bring a 5-call tree to ~2s per task on a hosted flash
  model. Depth still costs sequential round trips.
- **Not yet shown to beat a real small model's flat baseline on accuracy.**
  This is the load-bearing gap. Latency (4.29x) and context bounding (1.06x
  over a 239x task) are measured on live and offline runs respectively. The
  accuracy claim is measured only against a *scripted* model built to fail the
  way recursion fixes; on live `qwen3.6-flash` the gap did not appear, because
  the extraction suite saturated. A domain where small models genuinely fail is
  what is needed next, not more mechanism.
- Not a general planner. Decomposition is template selection over a domain
  pack's declared structure, deliberately -- asking a 2B model to plan freely is
  the weakest link in the chain.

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
| Per-level retention `C ≤ 1`; flat is yield-optimal | [He 2026](https://arxiv.org/abs/2609.17464) | confirmed, then refined: C is a property of the **verifier** (0.571 unverified → ~1.0 with a completeness check) |
| Collaboration gains shrink as single-agent ability rises | [Kim et al., Nature MI 2026](https://www.nature.com/natmachintell/) | measured directly: no setting found where flat `qwen3.6-flash` breaks |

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
