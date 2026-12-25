# ReReAct for DeepSeek Harness

ReReAct extends the coding loop in DeepSeek Harness 0.3.0-rc.4. Use the standard chat to explore a project, edit it, run commands, and follow up in the same session. The optional **Independent review** dialog offers read-only investigations and review of private copies. Only that review path stages edits outside the project.

## Install and use

Use Git, Chrome or another current browser, and Node 24.22.3 or a compatible release listed in `package.json`. To install from a locally packed release candidate in an empty directory, run the following commands with the actual path to the tarball.

```sh
npm install --ignore-scripts /path/to/rereact-dsh-native-0.2.0-rc.4.tgz
npx --no-install rereact-dsh --help
npx --no-install rereact-dsh --web --cwd /path/to/project
```

From a source checkout, install the locked dependencies.

```sh
cd native
npm ci --ignore-scripts
node cli.mjs --help
node cli.mjs --cwd ../project
node cli.mjs --cwd ../project --agent "Fix the failing tests and verify the change"
```

## Choose a model

For automatic inference, select `rereact`. The picker shows its backing model in parentheses. To pin that choice over an existing profile, pass `--model rereact`. The launcher uses the configured provider and physical model as the backend. It never sends the alias to an unrelated online API. Explicit physical model choices retain the optional DSH split tool. Use `--strategy native` for the unextended control.

For a paired Web trial, run one command with the paths for your environment.

```sh
node cli.mjs --web --model rereact --port 18848 --compare-port 18851 --env /path/to/private.env --cwd ../project
node cli.mjs --web --model rereact --port 18849 --compare-port 18852 --gguf /path/to/model.gguf --runtime /path/to/runtime --cwd ../project
```

The second port runs DSH with its own settings and history under `native/` in the state directory. Both launchers set workspace and model defaults and preserve the small-window compaction policy. Local pairs share one GPU sequence. Closing either host stops the pair. For comparisons, use fresh sessions, matching permissions and sequential read-only requests. Both pages can edit the same working tree. Use separate copies for edit tests.

1. Start `node cli.mjs --web --cwd ../project --env /path/to/private.env`. Use a trusted file outside the target repository. Omit `--env` for exported variables or DSH's own setup. The launcher never auto-loads a project's `.env`.
2. Open **New session**. Click the current model in the composer, then the model name in the menu to open the picker. Choose the provider and model, check the workspace and permission mode, and send your task. You can change models between turns. The next provider can receive the conversation, file contents and tool results.
3. For a separate task, click the magnifying glass with a check mark in the composer and choose **Review model**. Resuming a review keeps its original provider, model and endpoint. Start a new review to change any of them.

Set one or more of these credentials. Only nonempty provider settings from the file override the process environment. The exported patch refers to key names. Keep credentials available to DSH when using the patch separately.

| Provider ID | Credential | Optional model setting |
| --- | --- | --- |
| `rereact-gateway` | `REREACT_API_KEY` and `REREACT_BASE_URL` | `REREACT_MODEL` or comma-separated `REREACT_MODELS` |
| `deepseek-official` | `DEEPSEEK_API_KEY` | `DEEPSEEK_MODEL` |
| `qwen-token-plan` or `qwen-token-plan-cn` | `QWEN_TOKEN_PLAN_API_KEY` | `QWEN_MODEL` |
| `openrouter` | `OPENROUTER_API_KEY` | `OPENROUTER_MODEL` |
| `openai` | `OPENAI_API_KEY` | `OPENAI_MODEL` |
| `google` | `GEMINI_API_KEY` | `GEMINI_MODEL` |

For Qwen Token Plan, set `QWEN_TOKEN_PLAN_BASE_URL` to your account's compatible API base, including the version path. The mainland China endpoint selects `qwen-token-plan-cn`. With either official URL, Web checks the account listing against the installed chat catalog. A failed lookup falls back to the installed catalog. A successful empty intersection hides that provider. Other catalogs show supported models and do not establish account access or credit.

On a fresh launch, the first configured provider in the table wins. Qwen prefers `qwen4-max` when available. Web remembers a valid selection for the same workspace. To override it at launch, use `--model ID` or `REREACT_DEFAULT_MODEL` (the flag wins). `REREACT_DEFAULT_PROVIDER` limits the default selection to one provider and resolves ambiguous IDs. These options keep the other configured models in the Web picker. For a compatible gateway, list all desired IDs in `REREACT_MODELS`. Use HTTPS or loopback HTTP. For example, a private file can contain these settings with your own values.

```dotenv
REREACT_BASE_URL=http://127.0.0.1:8000/v1
REREACT_API_KEY=replace-with-your-key
REREACT_MODELS=small-coder,large-coder
```

For a local GGUF model, install a trusted node-llama-cpp runtime beside the model and use the loop through the same DSH launcher.

    node cli.mjs --cwd ../project --gguf ../local-llm/Qwen3-0.6B-Q8_0.gguf \
      --runtime ../local-llm --agent "Inspect this project"
    node cli.mjs --cwd ../project --gguf ../local-llm/Qwen3-0.6B-Q8_0.gguf \
      --runtime ../local-llm --agent --strategy native "Fix the failing tests"

All three strategies use the same local chat backend by default. The backend passes DSH messages and tool schemas to `node-llama-cpp` as structured history. It pairs each tool result with its call ID, including batches. DSH owns execution, approvals, history, and compaction. The local backend supports text and one GPU sequence. Model quality still determines which tools it chooses.

Use `--guided` with `auto` or `atomic` to opt into the experimental small-file workflow. It may select a subset of tools and evidence, rewrite the task for a step, or replace the final answer with an evidence report. Leave it off for ordinary conversation.

For a trusted Python checkout, add `--repository-repair` to a local GGUF `--agent` or `--web` launch in auto mode and select `rereact`. This experimental path is off by default. Explicitly request a project fix, implementation edits and a pytest run. The issue can be inline or in a separate paragraph.

~~~text
Repair this project. Edit the implementation and run pytest.

Ledger.calculate() subtracts the transaction fee twice.
~~~

The runtime proposes one DSH tool at a time. It searches Python definitions, follows class and method locations, then runs a matching test module or the suite before editing. It needs a passing baseline. On a failed check it can propose one correction and request an inverse edit through DSH. Interruptions, changed files, approval refusals or tool errors can leave edits in place. Review the diff and independently reproduce the issue. The source parser and test selection are heuristic. Ordinary requests and native DSH retain their existing tool loop.

For unresolved Python identifiers with underscores, the runtime also searches usages and looks for the surrounding function. The general repair path asks the same model for a complete function and an independent one-line change. Only distinct usable proposals trigger a comparison. If the comparison has no clear answer, neither change is submitted. The separate two-line input validation shortcut skips this comparison. Model agreement cannot establish correctness.

