#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, parseEnv } from 'node:util'
import { digest, integer, save } from './policy.mjs'
import { learnPolicy } from './continuation.mjs'
import { agentProfile, dsh, execute, profile, settings, setup, stop } from './run.mjs'
import { agentModels, modelKeys, planModels } from './models.mjs'
import { transfer } from './workspace.mjs'
import { renderAnswer } from './compose.mjs'

const help = [
  'rereact-dsh [--web] [--cwd DIR] [--no-open] [--port N]   open DSH with ReReAct in the standard chat',
  'rereact-dsh --agent [--strategy auto|atomic|native] [--permission-mode read-only|workspace-write] "task"',
  '  --agent                   standard DSH tools and approvals, direct workspace edits by default',
  '  --strategy                auto focuses on demand, atomic takes one action per step, native uses stock DSH',
  '  --compare-port N          also start stock DSH on a separate Web port with the same backing model',
  '  --gguf FILE --runtime DIR  local GPU model and trusted node-llama-cpp installation for Web or --agent',
  '  --serve [--port N]        serve the general runtime on loopback with REREACT_SERVE_KEY',
  '  --upstream-bytes N        optional byte budget for upstream requests before recursive reduction',
  '  --guided                  experimental small-file assistance for a local model in auto or atomic mode',
  '  --repository-repair       experimental Python repository repair for local rereact with pytest',
  '  --zero-domain             local rereact with model-directed reasoning and host tools only',
  '  --live-nodes              allow private follow-up conversations inside rereact',
  '  --node-calls N            shared inference allowance per dialogue (default 32)',
  '  --no-recursion            disable decision splits and recovery branches in zero-domain mode',
  '  --check-search MODE      opt into verified edit search (source, independent, dialogue, mentor, adaptive, contract, function, behavior, recursive or synthesis)',
  '  --check-rounds N         bounded number of verified edit-search rounds (default 4)',
  '  --experience FILE         trusted offline recovery outcomes for zero-domain mode',
  '  --upstream MODEL          serve rereact over REREACT_BASE_URL and REREACT_API_KEY',
  '  --resume SESSION --json   continue a DSH session or stream DSH events with --agent',
  '  --env FILE                load trusted provider settings for the DSH model picker',
  '  --model ID                rereact selects the automatic runtime over the configured default model',
  '  --select-evidence         opt into lossy excerpts of long prompts and tool results for rereact',
  'Reviewed runs: rereact-dsh [--cwd DIR] [--calls 16] [--parallel 2] [--json] "task"',
  '  --resume SESSION           continue a read-only DSH session in this directory',
  '  --print-patch              print the read-only DSH headless profile overlay',
  '  --single                   disable investigations for a single-session baseline',
  '  --compose                  include full source-linked sections in a read-only review',
  '  --edit PATH --check CMD    work on a private copy of tracked files, repeat --edit as needed',
  '  --apply RUN                apply a reviewed, verified patch',
  '  --undo RUN                 revert a matching applied patch',
  'Reviewed runs default to read-only. Standard chat follows DSH permissions independently.',
].join('\n')

async function launch(root, home, values, env, signal, task) {
  signal.throwIfAborted()
  if (values.web && !values.gguf) values.available = await planModels(env, signal)
  const plan = agentModels(values, env)
  if (values['compare-port']) {
    if (!plan.backing) throw Error('Configure a backing model for comparison')
    const comparison = { ...values, paired: true, strategy: 'native', port: values['compare-port'], model: plan.backing.model }
    delete comparison['compare-port']
    const pair = new AbortController()
    const shared = AbortSignal.any([pair.signal, signal])
    const baseline = agentModels(comparison, env)
    const hosts = [start(root, home, values, env, shared, task, { ...plan, selection: plan.alias }),
      start(root, home, comparison, env, shared, task, baseline)]
    try {
      await Promise.race(hosts)
    } finally {
      pair.abort()
      await Promise.allSettled(hosts)
    }
    return
  }
  return start(root, home, values, env, signal, task, plan)
}

