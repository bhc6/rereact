#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { parseArgs, parseEnv } from 'node:util'
import { integer, save } from './policy.mjs'
import { prepare, finalize, transfer } from './workspace.mjs'

const help = [
  'rereact-dsh [--cwd DIR] [--calls 16] [--parallel 2] [--json] "task"',
  '  --env FILE --model ID      use REREACT_BASE_URL + REREACT_API_KEY or Qwen token plan',
  '  --resume SESSION           continue a read-only DSH session in this directory',
  '  --print-patch              print the read-only DSH headless profile overlay',
  '  --single                   disable investigations for a single-session baseline',
  '  --edit PATH --check CMD    work on a private copy of tracked files, repeat --edit as needed',
  '  --apply RUN                apply a reviewed, verified patch',
  '  --undo RUN                 revert a matching applied patch',
  'Without --edit, tools are read-only. DSH credentials are inherited unless a provider is specified.',
].join('\n')

function profile(settings, model, env) {
  const patch = ['session-title-llm', 'skill-filesystem'].map(id => ({ id, disabled: true }))
  if (model) {
    const url = new URL(env.REREACT_BASE_URL ?? env.QWEN_TOKEN_PLAN_BASE_URL)
    if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))))
      throw Error('Use an HTTPS endpoint or local HTTP server without inline credentials')
    const provider = 'rereact-gateway'
    const apiKeyEnv = env.REREACT_BASE_URL ? 'REREACT_API_KEY' : 'QWEN_TOKEN_PLAN_API_KEY'
    if (!env[apiKeyEnv]) throw Error('Missing ' + apiKeyEnv)
    patch.push({ id: 'llm-pi-ai', config: { providers: { [provider]: {
      apiKeyEnv, baseURL: url.href, api: 'openai-completions',
      models: [{ id: model, contextWindow: 65536, maxTokens: 4096 }],
      retryPolicy: { mode: 'normal', maxRetries: 0 },
    } } } }, { id: 'agent-default-model', config: { provider, model } })
  }
  patch.push({ insert: [{ id: 'rereact', name: fileURLToPath(new URL('./plugin.mjs', import.meta.url)), config: settings }] })
  return patch
}

async function run(cwd, env, file, task, resume, writing) {
  const bin = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh/lib/bin.js'))
  const args = [bin, 'headless', '--patch', file, '--json', '--permission-mode',
    writing ? 'workspace-write' : 'read-only', '--approval-policy', 'ask']
  if (resume) args.push('--session-id', resume)
  const child = spawn(process.execPath, [...args, '-'], { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] })
  let final
  const done = new Promise((resolveExit, reject) => {
    child.once('error', reject)
    child.once('close', code => resolveExit(code))
  })
  const cancel = () => child.kill('SIGTERM')
  process.once('SIGINT', cancel)
  process.once('SIGTERM', cancel)
  child.stdin.on('error', error => { if (error.code !== 'EPIPE') cancel() })
  child.stdin.end(task)
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      let event
      try { event = JSON.parse(line) } catch { continue }
      if (event.type === 'final') final = event
    }
    const code = await done
    if (code !== 0 || final?.reason?.kind !== 'completed') throw Error('DSH failed (' + code + ', ' + final?.reason?.kind + ')')
    return final
  } finally {
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
  }
}

async function main() {
  const string = { type: 'string' }
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    cwd: string, env: string, model: string, calls: string, parallel: string, resume: string,
    check: string, edit: { ...string, multiple: true }, apply: string, undo: string,
    single: { type: 'boolean' }, json: { type: 'boolean' },
    'print-patch': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } })
  if (values.help) return console.log(help)
  const [major, minor, patch] = process.versions.node.split('.').map(Number)
  if (!(major > 26 || (major === 26 && (minor > 13 || (minor === 13 && patch >= 1)))
    || (major === 24 && (minor > 22 || (minor === 22 && patch >= 3)))))
    throw Error('This DSH release requires Node ^24.22.3 or >=26.13.1')
  const root = realpathSync.native(resolve(values.cwd ?? '.'))
  const home = resolve(process.env.REREACT_HOME ?? join(homedir(), '.rereact', 'native'))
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
  if (values['print-patch']) {
    if (task || writing || values.resume || values.check || values.env) throw Error(help)
  } else if (!task || writing !== Boolean(values.check?.trim()) || (writing && values.resume)) throw Error(help)
  if (values.resume && !/^session-[a-f0-9-]{36}$/.test(values.resume)) throw Error('Invalid session ID')
  const id = randomUUID()
  const dir = join(home, id)
  const report = join(dir, 'report.json')
  const config = {
    calls: integer(values.calls, 16, 256), parallel: integer(values.parallel, 2, 8),
    editable, check: values.check, report: values['print-patch'] ? undefined : report,
    resume: Boolean(values.resume), single: Boolean(values.single),
  }
  const env = { ...process.env, DSH_HOME: join(home, 'profile'), DSH_TELEMETRY_DISABLED: '1',
    DSH_PERMISSION_MODE: writing ? 'workspace-write' : 'read-only' }
  if (values.env) {
    const parsed = parseEnv(readFileSync(values.env, 'utf8'))
    for (const key of ['REREACT_BASE_URL', 'REREACT_API_KEY', 'QWEN_TOKEN_PLAN_BASE_URL', 'QWEN_TOKEN_PLAN_API_KEY', 'DEEPSEEK_API_KEY'])
      if (parsed[key]) env[key] = parsed[key]
  }
  const overlay = profile(config, values.model, env)
  if (values['print-patch']) return console.log(JSON.stringify(overlay, null, 2))
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const path = relative(root, realpathSync.native(home))
  if (!isAbsolute(path) && path.split(sep)[0] !== '..') throw Error('Set REREACT_HOME outside the target workspace')
  mkdirSync(dir, { mode: 0o700 })
  const file = join(dir, 'overlay.yml')
  save(file, overlay)
  const plan = writing ? prepare(root, dir, editable) : undefined
  console.error('ReReAct run', id)
  const final = await run(writing ? join(dir, 'work') : root, env, file, task, values.resume, writing)
  const state = JSON.parse(readFileSync(report, 'utf8'))
  if (state.sessionId !== final.sessionId || !state.calls || state.rejected) throw Error('Incomplete run')
  const changes = writing ? finalize(dir, plan, state) : undefined
  const result = { run: id, session: final.sessionId, text: final.text, status: writing ? 'verified' : 'read-only',
    calls: state.calls, peak: state.peak, tokens: state.tokens, cached: state.cached, checks: state.checks,
    tasks: state.tasks.length, deliveries: state.deliveries, patch: changes && join(dir, 'changes.patch') }
  if (values.json) return console.log(JSON.stringify(result))
  console.log(final.text)
  if (changes) process.stdout.write(changes)
  console.error(result.status, result.session, result.calls, 'calls,', result.tokens, 'reported tokens')
}

main().catch(error => {
  console.error('rereact-dsh:', error.message)
  process.exitCode = 1
})