For a small trusted project with multiple existing failures, use the same option and an explicit request.

~~~text
Repair this project. Edit the implementation and run pytest.

Fix all failing tests. Keep tests intact.
~~~

This path runs the full suite first. It looks for functions in failing assertions or tracebacks and rechecks the suite after each proposed change. A retained change must reduce the set of failures while preserving every passing test and the original test identities.

For simple top-level Python functions, put independent examples on separate lines in the issue, such as `assert seconds(3) == 180`. A bounded interpreter checks a subset of integer arithmetic and ASCII string operations without executing model-generated scripts. Supported explicit examples constrain candidate selection. For interacting functions without explicit examples the model can propose separate input/output pairs before seeing the candidate. These are guesses and can only guide selection. Unsupported functions continue through the normal suite check. A passing suite can still miss a broken function contract.

When test identities and outcomes stay unchanged, the runtime can follow calls from a failing assertion, traceback or edited function. It accepts up to eight provisional edits across one or more files. It skips ambiguous definitions in this path. Name matching cannot resolve all imports or dynamic dispatch. DSH is asked to undo the provisional edits in reverse order and verify restoration if they regress or exhaust the search without improvement. Previously accepted edits stay in place. Incomplete pytest reports, skipped cases, permission refusal or interruptions can stop processing and leave provisional changes on disk. Review the diff.

### Long local sessions

The standard chat and `--agent` have no ReReAct cap on total requests, edits or plans. A check may lead to further actions. Repeated identical results across three cycles of up to eight actions, or the same failed check three times, stop the guided loop with an incomplete report. A new instruction can restart work. Approval refusals end the attempted operation. Completed writes remain in place.

Local inference uses a 32,768-token window, one GPU sequence, a queue of up to eight active and waiting requests, and a 120-second timeout per request. The loopback endpoint uses a generated bearer token. DSH still owns session history and compaction.

The automatic model builds a temporary inference view. It brings the user request after trailing host reminders on local turns and narrows local tool schemas for simple directory listings and text reads. Three consecutive identical single calls with identical results trigger a tool-free assessment. Three failures of the same call in a recent run of failures also trigger it, even when error messages differ. A new user instruction resets that check.

After an error, a stalled assessment or a short reply indicating missing evidence, `rereact` can request one additional inspection. It can also catch an explicit unknown on a first-turn workspace lookup with the DSH planning tool available. It offers only previously unused `read`, `glob` or `grep` tools from the current turn. A single identifier in the user's request can focus a content search after a failed path lookup. Only one usable proposal replaces a draft. Execution and approval stay with the host. Cancellation, recognized refusals and explicit tool restrictions prevent the retry. Online recovery inspects only a bounded text prefix before streaming. Once output becomes visible it cannot be recalled. Intent, permission language and failed results are detected heuristically.

For an explicit repair and verification request, the DSH plugin records foreground check outcomes and hashes of tracked files. A failed check or a newer edit can reopen a premature stop. Identical unresolved states receive at most one reminder each, with up to three reminders per turn. This limit applies to automatic reminders. The ordinary agent loop can continue.

With a local GGUF and the `rereact` model in a writable DSH session, try this request in a trusted project that has the named files.

~~~text
Fix the bug in `src/math.js`. Run `node check.cjs` to verify the repair.
~~~

The focused path recognizes a single quoted relative source path and an explicit simple test command. It can propose a read, an edit against the complete short file and a check through DSH. A failed check can trigger a fresh read, a separate tool-free diagnosis and a new proposal. It stops after at most three checks or on an inconclusive host result. A passing command establishes only its own exit status on the tracked version. Review the diff and run independent tests. Failed attempts may leave changes in the working tree. Select the backing model or `--strategy native` to bypass this path. External Chat Completions clients do not receive DSH verification events.

For a short, standalone JavaScript function with literal input/output examples in its leading block comment, local automatic repair can check a proposed implementation in memory before asking DSH to edit. QuickJS runs in WebAssembly with a fresh context per example, no Node bindings, an 8 MiB heap and a 350 ms deadline per suite. The check handles up to 16 examples. When examples fail, the model can try an independent implementation and then a correction. Replacement candidates must preserve existing example passes. Unavailable or unsupported checks fall back to the normal repair flow. This is a heuristic for pure functions. Examples may be incomplete and QuickJS behavior can differ from the project's JavaScript engine. DSH still controls file edits and the user-requested verification command.

By default, `rereact` first tries the original input for long-context tasks. On a confirmed overflow before any output, it can partition the active user text and large subsequent plain-text tool results into contiguous ranges. The runtime processes all ranges, merges findings in pairs and retries the final turn with host tools still available. Workers receive the current task and policies but have no tools. Local execution is serial. Online inference uses at most two branches and requires a known window size. Compaction requests and partially emitted answers bypass the retry.

Coverage applies to the source text provided by the host. Model notes can omit the answer or be wrong. When a tool-free overflow turn ends with an explicit unknown, the runtime can recheck up to eight additional passages from unquoted leaves. It retries once and accepts only a short answer matching a substring of those passages. The first answer survives an inconclusive check. An exact match verifies a substring only. Inspect the source before making sensitive edits. A request can still fail if the history, policies or combined evidence do not fit, if more than 16 leaves are needed or if a branch fails. Read smaller ranges in that case.

Use `--select-evidence` with Web, `--agent` or `--serve` to opt into **lossy excerpts** for `rereact`. Selection can miss the only answer, especially when the wording differs from the question or other records repeat its keywords. A gap marker flags omissions. Checking the source offsets only verifies the text that survived. Keep selection off when completeness matters. It is independent of tool planning, repeated-call detection and output continuation.

When enabled, selection considers the current request and its tool results above 16,000 combined characters locally or 24,000 online. The runtime processes up to 16 groups with at most two concurrent online calls or one local call. Selectors receive the goal, policy and numbered records without tools or depth. The merge restores source order. Requests beyond the grouping limit use ordinary inference. DSH stores the original messages.

DSH retains the session and owns automatic compaction and `/compact`. The launcher assigns a 4,096-token headroom to its 32K and 64K gateway routes so compaction has a usable threshold. Checkpoints summarize history and can lose details. Re-read evidence before editing. A summary cannot authorize a tool call. The independent review dialog has separate budgets.

## Use a local model from another client

Set `REREACT_SERVE_KEY` to a private random bearer token of at least 16 printable ASCII characters. Keep it outside the workspace. Start the loopback server in a separate terminal.

```sh
node cli.mjs --serve --port 18850 --gguf ../local-llm/Qwen3-0.6B-Q8_0.gguf --runtime ../local-llm
```