async function start(root, home, values, env, signal, task, plan) {
  signal.throwIfAborted()
  const native = values.strategy === 'native'
  if (native) home = join(home, 'native')
  setup(root, home)
  const kind = values.web ? 'web' : 'headless'
  const file = join(home, kind + '-' + randomUUID() + '.yml')
  const patch = agentProfile(values, env, plan)
  const args = [dsh, kind, '--patch', file]
  if (values.web) {
    const port = values.port === undefined ? 0 : integer(values.port, 0, 65535)
    const initial = patch.findIndex(row => row.id === 'agent-default-model')
    if (initial >= 0) patch.splice(initial, 1)
    const config = { ...settings(values), root, home, plan, strategy: values.strategy ?? 'auto',
      chooseDefault: Boolean(values.model || values['compare-port'] || env.REREACT_DEFAULT_MODEL?.trim() || env.REREACT_DEFAULT_PROVIDER?.trim()),
      local: Boolean(values.gguf), guided: Boolean(values.guided) }
    const name = fileURLToPath(new URL(native ? './host/bootstrap.mjs' : './web.mjs', import.meta.url))
    patch.push({ insert: [{ id: native ? 'dsh-workspace-defaults' : 'rereact-panel', name, config }] })
    args.push('--host', '127.0.0.1', '--port', String(port))
    if (values['no-open']) args.push('--no-open')
  } else {
    const permission = values['permission-mode'] ?? 'workspace-write'
    if (!['read-only', 'workspace-write'].includes(permission)) throw Error(help)
    args.push('--permission-mode', permission, '--approval-policy', 'ask')
    if (values.json) args.push('--json')
    if (values.resume) args.push('--session-id', values.resume)
    args.push('-')
  }
  save(file, patch)
  const child = spawn(process.execPath, args, {
    cwd: root, windowsHide: true, stdio: values.web ? 'inherit' : ['pipe', 'inherit', 'inherit'],
    env: { ...env, DSH_HOME: join(home, kind + '-' + digest(root).slice(0, 20)), DSH_TELEMETRY_DISABLED: '1' },
  })
  if (child.stdin) {
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') stop(child) })
    child.stdin.end(task)
  }
  const cancel = () => stop(child)
  signal.addEventListener('abort', cancel, { once: true })
  const code = await new Promise((resolveExit, reject) => {
    child.once('error', reject)
    child.once('close', resolveExit)
  }).finally(() => {
    signal.removeEventListener('abort', cancel)
    unlinkSync(file)
  })
  if (!signal.aborted && code !== 0) process.exitCode = code ?? 1
  else if (signal.aborted && !values['compare-port'] && !values.paired && !process.exitCode) process.exitCode = 130
}

