# ReReAct for DeepSeek Harness

ReReAct extends the coding loop in DeepSeek Harness 0.3.0-rc.4. Use the standard chat to explore a project, edit it, run commands, and follow up in the same session. The optional **Independent review** dialog offers read-only investigations and review of private copies. Only that review path stages edits outside the project.

## Install and use

Use Git, Chrome or another current browser, and Node 24.22.3 or a compatible release listed in `package.json`. To install from a locally packed release candidate in an empty directory, run the following commands with the actual path to the tarball.

```sh
npm install --ignore-scripts /path/to/rereact-dsh-native-0.2.0-rc.3.tgz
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

### Long local sessions

The standard chat and `--agent` have no ReReAct cap on total requests, edits or plans. A check may lead to further actions. Repeated identical results across three cycles of up to eight actions, or the same failed check three times, stop the guided loop with an incomplete report. A new instruction can restart work. Approval refusals end the attempted operation. Completed writes remain in place.

Local inference uses a 32,768-token window, one GPU sequence, a queue of up to eight active and waiting requests, and a 120-second timeout per request. The loopback endpoint uses a generated bearer token. If the rendered history exceeds the window, the backend reports context overflow to DSH.

The automatic model builds a temporary inference view. It brings the user request after trailing host reminders on local turns and narrows local tool schemas for simple directory listings and text reads. Three consecutive identical single calls with identical results trigger a tool-free assessment. Three failures of the same call in a recent run of failures also trigger it, even when error messages differ. A new user instruction resets that check. These heuristics can miss intent. Check the actual tool results.

By default, `rereact` keeps long user messages and tool results as supplied by the host. Length alone never triggers excerpts. The local directory hint also keeps the full listing returned by the tool. A request that exceeds the physical window can still fail. Split the input at known boundaries or read the file in smaller ranges.

Use `--select-evidence` with Web, `--agent` or `--serve` to opt into **lossy excerpts** for `rereact`. Selection can miss the only answer, especially when the wording differs from the question or other records repeat its keywords. A gap marker flags omissions. Checking the source offsets only verifies the text that survived. Keep selection off when completeness matters. It is independent of tool planning, repeated-call detection and output continuation.

When enabled, selection considers the current request and its tool results above 16,000 combined characters locally or 24,000 online. The runtime processes up to 16 groups with at most two concurrent online calls or one local call. Selectors receive the goal, policy and numbered records without tools or depth. The merge restores source order. Requests beyond the grouping limit use ordinary inference. DSH stores the original messages.

DSH retains the session and owns automatic compaction and `/compact`. The launcher assigns a 4,096-token headroom to its 32K and 64K gateway routes so compaction has a usable threshold. Checkpoints summarize history and can lose details. Re-read evidence before editing. A summary cannot authorize a tool call. The independent review dialog has separate budgets.

## Use a local model from another client

Set `REREACT_SERVE_KEY` to a private random bearer token of at least 16 printable ASCII characters. Keep it outside the workspace. Start the loopback server in a separate terminal.

```sh
node cli.mjs --serve --port 18850 --gguf ../local-llm/Qwen3-0.6B-Q8_0.gguf --runtime ../local-llm
```

Use `http://127.0.0.1:18850/v1` as the base URL. Authenticated clients can call `GET /models` and `POST /chat/completions`. The server supports JSON or buffered SSE, text, and one completion at temperature zero. It does not implement the Responses API, image inputs, token-by-token streaming, or arbitrary sampling controls. Each process loads a model and one GPU sequence. For a small GPU, point DSH and other clients at this single process instead of also starting DSH with `--gguf`.

- `rereact` accepts ordinary messages and functions. Long inputs stay intact unless the server operator enables `--select-evidence`. It can continue truncated text up to four calls and 3,072 output tokens in total, subject to the client's limit. Continuations have no tools. A repeated or incomplete continuation returns `length`. The endpoint cannot install a scheduler or grant host permissions.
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

- `auto` keeps ordinary batches. A `rereact_split` call starts a plan of ordered goals and tool names. Each next action can expand recursively. A completed branch returns to its siblings. A failed action discards dependent steps. The model may finish early. The tree records unfinished steps.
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