Use `http://127.0.0.1:18850/v1` as the base URL. Authenticated clients can call `GET /models` and `POST /chat/completions`. The server supports JSON or buffered SSE, text and one completion. For ordinary chat, `temperature` defaults to zero and accepts values from 0 to 2. The optional `seed` is an unsigned 32-bit integer. Internal evidence calls use greedy decoding. The server does not implement the Responses API, image inputs or token-by-token streaming. Each process loads a model and one GPU sequence. For a small GPU, point DSH and other clients at this single process instead of also starting DSH with `--gguf`.

For a request to return only one named setting, the local DSH path can focus the first step on a file explicitly named for reading or a search for the user's identifier. A proposed call still goes through the host. If no call occurred, a text description of a call can trigger one retry. A single simple assignment observed by `read` or `grep` can be shown again at answer time. The runtime can remove surrounding prose when the draft quotes that exact value, or check a second reading against it with tools disabled. This heuristic cannot establish which definition wins at runtime. Conflicting, incomplete or unsupported evidence can leave the original draft unchanged.

Set `rereact_trace: true` for local chat to receive a trace when overflow recovery succeeds, on the response or first SSE chunk. Import `verifyTrace` from `rereact-dsh-native/recursive` and call `verifyTrace(originalMessages, response.rereact_trace)` with the original message order and JSON key order. Offsets use half-open UTF-16 ranges in the flattened message text. The verifier checks range coverage, hashes, quote matches and child order. Keep traces private because they include model notes. A trace does not authenticate the model or prove that the final answer follows from the evidence.

- `rereact` accepts ordinary messages and functions. It tries full input before overflow recovery unless the server operator enables `--select-evidence`. It can continue truncated text up to four calls and 3,072 output tokens in total, subject to the client's limit. Continuations have no tools. A repeated or incomplete continuation returns `length`. The endpoint cannot install a scheduler or grant host permissions.
- `rereact-local` preserves the native chat history and accepts function declarations with automatic selection or `tool_choice: "none"`. The client handles permissions, execution and all later turns.
- `rereact-sections` accepts one shared instruction followed by 2–16 independent text blocks in the **last user message**. It retains previous messages for every call. No tools are allowed. Each call must fit within the native context window and has at most 768 output tokens. A supplied output limit applies across the calls. A truncated section stops generation with `finish_reason: "length"`. One overall request has a 120-second deadline.

```json
{
  "model": "rereact-sections",
  "messages": [{"role": "user", "content": [
    {"type": "text", "text": "Extract the date and event from this record."},
    {"type": "text", "text": "May 3. A test failed."},
    {"type": "text", "text": "May 4. A repair passed."}
  ]}]
}
```

The client supplies the boundaries. The runtime concatenates the responses in order. Use this for independent records or sections. Cross-section reasoning, reconciliation of conflicting claims and general equivalence to a larger model remain unproven. The combined text can exceed the next turn's window. Let the client manage its history.

### Use model-directed reasoning without a domain pack

Embedded hosts may supply an async `verifyEdit(input, signal)` option to `localChat` or `automatic`. The input contains `path`, `source`, `candidate`, `offset` and `complete`. For partial reads both strings cover just the observed window. Return an object whose `status` is `pass`, `fail` or `unknown`. A failure may include a sanitized `feedback` string of up to 1024 characters for the model. The host must isolate checks, enforce timeouts, and honor cancellation. Exceptions and unknown results stop the reviewed proposal. The HTTP client cannot install this callback. This hook only applies to recognized single edits and cannot replace host permissions.

The local path also checks explicit user assertions on complete supported Python scalar functions using a restricted interpreter. Failed checks may trigger two rounds of revision. A successful check covers only its inputs.

The experimental `checkSearch: { mode: 'behavior', rounds: 4 }` uses the same JavaScript scope and host verification requirements as `function` below. Every retry hides the target body and previous proposals. A branch can see one unresolved requirement from the host's structured `checks`, with a different reasoning approach per retry. Keep checks in a consistent order and provide sanitized descriptions of the expected behavior only. Never put private evaluation data, code, secrets or untrusted execution logs into this field. The runtime keeps host and user instructions and the surrounding module, which can themselves contain source excerpts. The strategy resets between edits and does not train the model.

The experimental `checkSearch: { mode: 'recursive', rounds: 4 }` adds a separate planning inference before each hidden-body implementation proposal. The planner returns only a short list of independently checkable obligations. The implementation node receives the plan, current structured failure and approved source locations. Planner output is hashed in the trace and is never treated as proof. A candidate still needs the host verifier, and repeated plans or behaviors remain eligible for rejection. This mode is off by default and uses more model calls.

Two repeated check patterns switch the reasoning approach. Complementary, disjoint changes can use one round for a merged proposal. The verifier checks the entire change again. Keep check identities and order stable for the duration of the search. A trusted embedded host may additionally supply `checkSearch.probe({ candidate, args }, signal)`. This optional callback compares up to two candidates per planning round on a proposed input. Return a stable, sanitized observation string of at most 128 characters. Apply the same isolation, resource and cancellation rules as for verification. Disagreements guide exploration only. Neither observations nor model predictions authorize an edit.

The CLI parses `--check-search` and `--check-rounds` for local zero-domain and upstream configurations. It does not install a `verifyEdit` callback, so these flags alone cannot run verified search. To use this feature, supply the verifier and `checkSearch` through the embedded host API. The setting never grants additional tools or edit paths.

Two additional experiments are available to embedded hosts. Both are opt-in.

For Python repositories, an embedded host can additionally set `blockRecovery: true` with `sourceRoot` and `verifyEdit`. When the last read identifies one related function, an isolated proposal can insert a parameter check before its first statement. The model sees the signature and task, and the original source anchors the proposed edit. The verifier still has to approve it. A successful compile does not establish behavioral correctness.

For additional Python attempts use `blockRecovery: { rounds: 2, thoughtTokens: 192 }`. After the standard attempts fail, the runtime can request a scoped grep through the host. This uses the existing search budget. A complete function in the last read and either a possible external caller or a matching simple imported signature are required. The model receives a function with one expression masked and up to eight source references. Each attempt returns an expression without tool access. The trace identifies source paths, lines and hashes. Choose 1–32 attempts per read and 0–767 local reasoning tokens. The host output cap still applies.

Use `blockRecovery: { rounds: 2, thoughtTokens: 192, whole: true }` to try a complete Python function in place of the masked expression. The last source window must contain one eligible function named in a call in the issue. Calls in the issue title take priority. The model receives a compact definition without its leading docstring, with a limit of 2,200 characters. The runtime restores the docstring and indentation, checks the original parameters and return annotation, and rejects changes to comments or whitespace alone. At most one new defaulted parameter can be appended. A simple example call must name it and the proposed body must reference it. The model has no tools in this step. Only a host-approved edit can be returned.

