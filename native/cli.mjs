#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, parseEnv } from 'node:util'
import { digest, integer, save } from './policy.mjs'
import { agentProfile, dsh, execute, profile, settings, setup, stop } from './run.mjs'
import { modelKeys, modelPlan, planModels } from './models.mjs'
import { transfer } from './workspace.mjs'

const help = [
  'rereact-dsh [--web] [--cwd DIR] [--no-open] [--port N]   open DSH with ReReAct in the standard chat',
  'rereact-dsh --agent [--strategy auto|atomic|native] [--permission-mode read-only|workspace-write] "task"',
  '  --agent                   standard DSH tools and approvals, direct workspace edits by default',
  '  --strategy                auto focuses on demand, atomic takes one action per step, native uses stock DSH',
  '  --gguf FILE --runtime DIR  local GPU model and trusted node-llama-cpp installation for Web or --agent',
  '  --guided                  experimental small-file assistance for a local model in auto or atomic mode',
  '  --resume SESSION --json   continue a DSH session or stream DSH events with --agent',
  '  --env FILE                load trusted provider settings for the DSH model picker',
  '  --model ID                select a model without hiding other configured models',
  'Reviewed runs: rereact-dsh [--cwd DIR] [--calls 16] [--parallel 2] [--json] "task"',
  '  --resume SESSION           continue a read-only DSH session in this directory',
  '  --print-patch              print the read-only DSH headless profile overlay',
  '  --single                   disable investigations for a single-session baseline',
  '  --edit PATH --check CMD    work on a private copy of tracked files, repeat --edit as needed',
  '  --apply RUN                apply a reviewed, verified patch',
  '  --undo RUN                 revert a matching applied patch',
  'Reviewed runs default to read-only. Standard chat follows DSH permissions independently.',
].join('\n')

async function launch(root, home, values, env, signal, task) {
  signal.throwIfAborted()
  setup(root, home)
  const kind = values.web ? 'web' : 'headless'
  const file = join(home, kind + '-' + randomUUID() + '.yml')
  if (values.web && !values.gguf) values.available = await planModels(env, signal)
  const plan = modelPlan(values, env)
  const patch = agentProfile(values, env, plan)
  const args = [dsh, kind, '--patch', file]
  if (values.web) {
    const port = values.port === undefined ? 0 : integer(values.port, 0, 65535)
    const guided = Boolean(values.guided || (values.gguf && (values.strategy ?? 'auto') !== 'native'))
    const initial = patch.findIndex(row => row.id === 'agent-default-model')
    if (initial >= 0) patch.splice(initial, 1)
    const config = { ...settings(values), root, home, plan, strategy: values.strategy ?? 'auto',
      chooseDefault: Boolean(values.model || env.REREACT_DEFAULT_MODEL?.trim() || env.REREACT_DEFAULT_PROVIDER?.trim()),
      local: Boolean(values.gguf), guided }
    const name = fileURLToPath(new URL('./web.mjs', import.meta.url))
    patch.push({ insert: [{ id: 'rereact-panel', name, config }] })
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
  signal.addEventListener('abort', () => stop(child), { once: true })
  const code = await new Promise((resolveExit, reject) => {
    child.once('error', reject)
    child.once('close', resolveExit)
  }).finally(() => unlinkSync(file))
  if (code !== 0 || signal.aborted) process.exitCode = signal.aborted ? 130 : code ?? 1
}

async function main() {
  const string = { type: 'string' }
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    cwd: string, env: string, model: string, calls: string, parallel: string, resume: string,
    check: string, edit: { ...string, multiple: true }, apply: string, undo: string,
    single: { type: 'boolean' }, json: { type: 'boolean' },
    agent: { type: 'boolean' }, strategy: string, 'permission-mode': string, gguf: string, runtime: string,
    guided: { type: 'boolean' },
    web: { type: 'boolean' }, port: string, 'no-open': { type: 'boolean' },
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
  if (!positionals.length && !values['print-patch'] && !values.agent &&
      !values.resume && !writing && values.check === undefined && !values.json) values.web = true
  if (!values.agent && values['permission-mode'] !== undefined) throw Error(help)
  if (!values.agent && !values.web && values.strategy !== undefined) throw Error(help)
  if (!values.web && (values.port !== undefined || values['no-open'])) throw Error(help)
  if (values.agent) {
    if (values.web || writing || values.check !== undefined || values.single || values.calls !== undefined ||
        values.parallel !== undefined || (values['print-patch'] ? (task || values.resume || values.json) : !task))
      throw Error(help)
  } else if (values.web) {
    if (task || values.resume || values.json || values['print-patch'] || writing !== Boolean(values.check?.trim()))
      throw Error(help)
  } else if (values['print-patch']) {
    if (task || writing || values.resume || values.check) throw Error(help)
  } else if (!task || writing !== Boolean(values.check?.trim()) || (writing && values.resume)) throw Error(help)
  if (values.resume && !/^session-[a-f0-9-]{36}$/.test(values.resume)) throw Error('Invalid session ID')
  if (values.guided && (!values.gguf || values.strategy === 'native')) throw Error(help)
  if (values.gguf !== undefined || values.runtime !== undefined) {
    if (!values.gguf || !values.runtime || (!values.agent && !values.web) ||
        values.env || values.model || values['print-patch']) throw Error(help)
    values.model = basename(values.gguf).replace(/\.gguf$/i, '').replace(/[^a-zA-Z0-9_.-]/g, '-') || 'local'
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
  if (values.gguf) {
    const { localChat, localServer } = await import('./local.mjs')
    const engine = await localChat(realpathSync.native(values.runtime), realpathSync.native(values.gguf),
      { ground: Boolean(values.guided || (values.strategy ?? 'auto') !== 'native'),
        readOnly: values['permission-mode'] === 'read-only' })
    let server
    try {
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
  if (changes) process.stdout.write(changes)
  console.error(result.status, result.session, result.calls, 'calls,', result.tokens, 'reported tokens')
}

main().catch(error => {
  console.error('rereact-dsh:', error.message)
  process.exitCode = 1
})
