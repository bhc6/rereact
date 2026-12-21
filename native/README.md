# ReReAct for DeepSeek Harness

ReReAct extends the coding loop in DeepSeek Harness 0.3.0-rc.4. Use the standard chat to explore a project, edit it, run commands, and follow up in the same session. The separate ReReAct sidebar offers read-only investigations and review of private copies. Only that review path stages edits outside the project.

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

Set `DEEPSEEK_API_KEY` for the default DSH route. For a compatible chat-completions endpoint supporting streaming and tool calls, supply `REREACT_BASE_URL` and `REREACT_API_KEY` with `--model ID`. The Qwen token-plan pair `QWEN_TOKEN_PLAN_BASE_URL` and `QWEN_TOKEN_PLAN_API_KEY` also works. `--env FILE` reads these variables from a trusted file. Choose a provider permitted to see the task, workspace content, check output and session history. One custom route is configured with a 65,536 token context and a 4,096 token output limit. Check your endpoint's capacity.

For a local GGUF model, install a trusted node-llama-cpp runtime beside the model and use the loop through the same DSH launcher.

    node cli.mjs --cwd ../project --gguf ../local-llm/Qwen3-0.6B-Q8_0.gguf \
      --runtime ../local-llm --agent "Inspect this project"
    node cli.mjs --cwd ../project --gguf ../local-llm/Qwen3-0.6B-Q8_0.gguf \
      --runtime ../local-llm --agent --strategy native "Fix the failing tests"

Local auto and atomic sessions enable the grounded action menu by default. It keeps ordinary questions direct, constrains paths to observed files, and can recursively focus one native tool at a time. The --guided flag makes that choice explicit. Native is the unmodified DSH model loop. Local inference is one GPU sequence with a bounded queue. Requests stay on IPv4 loopback and use a generated bearer token. The local result report never upgrades an edit or a command into a claim of correctness.

## Standard coding

Start without a task to open DSH Web. In a fresh profile the launcher seeds the first workspace from the current directory or `--cwd`. Existing DSH workspaces and sessions retain their settings. Check the project, model and access mode in the composer before sending. The standard chat and `--agent` can **edit the real workspace**. Run them only in trusted projects. A stop cancels further work and leaves any completed edits in place.

```sh
node cli.mjs --cwd ../project --agent --permission-mode read-only "Explain the entry points"
node cli.mjs --cwd ../project --agent --strategy atomic --json "Find the failing test and fix the bug"
node cli.mjs --cwd ../project --agent --resume SESSION_ID "Check for regressions"
node cli.mjs --cwd ../project --web --strategy native
```

- `auto` keeps ordinary batches. The model can call `rereact_split` with ordered goals and tool names. Each next action can expand recursively. A completed branch returns to its siblings. A failed action discards dependent steps. Two consecutive failed calls or three repeated identical results can focus one diagnostic step, at most twice per turn. No diagnostic executes without a model call.
- `atomic` allows one direct tool call per model step, even outside a plan. A shell command or composite tool can still do multiple things. `native` omits the extension from standard chat and the headless loop. The Web review panel stays available.
- The planning tool accepts up to eight steps at once, six levels, and 48 planned actions per turn. Empty steps clear a plan. These bounds apply to planning. Normal coding relies on DSH limits. DSH retains approval decisions and sandboxing. A successful tool response does not establish correctness.
- Grounded local mode accepts complete file snapshots only after a successful read. It rejects stale or unchanged replacements, refuses to invent paths, and reports failed commands and incomplete output. This improves tool discipline for small models but does not guarantee a correct patch.
- Headless defaults to `workspace-write` and `ask`. Operations requiring an unavailable approval channel may fail. Use Web for interactive approval. With `--agent --json`, stdout is DSH JSON Lines, including a final event with a session ID. Resume within the same interface, directory and state home. Only the conversation persists across turns. In-memory plans expire on turn end or cancellation.

## Reviewed runs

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

Open **ReReAct** in the DSH sidebar for a reviewed run. The same workspace is available in a conversation's session panel. Both views target the directory passed to the launcher. Selecting a different DSH chat leaves that target unchanged. The panel's budget and read-only setting apply only to its own jobs.

```sh
node cli.mjs --web --cwd ../project --env /path/to/private.env --model MODEL_ID
node cli.mjs --web --cwd ../project --edit src/price.js --check "node test/price.js"
```

1. Choose a suggested task or write your own. Adjust the call limit, concurrent streams and single-session option under **Execution settings**. The launcher sets the maximums. Submit with **Run** or Ctrl/Command + Enter.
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

`npm test` runs the policy, Web route and full-host tests against a local streaming fixture. The latter needs a working native sandbox and Git. Set `REREACT_BROWSER=chrome` to include the Chrome test. It exercises the DSH sidebar, investigations, session history, cancellation and patch review without live tokens.

Run `npm pack --ignore-scripts` here to create the standalone tarball. Test the installed CLI and Web surface from a fresh directory. The release channel is `next`. Packing never publishes to npm. The Python research harness has a separate entry point.