These are exploratory filters. Matching names can belong to different objects. Only simple positional arguments on directly imported Python functions have an arity check. The search can miss valid edits that introduce names or replace a calculation with a constant. The workspace verifier checks the supplied replacement anchor against the full file before running host checks. Unknown verification stops the search. Supply behavioral checks that exercise the affected callers. Compilation alone can accept incorrect edits. This experiment stays off by default.

An embedded host can additionally supply `dispatch` as an array of observed Python calls from the same revision. Each record contains the caller path, call line, definition path, definition line, function name, receiver class name and defining class name, in that order. Use one-based lines, relative paths inside `sourceRoot` and empty strings for unknown classes. Matched observations can replace a static lookup during expression recovery. The host must invalidate observations when the checkout changes. This interface never runs tests itself.

For the trusted Flask development checkouts, the trial runner accepts `--public-checks` with `--zero-domain --grounding --ranges`. It checks public pytest regressions against two matching unmodified copies. Add `--dispatch` to include observed calls in the proposal prompt. The checks execute candidate code with local process privileges in a separate workspace. Use an isolated execution environment for untrusted code. An unchanged baseline can still contain failing tests, and regression checks alone cannot establish a fix.

Add `--function-edits` for whole functions. With `--probe-keywords` as well, a passing candidate that adds a parameter can be challenged in another private copy. The runner parses fenced examples in the public issue without executing them. If it finds a single supported literal for the new parameter, it substitutes that value for the default in the probe copy and runs the public suite again. A regression triggers a retry within the existing budget. A probe copy is never submitted. Existing callers may be incompatible with an otherwise valid option, or may never reach the function. A passing probe cannot verify the requested behavior. Both flags are development experiments.

Set `blockRecovery.branches` alongside `whole` to explore individual calls, assignments and return values or conditions on subsequent attempts. A host counterexample can reopen one expression in the rejected function. The runtime merges that expression into the proposal and checks the complete edit again. Only an approved edit reaches the host. Repeated sites are skipped within the same search. When no site is eligible the model can try another complete function. This path does not infer a full repository dependency graph.

An embedded Python host can opt into program search with `blockRecovery: { whole: true, rounds: 4, programs: 6, thoughtTokens: 192 }`, `sourceRoot` and an authorized `verifyEdit` callback. Each search call keeps the user request and includes the original function, documentation, at most five possible references already visible to the host, the last two attempts and remaining candidate budget. The runtime tries the proposed function and recombines compatible signatures and top-level statements from up to four previous proposals and the original. It uses a separate candidate limit of 1–32 per eligible read. Structural rejection or deduplication can reduce actual executions. A passing host verification is required for delivery. An unknown verdict stops the search. Use behavioral checks that exercise the request, since a clean regression suite alone can miss an incorrect change.

For a local development trial use `--program-search` with `--archive-functions` in place of `--branch-search`. The archive holds direct model proposals. The `program-context` and `program-candidate` events record source and candidate hashes, reference locations, budget use and parentage. The offline proposal scorer counts direct proposals only. Workspace copies do not sandbox code execution.

Set `blockRecovery.guided` to `true` alongside program search to try guided Python repairs. A command example whose subcommand also occurs in the title can prioritize matching compound function names. The search can try conditional argument conversions from literal strings in the issue, reopen a local expression after an execution failure and redirect a stalled search to a different grep. It remembers up to two distinct execution diagnostics separately from the latest structural rejection within each function search. The host still approves every delivered edit. Literal examples can be unrelated, and different failures can have similar diagnostics.

The development runner accepts `--guided-search` with `--program-search`. Add `--dispatch` for observed public calls. When a new two-line guard is the only change and all newly failing public checks stop at its raise statement, the runner retains the rejected candidate in the private `*-conflicts.json` archive. The host returns a failure with `conflict: true`. This is a possible mismatch between a change request and previous behavior. A faulty guard can produce the same signal. No tests are waived and the runtime reports the issue as unresolved.

For development runs, `--archive-functions` with `--probe-keywords` sets four attempts per eligible read and stores pre-filter source and replies outside the host checkout. Add `--branch-search` for the expression branches. The optional `blockRecovery.capture` callback receives sensitive source and raw model text. Keep these files private. After sealing both runs, inspect the changes before using `examples/repo_candidates.py --trusted` in an isolated environment. It compiles single-function replacements and runs acceptance tests on applicable edits, including rejected proposals. This offline diagnostic has no role in selecting or delivering edits.

The pipeline export includes `discoverPipeline({ files, goal, examples })` for hosts without explicit stage contracts. Pass a mapping of filenames to JavaScript source strings. Discovery supports two unary function declarations in separate files, a direct tail call between them and literal constants. It matches identifiers to clauses in the goal. An ambiguous result returns `undefined` so the host can continue its ordinary loop. Pass a discovered result to `solvePipeline` to run the proposal search.

For integrated verification pass `verifyEdits` on the pipeline input. This trusted callback receives both proposed edits and the cancellation signal. Only a pass returns `verified: true` with the checked `changes`. Return `{ status: 'fail', failedPaths: [path], feedback }` to retry one branch and reuse its sibling. Supply only sanitized public diagnostic information. An unknown result stops the search. The model receives no additional permissions.

The default is two rounds with 256 output tokens per function. To explore further, pass `search: { mode: 'adaptive', rounds: 8, maxTokens: 768, thoughtTokens: 256 }` to `solvePipeline`. The optional fifth argument to `generate` supplies `{ thoughtTokens, signal }`. The generator controls enforcement. Every third round requests the reasoning allowance within the output cap. Choose 1–32 rounds, 1–8192 output tokens per proposal and a reasoning allowance smaller than the output cap. The host should impose its own deadline. Combining proposals can cost up to the square of the number of rounds in checks.

Adaptive retries can use tentative intermediate examples and public feedback. After repeated behavior, a repair attempt may see its own failed proposal. Use `mode: 'independent'` for fresh proposals without failure feedback. Both modes reuse branches and stop at the first accepted combination. Trace entries with `novel: true` denote distinct output vectors on public examples. Different outputs can all be incorrect. Check further inputs independently to catch solutions that special-case an example.

In independent mode, set `deferEntry: true` to spend the remaining downstream attempts first once the entry produces usable intermediate values. If no combination passes, the runtime revisits the deferred entry attempts. A round number identifies the sampling slot within a branch, so it can decrease when switching back to the entry. Use the trace order for timing.