async function main() {
  const string = { type: 'string' }
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    cwd: string, env: string, model: string, calls: string, parallel: string, resume: string,
    check: string, edit: { ...string, multiple: true }, apply: string, undo: string,
    single: { type: 'boolean' }, json: { type: 'boolean' }, compose: { type: 'boolean' },
    agent: { type: 'boolean' }, strategy: string, 'permission-mode': string, gguf: string, runtime: string,
    guided: { type: 'boolean' }, serve: { type: 'boolean' }, 'select-evidence': { type: 'boolean' },
    'repository-repair': { type: 'boolean' },
    'zero-domain': { type: 'boolean' },
    'live-nodes': { type: 'boolean' }, 'node-calls': string,
    'no-recursion': { type: 'boolean' }, experience: string,
    'check-search': string, 'check-rounds': string,
    upstream: string, 'upstream-bytes': string,
    web: { type: 'boolean' }, port: string, 'compare-port': string, 'no-open': { type: 'boolean' },
    'print-patch': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } })
  if (values.help) return console.log(help)
  const [major, minor, patch] = process.versions.node.split('.').map(Number)
  if (!(major > 26 || (major === 26 && (minor > 13 || (minor === 13 && patch >= 1)))
    || (major === 24 && (minor > 22 || (minor === 22 && patch >= 3)))))
    throw Error('This DSH release requires Node ^24.22.3 or >=26.13.1')
  const root = realpathSync.native(resolve(values.cwd ?? '.'))
  const stateRoot = resolve(process.env.REREACT_HOME ?? join(homedir(), '.rereact', 'native'))
  const home = values.gguf ? join(stateRoot, 'local') : stateRoot
  const operation = values.apply ?? values.undo
  if (operation !== undefined) {
    if (!/^[0-9a-f-]{36}$/.test(operation) || positionals.length ||
      Object.keys(values).some(key => !['cwd', values.apply ? 'apply' : 'undo'].includes(key))) throw Error(help)
    transfer(root, join(home, operation), Boolean(values.undo))
    return console.log(values.undo ? 'Reverted' : 'Applied', operation)
  }
  const editable = values.edit ?? []
  const writing = editable.length > 0
  const task = positionals.join(' ').trim()
  if (values['upstream-bytes'] !== undefined) {
    if (!values.upstream) throw Error(help)
    values['upstream-bytes'] = integer(values['upstream-bytes'], 0, 4194304)
    if (values['upstream-bytes'] < 8192) throw Error(help)
  }
  if (values['check-search'] !== undefined) {
    const modes = new Set(['source', 'independent', 'dialogue', 'mentor', 'adaptive', 'contract', 'function', 'behavior', 'recursive', 'synthesis'])
    if (!modes.has(values['check-search'])) throw Error(help)
    if (values['check-search'] !== 'synthesis') values['check-rounds'] = integer(values['check-rounds'] ?? '4', 1, 8)
    else if (values['check-rounds'] !== undefined) throw Error('--check-rounds does not apply to synthesis')
  } else if (values['check-rounds'] !== undefined) throw Error(help)
  if (values['node-calls'] !== undefined && !values['live-nodes']) throw Error(help)
  if (values['live-nodes']) {
    if (values['no-recursion'] || values['check-search'] || values.experience) throw Error(help)
    values['zero-domain'] = true
  }
  if (values.upstream !== undefined) {
    if (!values.upstream.trim() || !values.serve || values.gguf || values.runtime || values['select-evidence'])
      throw Error(help)
    values['zero-domain'] = true
  }
  if (values.serve) {
    if (!values['select-evidence']) values['zero-domain'] = true
    if (positionals.length || !(values.gguf || values.upstream) || Object.keys(values).some(key =>
      !['serve', 'port', 'gguf', 'runtime', 'select-evidence', 'zero-domain', 'no-recursion', 'experience',
        'upstream', 'upstream-bytes', 'check-search', 'check-rounds', 'live-nodes', 'node-calls'].includes(key))) throw Error(help)
    if (!/^[!-~]{16,}$/.test(process.env.REREACT_SERVE_KEY ?? ''))
      throw Error('Set a private REREACT_SERVE_KEY of at least 16 characters')
    values.port = integer(values.port, 18850, 65535)
  }
  if (!positionals.length && !values.serve && !values['print-patch'] && !values.agent &&
      !values.resume && !writing && values.check === undefined && !values.json) values.web = true
  if (!values.agent && values['permission-mode'] !== undefined) throw Error(help)
  if (!values.agent && !values.web && values.strategy !== undefined) throw Error(help)
  if (!values.web && !values.serve && (values.port !== undefined || values['no-open'])) throw Error(help)
  if (values.agent) {
    if (values.web || writing || values.check !== undefined || values.single || values.calls !== undefined ||
        values.parallel !== undefined || (values['print-patch'] ? (task || values.resume || values.json) : !task))
      throw Error(help)
  } else if (values.web) {
    if (task || values.resume || values.json || values['print-patch'] || writing !== Boolean(values.check?.trim()))
      throw Error(help)
  } else if (values['print-patch']) {
    if (task || writing || values.resume || values.check) throw Error(help)
  } else if (!values.serve && (!task || writing !== Boolean(values.check?.trim()) || (writing && values.resume))) throw Error(help)
  if (values.resume && !/^session-[a-f0-9-]{36}$/.test(values.resume)) throw Error('Invalid session ID')
  if (values.guided && (!values.gguf || values.strategy === 'native')) throw Error(help)
  if ((values['no-recursion'] || values.experience) && !values['zero-domain'] ||
      values['no-recursion'] && values.experience) throw Error(help)
  if (values['check-search'] !== undefined && values['no-recursion']) throw Error(
    '--check-search cannot be combined with --no-recursion')
  if (values['check-search'] !== undefined && !values['zero-domain'] && !values.upstream) throw Error(
    '--check-search requires --zero-domain or --upstream')
  if (values['zero-domain'] && (!(values.gguf || values.upstream) || values.guided || values['repository-repair'] ||
      values['select-evidence'] || (values.strategy ?? 'auto') !== 'auto')) throw Error(help)
  if (values['repository-repair'] && (!values.gguf || values.guided || values.serve ||
      (values.strategy ?? 'auto') !== 'auto' || values['permission-mode'] === 'read-only' ||
      !(values.agent || values.web))) throw Error(help)
  if (values['select-evidence'] && (values.guided || (values.strategy ?? 'auto') !== 'auto' ||
      !(values.web || values.agent || values.serve)))
    throw Error('--select-evidence requires the automatic rereact model in Web, --agent or --serve')
  if (values.web && values.strategy === 'native' && (writing || values.check || values.calls || values.parallel || values.single))
    throw Error('Native Web has no independent review panel')
  if (values['compare-port'] !== undefined) {
    const port = integer(values['compare-port'], 0, 65535)
    if (!values.web || values.guided || (values.strategy ?? 'auto') !== 'auto' || !port || port === Number(values.port))
      throw Error('Choose a separate comparison port for automatic Web mode')
  }
  if (values.compose && (values.agent || values.web || writing || values.single || values['print-patch'])) throw Error(help)
  if (values.gguf !== undefined || values.runtime !== undefined) {
    if (!values.gguf || !values.runtime || (!values.agent && !values.web && !values.serve) ||
        values.env || (values.model && values.model !== 'rereact') || values['print-patch']) throw Error(help)
    values.localId = basename(values.gguf).replace(/\.gguf$/i, '').replace(/[^a-zA-Z0-9_.-]/g, '-') || 'local'
  }
  const env = { ...process.env }
  if (values.env) {
    const parsed = parseEnv(readFileSync(values.env, 'utf8'))
    for (const key of modelKeys) if (parsed[key]?.trim()) env[key] = parsed[key].trim()
  }
  if (values['print-patch']) return console.log(JSON.stringify(values.agent
    ? agentProfile(values, env) : profile(settings(values), values.model, env), null, 2))
  const control = new AbortController()
  const cancel = () => control.abort()
  process.once('SIGINT', cancel)
  process.once('SIGTERM', cancel)
  if (values.gguf || values.upstream) {
    const { localChat, localServer } = await import('./local.mjs')
    const common = { recursion: !values['no-recursion'],
      liveNodes: values['live-nodes'] && { calls: integer(values['node-calls'], 32, Number.MAX_SAFE_INTEGER) },
      policy: values.experience ? learnPolicy(JSON.parse(readFileSync(values.experience, 'utf8'))) : undefined,
      ...(values['check-search'] && { checkSearch: values['check-search'] === 'synthesis' ? 'synthesis' :
        { mode: values['check-search'], rounds: values['check-rounds'] } }) }
    const engine = values.upstream
      ? (await import('./upstream.mjs')).upstreamChat(env, values.upstream,
        { ...common, window: values['upstream-bytes'] })
      : await localChat(realpathSync.native(values.runtime), realpathSync.native(values.gguf),
        { ...common, ground: Boolean(values.guided), selectEvidence: values['select-evidence'],
          zeroDomain: Boolean(values['zero-domain']), readOnly: values['permission-mode'] === 'read-only' })
    let server
    try {
      if (values.serve) {
        server = await localServer(engine, { key: env.REREACT_SERVE_KEY, port: values.port })
        console.log('ReReAct listening at', server.env.REREACT_BASE_URL, 'with',
          engine.models?.join(', ') ?? 'rereact, rereact-local and rereact-sections')
        if (!control.signal.aborted)
          await new Promise(resolve => control.signal.addEventListener('abort', resolve, { once: true }))
        return
      }
      server = await localServer(engine)
      return await launch(root, home, values, { ...env, ...server.env }, control.signal, task)
    } finally {
      await server?.close()
      await engine.close()
    }
  }
  if (values.web || values.agent) return launch(root, home, values, env, control.signal, task)
  const { result, changes } = await execute({
    root, home, task, values, env, signal: control.signal, onStart: id => console.error('ReReAct run', id),
  })
  if (values.json) return console.log(JSON.stringify(result))
  console.log(result.text)
  if (result.composition) console.log(renderAnswer(result.composition))
  if (changes) process.stdout.write(changes)
  console.error(result.status, result.session, result.calls, 'calls,', result.tokens, 'reported tokens')
}

main().catch(error => {
  console.error('rereact-dsh:', error.message)
  process.exitCode = 1
})
