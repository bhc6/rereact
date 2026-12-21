# ReReAct for DeepSeek Harness

ReReAct runs in DeepSeek Harness 0.3.0-rc.4. Open the Web workspace from the DSH sidebar or run a task in the terminal. Both use the same scheduler, DSH model loop, session store and permissions. Investigators share a request budget and the native Team board. Proposed edits stay on a private copy until you review and apply them.

## Install and use

Use Git, Chrome or another current browser, and Node 24.22.3 or a compatible release listed in `package.json`. To install from a locally packed release candidate in an empty directory, run the following commands with the actual path to the tarball.

```sh
npm install --ignore-scripts /path/to/rereact-dsh-native-0.2.0-rc.1.tgz
npx --no-install rereact-dsh --help
npx --no-install rereact-dsh --web --cwd /path/to/project
```

From a source checkout, install the locked dependencies.

```sh
cd native
npm ci --ignore-scripts
node cli.mjs --help
node cli.mjs --cwd ../project --web
node cli.mjs --cwd ../project "Explain the entry points"
```

Set `DEEPSEEK_API_KEY` for the default DSH route. For a compatible chat-completions endpoint supporting streaming and tool calls, supply `REREACT_BASE_URL` and `REREACT_API_KEY` with `--model ID`. The Qwen token-plan pair `QWEN_TOKEN_PLAN_BASE_URL` and `QWEN_TOKEN_PLAN_API_KEY` also works. `--env FILE` reads these variables from a trusted file. Choose a provider permitted to see the task, workspace content, check output and session history. One custom route is configured with a 65,536 token context and a 4,096 token output limit. Check your endpoint's capacity.

```sh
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

Open **ReReAct** in the DSH sidebar. The same workspace is available in a conversation's session panel. Both views target the directory passed to the launcher. Selecting a different DSH chat leaves that target unchanged. The standard DSH composer retains its own tools and permissions. Use the ReReAct task field for scheduled jobs.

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

Generate the overlay locally, using the same installation on the same machine. The absolute plugin path must remain valid. Use DSH 0.3.0-rc.4 headless with a dedicated profile and read-only permissions.

```sh
node cli.mjs --print-patch > rereact.yml
dsh headless --patch rereact.yml --permission-mode read-only --approval-policy ask "Review the parser"
```

On Windows PowerShell 5.1, write the overlay as UTF-8 with `node cli.mjs --print-patch | Set-Content -Encoding utf8 rereact.yml`. Omit the patch to return to the stock host. The overlay disables model-generated titles and discovery of local skills. It is scoped to one headless root per process. Use the CLI for isolated verification and reviewed application.

## Validate

`npm test` runs the policy, Web route and full-host tests against a local streaming fixture. The latter needs a working native sandbox and Git. Set `REREACT_BROWSER=chrome` to include the Chrome test. It exercises the DSH sidebar, investigations, session history, cancellation and patch review without live tokens.

Run `npm pack --ignore-scripts` here to create the standalone tarball. Test the installed CLI and Web surface from a fresh directory. The release channel is `next`. Packing never publishes to npm. The Python research harness has a separate entry point.