With `mode: 'independent'` and `lifting: true`, opt into `localProposals: true` to spend alternate downstream sampling slots on a local operation. The runtime infers tentative input and output pairs from the first usable caller and the public examples. Contradictory mappings are excluded. The model sees up to four tentative examples and the goal. Only the composed operation can enter the normal combined verification path. The caller may still be wrong. Use independent host checks before delivery.

To preserve the initial sampling schedule, use `localFallback: 4` instead of `localProposals`. This allows up to four extra downstream attempts after the ordinary and deferred calls finish without a solution. The setting accepts 0–32 extra calls. All proposals share the existing composition budget, deadline and verifier. A passing solution or unknown verification still stops immediately.

For a positive `localFallback` budget, `fallbackStrategy` selects the experiment. The default `local` retains the stage goal alongside tentative examples. The `independent` control resamples the original downstream request. The experimental `isolated` strategy omits the stage goal, tracks outcomes separately for different intermediate values and can switch caller hypotheses. Losing the goal can make the inferred operation ambiguous. All three strategies keep the same host authorization and preserve the initial sampling schedule.

With `lifting: true`, the experimental `search.challenge: true` checks composed candidates after the public examples pass. It is off by default. If at least four distinct nonempty integer arrays suggest that each output belongs to its input, with at least three distinct outputs and four distinct input values, QuickJS tests up to twelve unseen constant arrays using observed lengths and values. A conflict or execution failure reopens search within the existing budget. An unresolved dispute with no subsequent accepted candidate returns `unresolved-challenge` without code or changes. Direct implementations and unsupported properties follow the usual path. No probe is added to the model prompt.

This inference can reject valid code, for example when a tie must return zero. A trusted host using `verifyEdits` may supply a separate `challengeExpectations({ path, goal, action, property, inputs }, signal)` callback to `solvePipeline`. It receives the proposed local inputs without candidate outputs. Return `{ source, values }` with a nonempty source reference and one safe integer per input from an explicit public contract, or return `undefined` to retain the empirical decision. The host values take precedence for successfully observed probes. Traces retain both judgments and hashes. Keep private acceptance cases out of this callback. The ordinary verifier must still pass to mark edits verified.

For whole functions, import `auditCandidates` from `rereact-dsh-native/probes`. Pass `{ name, examples, candidates, oracle }` and an abort signal. Up to eight distinct JavaScript programs are rechecked against public examples and up to twelve unseen inputs in QuickJS. Input mutations include numerical boundaries, strings, arrays and individual argument changes. Observed type, length and membership patterns are tentative. Mutations may be outside the valid domain. A disagreement is useful for review and cannot prove which program is correct.

To gate direct and composed pipeline solutions, supply both `probeOracle` and `verifyEdits` to `solvePipeline`. The optional host callback receives `({ name, inputs }, signal)` where each input is an argument list. Return `{ source, values }` in that order from an authorized public specification. Declining, missing observations or disagreement leave the candidate unresolved. Callers must enforce domain restrictions. Never route hidden evaluation results to this callback. Matching all probes still requires the normal workspace verifier. The callback is off by default. Ordinary model requests do not activate it.

For experimental reuse of failed proposals, add `lifting: true` to the search options. A downstream function that returns a scalar for expected arrays may solve a smaller problem. With at least two distinct observed input arrays, the runtime tries applying the function to individual items, prefixes, suffixes, partitions or sliding windows. Widths come from declared positive integer constants. The runtime ranks these operations within one request using element matches and trial counts. It tries up to 32 additional compositions, checks each complete solution in QuickJS and retains the same host verification gate. Trace fields `derived` and `credit` identify the parent, intermediate evidence digest and partial agreement. Partial agreement cannot authorize an edit. The operator set is fixed. No task history or learned scores persist across requests.

The verifier returned by `workspaceVerifier` accepts one change or an array of up to 64. All offsets refer to the original snapshot. Overlaps and stale source windows cause an unknown result. The optional `verify.review(changes, signal)` runs baseline and candidate checks and returns a private review directory and patch digest on success. The host owns cleanup of that directory. After user authorization the host can call `transfer(root, directory, false)` from the workspace export to apply the patch, or pass `true` to undo it. Use the canonical Git root. Verification alone leaves the original files untouched.

- Pass `{ zeroDomain: true, sourceRoot: 'src', verifyEdit }` to `localChat` for a task explicitly requesting search, read and edit under `src/` with exactly the DSH or Pi `grep`, `read`, and `edit` tools. This prioritizes definitions, derives bounded file reads from paired search results and checks single edits against the last source view. It can propose a line correction when a verifier is supplied. This helper handles initial discovery and single proposals. Other tool sets, ordinary batches and subsequent actions after edits use the host loop. The host must enforce all permissions, confirm edits and choose meaningful checks. A compile check alone says nothing about functional correctness.
- Import `solvePipeline` from `rereact-dsh-native/pipeline` for a two-stage JavaScript proposal. Supply `{ config, entry, stage, examples }`, an async `generate(prompt, round, index, maxTokens)` returning `{ content, truncated }`, and an abort signal. Each part supplies its original single function in `source`, a local `goal`, an input description and any required constants. Both signatures must be unary function declarations. Public examples use `{ args: [input], value: expected }`. The runtime connects the entry output to the stage, generates proposals sequentially and checks combinations in QuickJS. A returned `code` is a candidate even when `visible` is false. Treat `visible` as public example coverage only. The helper never writes a file or authorizes delivery.

The separate `contrastEdit` export from `rereact-dsh-native/contrast` accepts `{ source, start, end, verify, signal, budget }`. The range uses JavaScript string offsets with an exclusive end. Only use this helper when the host has approved evaluating the original plus up to `budget` single-operator alternatives (default 16). The host supplies an isolated `verify(code, signal)` returning a status. A unique passing change is a suggestion for review. Unknown results, cancellation, ambiguity or an oversized search prevent selection. This helper never writes files and is not automatically enabled by the model or the host retry mode.

For an experimental JavaScript retry, embedded users of `localChat` can pass `{ zeroDomain: true, verifyEdit, checkSearch: { mode: 'function', rounds: 2 } }`. After a failed edit and a failing baseline check, the first proposal sees the function and check feedback. The next sees its signature, the rest of the module and up to six matching lines from other files already read by the host. These lines are possible callers, with no guarantee of symbol resolution.

The runtime accepts only a single matching top-level function, reconstructs the module and submits a unique diff to the same verifier. If reformatting expands a single expression edit to multiple lines, the runtime can extract the matching expression at the same syntax tree position and recheck the narrower edit. Later correction attempts receive the rejected change and feedback. The retry requires a complete JavaScript file of at most 8192 characters and an unambiguous edit target. It is off by default.

Embedded integrations can import `workspaceVerifier` from `rereact-dsh-native/checks` and pass its return value as `verifyEdit`. Configure `{ root, editable, checks, timeout }` in the host. Each approved callback receives the temporary checkout directory and an abort signal. Run fixed compiler, static analysis or test commands there, honor the signal and return a status with sanitized feedback. The verifier checks the observed lines against a fresh tracked copy and discards the copy after each proposal. A filesystem copy does not sandbox executable code. Hosts must isolate processes that execute untrusted code and limit credentials, network access and runtime. The HTTP caller has no way to select these commands.

Recovery traces include the unmet condition, evidence digests, remaining merge budget and verification status for reviewed edits. `unverified` means the model assessed a proposal without independent execution. Existing paired experience files still work. Optional development outcome features can rank the allowed read actions, recent versus earlier observations and relative edit lengths. The loader rejects diagnostic or oracle-labelled samples and requires at least eight observations per feature.

For a single recognized DSH or Pi replacement following a bounded read of the same file, local review can check the proposed text against the last observed window and ask the model to reconsider once. An `edit-review` trace records candidate hashes and reasons. A review may reject valid work or miss a regression. Other host calls, including batches and unrecognized histories, may bypass review. Keep host approvals and independent tests enabled.

Use `rereact` on the local or upstream Chat Completions service. Plain `--serve` uses the general runtime. This changes the previous GGUF service default. Explicit `--select-evidence` keeps the optional excerpt path. Add `--zero-domain` for the same general behavior with the built-in GGUF agent or Web launch. Host instructions, approval and tool execution still apply. Use `rereact-local` as the direct control on the local endpoint.

Most tool requests go directly to the model. When the user explicitly asks to search and then read, the runtime may first ask the model to choose a reference. For a single relative directory it proposes search terms from the request, then bounded reads based on DSH or Pi search results. For JSON arrays it can offer matching string IDs required by a read tool. The host still validates and executes each request. A choice can be irrelevant or based on misleading output. Check access at the host, including symlinks.

When an observation fails, a draft is inconclusive, an inspection runs out of output space or an edit fails review, the runtime can reopen the decision. Two short analyses check the requirement and the failed attempt. The model can also ask for up to three explicit splits per request. A child may return a single inspection request to the host. Only the host validates, approves and executes it. The next request must include the same history, call ID, arguments and matching result. At most two handoffs can extend one pending branch. Continuations are process-local and expire after five minutes. Compaction, process restarts and rewritten history can discard them. The host still owns the transcript. Use `--no-recursion` to disable decision splits, recovery branches and handoffs. Source review, reference selection and context overflow handling remain enabled.

For an online Chat Completions backend, set `REREACT_BASE_URL` to the trusted provider's API base including its version path, `REREACT_API_KEY` to its credential and `REREACT_SERVE_KEY` to a separate private bearer token. Run `node cli.mjs --serve --upstream MODEL --port 18850` with the provider's actual model ID in place of MODEL. Configure a host to use `http://127.0.0.1:18850/v1` with the local bearer token and model `rereact`. This opt-in service sends text, tool schemas and conversation history to the configured provider. It buffers the reply before emitting a completion or SSE chunks. The online bridge supports text and function calls, with automatic or disabled tools. Media and provider-specific options are outside this interface.

Optionally set `--upstream-bytes 65536` to bound each serialized provider request. The runtime attempts recursive reduction of oversized task or tool text. The budget is measured in UTF-8 bytes. Allow space for prompts, schemas, output and the provider's tokenizer. Requests that cannot fit after reduction fail explicitly. Without this option the provider and host determine the context limits.

Nested inspections resume the active branch and retain completed siblings. Trace entries store digests of questions, answers and source messages. The bounded in-memory continuation also holds intermediate text until consumed, expired or evicted.

For paired offline learning, `--experience FILE` accepts a JSON array of distinct development cases. Give each case a SHA-256 identifier and both host-verified outcomes. The supported reasons are `failed`, `rejected`, `unresolved` and `truncated`. With at least eight pairs, identical pass decisions and at least 50% higher recursive token usage suppress extra recovery for that reason. The policy is local to the service and never learned from live user messages.

~~~json
[{"id":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","split":"development","reason":"failed","direct":{"passed":false,"tokens":90},"recursive":{"passed":true,"tokens":240}}]
~~~

With `rereact_trace: true`, the GGUF endpoint returns the last reasoning event and the upstream bridge returns an array of events. A `reference` event identifies a selected parameter by hash. A `handoff` records a proposed inspection. A `reasoning` event records a merge. Treat traces as diagnostics. Host results determine success.

For opt-in offline adaptation use `--experience FILE` with a JSON array of labeled development outcomes. Each record contains `reason` (one of `failed`, `unresolved`, `rejected`), `recursive` (boolean) and `passed` (boolean). Use comparable trials and independent host verdicts. For each reason the runtime requires at least eight observations in each arm. A gap of 0.10 or more in add-one smoothed success rates enables two merge attempts for a positive effect or disables the extra recovery for a negative effect. Otherwise one attempt is available. This is a coarse decision heuristic. It does not train weights or save conversations. Keep evaluation outcomes out of the file.

Branches may receive different batches of tool observations when their questions match distinct tool arguments. Uncertain matches stay visible to both. A branch can request the full history with `NEED_CONTEXT`. The parent still sees the original evidence. Repeated observations prompt reconsideration. If a requested lookup fails with a missing resource, the runtime can narrow the next tool menu using tool descriptions. Hosts must enforce permissions independently. Strict text-only output requests may receive a final extraction pass.

### Search for an expression from examples

Pass `--zero-domain --check-search synthesis` to search for a replacement `return` expression without extra inference. The request must ask for an edit and give 3 to 8 `assert name(...) == value` lines for one simple Python function in a file the model has read completely. The search covers integer arithmetic and basic string operations and is bounded. A result satisfies the listed examples, which does not establish the intended behavior. `--check-rounds` does not apply.

### Keep a conversation with a peer

Pass `--live-nodes` to opt into named conversations in the `rereact` model. For example, run the following from the repository root with a trusted local model installation.

```sh
node native/cli.mjs --web --live-nodes --gguf results/local-llm/Qwen3-0.6B-Q8_0.gguf --runtime results/local-llm
```

The same option works with `--agent` and with the GGUF or upstream `--serve` endpoint. Pi and other clients keep the existing Chat Completions configuration. Use `rereact-local` for direct GGUF inference. The option implies `--zero-domain` and chooses a separate dialogue path. Leave it off to keep the usual recovery and split logic.

The model can use `rereact_consult` to name a peer, ask it a question, then reopen that peer with a correction or counterexample. Each parent owns a separate namespace. A peer can ask its parent for clarification or delegate another question. Peers keep their own exchanges and observed tool results. Several reads returned together can start separate file investigations. A peer reply is a hypothesis. Only the host executes public tools, and only the root can request writes. Embedders can pass `liveNodes: { calls: 32 }` and a host-controlled `verifyEdit` callback. A rejected edit can reopen the prior peer with feedback. `verifyEdit` covers calls to the `edit` tool only. Shell commands and other write tools pass through unverified, so the host must restrict or check them itself. The CLI does not install a verifier.

The model sees a working view. Older exchanges and source records can move out of that view. `rereact_recall` can page through the original text available to the runtime. A host-side truncated read still requires another host read. File hints and excerpts can be incomplete. An observed file path does not verify claims about its contents. The runtime never publishes either internal tool as a request to the host. With an upstream provider, private dialogue text is still sent to that provider.

The session lives in memory during one investigation. Matching the history, model, tool schemas, call IDs, argument values and ordered host responses resumes it once. A final answer, a write, a changed transcript, compaction or a restart ends reuse. A pending handoff expires after five minutes. The cache holds at most 64 entries and limits each dialogue handoff to 4 MiB. This is separate from the HTTP request size limit.

The optional `--node-calls N` sets the shared inference allowance for one dialogue, default 32. Host limits, cancellation and approval still apply. Calls run serially on one local GPU sequence. Repeated consultations can cost more tokens and time or produce worse answers. The option is experimental and does not provide background workers or durable cross-session memory.

### Investigate a source directory

With a local GGUF and the `rereact` model, a request that explicitly asks to search and edit a single relative directory can trigger source investigation. This works through the local endpoint with compatible `grep`, `read` and `edit` schemas. For example, ask “Fix this project. Search and edit under lib/.” and put the issue in the next paragraph. Use `rereact-local` for a direct baseline.

The runtime searches declarations using issue terms, follows observed Python classes to methods, and handles simple JavaScript function declarations. It can ask the model to break location ties and to propose code. Edits use the observed source as the old text. Matching within the read range cannot establish file-wide uniqueness or rule out concurrent changes. The host retains approval and execution. Inspect the diff before accepting it.

This experimental path makes bounded attempts and can miss relevant files, pick the wrong function or produce invalid behavior. It requests a read after editing. Reading back a patch establishes only what text was returned. Use an independent test runner for behavior. No shell or extra workspace access is granted. The optional Python pytest workflow has separate requirements.

For supported scalar Python functions the runtime can check literal user assertions with a restricted interpreter. Otherwise it asks the same model to review the proposed change. A rejected candidate can receive one feedback attempt. Model approval does not establish correctness. These attempts are local to the current request and do not train the model.

### Verify a delivery

For multiple short scalar observations linked to distinct source names in the current request, `rereact` can review a candidate list of source and value pairs. The review has no tools. A positive decision permits replacement only after a second check against the original calls and results. This can cost one extra inference. The check uses heuristics to identify user intent and cannot prove that the list satisfies the entire request.

On the local endpoint, set `rereact_trace: true` to receive `rereact_delivery` on a replaced answer or its first SSE chunk. Import `verifyDelivery` from `rereact-dsh-native/recovery` and pass the original messages, answer text and receipt in that order. Preserve JSON key order. This verifies source IDs, hashes and the rendered pairs. It provides no authentication or guarantee of factual correctness.

For short JSON object results, a named field such as `sample.reading` can be extracted across calls. The receipt also records the selected field paths. The runtime constructs the candidate from recorded data and asks the model to review it once. This path skips arrays, duplicate keys, missing selected fields and incomplete drafts. Long-context inference uses separate model calls for each leaf and each internal merge.

### Pi configuration

With the loopback server running, set the Pi process variable `REREACT_API_KEY` to the same secret as `REREACT_SERVE_KEY`. Merge this provider into the agent directory's `models.json`. Select `local/rereact` or use `local/rereact-local` as the control.

```json
{
  "providers": {
    "local": {
      "baseUrl": "http://127.0.0.1:18850/v1",
      "api": "openai-completions",
      "apiKey": "$REREACT_API_KEY",
      "models": [
        { "id": "rereact", "input": ["text"], "reasoning": false, "contextWindow": 32768, "maxTokens": 768 },
        { "id": "rereact-local", "input": ["text"], "reasoning": false, "contextWindow": 32768, "maxTokens": 768 }
      ]
    }
  }
}
```

Pi 1.10.0 was exercised with tools disabled. A single-turn request to return a corrected, documented JavaScript function in a fenced block can trigger extra inferences and isolated example checks. This path skips tool calls, truncated replies and multi-turn chat. Pi retains control of its loop and permissions. The endpoint does not install DSH's plugins.

## Standard coding

Start without a task to open DSH Web. In a fresh profile the launcher seeds the first workspace from the current directory or `--cwd`. Existing DSH workspaces and sessions retain their settings. Check the project, model and access mode in the composer before sending. The standard chat and `--agent` can **edit the real workspace**. Run them only in trusted projects. A stop cancels further work and leaves any completed edits in place.

### Follow a recursive turn

Use the normal **Chat** tab. When the agent accepts a split or focuses a diagnostic, expand **ReReAct task tree** above the composer. After the turn ends, its tree appears below the reply. The counter shows completed leaf actions out of planned leaves. A branch completes when its children finish. Check the actual files and test results in the conversation before relying on a change.

DSH stores the goals, tool names, parent links and status changes in the same Web session. Reloading or returning to the session restores the tree alongside its turn. This history never replays actions. Straightforward turns, older sessions without recorded splits and `--strategy native` have no tree. You can ask the agent to use `rereact_split` to try a decomposition.

```sh
node cli.mjs --cwd ../project --agent --permission-mode read-only "Explain the entry points"
node cli.mjs --cwd ../project --agent --strategy atomic --json "Find the failing test and fix the bug"
node cli.mjs --cwd ../project --agent --resume SESSION_ID "Check for regressions"
node cli.mjs --cwd ../project --web --strategy native
```

- `auto` keeps ordinary batches. A `rereact_split` call starts a plan of ordered goals and tool names. Each next action can expand recursively. A completed branch returns to its siblings. A failed action discards dependent steps. If a step is pending when the model stops, DSH asks once whether to continue. A successful action renews this opportunity. A second stop without progress ends the unfinished branch.
- `atomic` opts into one direct tool call per model step, planning reminders and up to two diagnostic steps per turn on repeated failures or identical results. A shell command or composite tool can still do multiple things. `native` omits the runtime, split tool, tree and Web review panel.
- The planning tool accepts up to eight steps per split and six levels. Completed branches free space for more plans. Empty steps clear a plan. Normal coding relies on DSH limits. DSH retains approvals and sandboxing. A successful tool response does not establish correctness.
- The optional `--guided` small-file workflow builds replacements from complete reads. After running a command, the model must read the target again for another guided replacement. Review the diff and test coverage, especially with sub-billion-parameter models.
- Headless defaults to `workspace-write` and `ask`. Operations requiring an unavailable approval channel may fail. Use Web for interactive approval. With `--agent --json`, stdout is DSH JSON Lines, including a final event with a session ID. Resume within the same interface, directory and state home. Only the conversation persists across turns. In-memory plans expire on turn end or cancellation.

## Reviewed runs

For a read-only review, add `--compose` to include the complete responses of delivered investigations in branch order. With `--json`, these are in `composition.sections`. The original host answer stays in `text`. Web offers **Full response by section** on completed read-only reviews. This needs at least one completed investigation. The run report in the private state directory retains full branch responses. Keep it private.

The dependency-free `rereact-dsh-native/compose` export accepts sections with a stable ID, parent ID, title, text, admission status and versioned sources. `composeAnswer(parts, isCurrent)` checks delivery and source versions and reports missing or conflicting branches in `issues`. `renderAnswer(result)` renders plain text. These checks establish source identity and delivery only. A model can still misunderstand the source.

```sh
node cli.mjs --cwd ../project "Explain the entry points"
node cli.mjs --cwd ../project --resume SESSION_ID "Recheck your findings"
node cli.mjs --cwd ../project --edit src/price.js --check "node test/price.js" "Fix the rounding failure"
node cli.mjs --cwd ../project --apply RUN_ID
node cli.mjs --cwd ../project --undo RUN_ID
```

- The default tool set reads local files, lists filenames, searches the workspace, opens investigations and queries the board. Use `--single` for simple fixes to disable peer tools entirely. Supply `--parallel 1` to serialize provider streams or `--calls 12` to change the shared per-invocation request budget. Defaults are 2 and 16. Request counts include auxiliary streams intercepted by DSH. Provider-side billing may differ. The final two requests are reserved for the root session. A failed request consumes budget.
- `--edit` accepts an existing tracked path relative to the Git repository root, repeatable. Pair it with a trusted foreground shell command. Windows uses PowerShell and Unix uses Bash. Ensure failures set the process exit status. DSH runs it on the baseline and again after edits, with up to two correction rounds. A sandbox refusal, timeout or missing exit status blocks delivery. The model cannot select its own shell command.
- The candidate includes the current contents of regular tracked files up to 8 MiB each. The copy excludes `.env`, `.env.*`, Git metadata and untracked files, including most installed dependencies. Linked files and submodules are unsupported. Use a self-contained project or preinstalled tools. Treat candidate code, test commands and the local DSH installation as trusted. The copy protects the original from normal edits. It is insufficient for running hostile code.
- Inspect the diff, test command, baseline result and candidate result. `--json` prints a single result with the patch path and session and run identifiers. Only a matching patch and tracked snapshot can be applied. Applying uses Git without staging. A later undo checks the matching applied snapshot. If interrupted after an operation starts, inspect the workspace manually. A pending action is never automatically replayed. Avoid concurrent external writers during either command.
- State lives in `~/.rereact/native` or `REREACT_HOME` outside the target. Keep this directory private. It contains plaintext DSH sessions, observations, reports, commands, copies and patches. No automatic retention policy is enabled. Keep the run directory until review and undo are complete. Read-only resume retains DSH history, starts a new budget and requires the same directory. References and peer work are run-local. Start a fresh candidate after an interrupted edit.

## Web workspace

Open **Independent review** from the composer for a reviewed run. The dialog targets the directory passed to the launcher. Selecting a different DSH chat leaves that target unchanged. The dialog has its own history and budget. Close it to return to the same conversation and chat draft. Closing leaves an active review running. Use **Cancel** to stop it.

```sh
node cli.mjs --web --cwd ../project --env /path/to/private.env
node cli.mjs --web --cwd ../project --edit src/price.js --check "node test/price.js"
```

1. Choose a suggested task or write your own. Check **Review model** and adjust the call limit, concurrent streams and single-session option under **Execution settings**. The launcher sets the maximums. Submit with **Run** or Ctrl/Command + Enter.
2. Watch the request count, token usage, parallel streams and delivery counts. Expand an investigation to see its summary, paths and file versions. These observations may be incomplete.
3. **Cancel** stops the headless process. **Resume** starts another turn on a completed read-only session. The history selector shows the last 50 runs in this workspace. Each new run has its own budget.
4. To propose changes, start with approved paths and a check, then enable **Edit private copy**. Inspect the baseline, final check and exact diff. **Apply** and **Undo** each require confirmation. A check identifier is the first 12 hexadecimal characters of the command's SHA-256 digest. Patches over 512 KiB require terminal review.

The host binds to IPv4 loopback and authenticates the owner. Keep the DSH login URL private. Use `--no-open` for manual launch and `--port N` for a fixed port. Close the server with Ctrl+C. Run one server per workspace and state directory. This release targets one trusted operator with one active ReReAct job. It provides no shared network service or multi-user isolation. Keep secrets out of tasks, files, logs and shell arguments.

## Use the plugin separately

Generate the overlay locally, using the same installation on the same machine. The absolute plugin path must remain valid. Use DSH 0.3.0-rc.4 headless with a dedicated profile. The first example loads the standard loop extension. The second generates the read-only review overlay.

```sh
node cli.mjs --agent --print-patch > coding.yml
dsh headless --patch coding.yml --permission-mode workspace-write --approval-policy ask "Fix the parser"
node cli.mjs --print-patch > rereact.yml
dsh headless --patch rereact.yml --permission-mode read-only --approval-policy ask "Review the parser"
```

On Windows PowerShell 5.1, write the overlay as UTF-8 with `node cli.mjs --print-patch | Set-Content -Encoding utf8 rereact.yml`. Omit the patch to return to the stock host. The review overlay disables model-generated titles and discovery of local skills. It is scoped to one headless root per process. Use the CLI for isolated verification and reviewed application.

## Validate

`npm test` runs the policy, Web route and full-host tests against a local streaming fixture. The latter needs a working native sandbox and Git. Set `REREACT_BROWSER=chrome` to include the Chrome test. It exercises model selection in chat and review, investigations, session history, cancellation and patch review without live tokens.

Run `npm pack --ignore-scripts` here to create the standalone tarball. Test the installed CLI and Web surface from a fresh directory. The release channel is `next`. Packing never publishes to npm. The Python research harness has a separate entry point.
