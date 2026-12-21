import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { integer, save } from './policy.mjs'
import { prepare, finalize } from './workspace.mjs'

export const dsh = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh/lib/bin.js'))

export function stop(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    spawnSync(join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/pid', String(child.pid), '/t', '/f'],
      { windowsHide: true, stdio: 'ignore' })
  }
  child.kill('SIGTERM')
}

export function setup(root, home) {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const path = relative(root, realpathSync.native(home))
  if (!isAbsolute(path) && path.split(sep)[0] !== '..') throw Error('Set REREACT_HOME outside the target workspace')
}

function modelPatch(model, env, local = false) {
  const patch = []
  if (model) {
    const endpoint = env.REREACT_BASE_URL ?? env.QWEN_TOKEN_PLAN_BASE_URL
    if (!endpoint) throw Error('Set REREACT_BASE_URL or QWEN_TOKEN_PLAN_BASE_URL for --model')
    const url = new URL(endpoint)
    if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))))
      throw Error('Use an HTTPS endpoint or local HTTP server without inline credentials')
    const provider = 'rereact-gateway'
    const apiKeyEnv = env.REREACT_BASE_URL ? 'REREACT_API_KEY' : 'QWEN_TOKEN_PLAN_API_KEY'
    if (!env[apiKeyEnv]) throw Error('Missing ' + apiKeyEnv)
    patch.push({ id: 'llm-pi-ai', config: { providers: { [provider]: {
      apiKeyEnv, baseURL: url.href, api: 'openai-completions',
      models: [{ id: model, contextWindow: local ? 32768 : 65536, maxTokens: local ? 768 : 4096 }],
      retryPolicy: { mode: 'normal', maxRetries: 0 },
    } } } }, { id: 'agent-default-model', config: { provider, model } })
  }
  return patch
}

export function agentProfile(values, env) {
  const strategy = values.strategy ?? 'auto'
  if (!['auto', 'atomic', 'native'].includes(strategy)) throw Error('Choose auto, atomic or native')
  const patch = modelPatch(values.model, env, Boolean(values.gguf))
  if (values.gguf) patch.push({ id: 'session-title-llm', disabled: true })
  if (strategy !== 'native') patch.push({ insert: [{
    id: 'rereact-agent', name: fileURLToPath(new URL('./agent.mjs', import.meta.url)), config: { strategy },
  }] })
  return patch
}

export function profile(settings, model, env, local = false) {
  return [
    ...['session-title-llm', 'skill-filesystem'].map(id => ({ id, disabled: true })),
    ...modelPatch(model, env, local),
    { insert: [{ id: 'rereact', name: fileURLToPath(new URL('./plugin.mjs', import.meta.url)), config: settings }] },
  ]
}

async function run(cwd, env, file, task, resume, writing, signal) {
  signal?.throwIfAborted()
  const args = [dsh, 'headless', '--patch', file, '--json', '--permission-mode',
    writing ? 'workspace-write' : 'read-only', '--approval-policy', 'ask']
  if (resume) args.push('--session-id', resume)
  const child = spawn(process.execPath, [...args, '-'], { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] })
  let final
  const done = new Promise((resolveExit, reject) => {
    child.once('error', reject)
    child.once('close', code => resolveExit(code))
  })
  const cancel = () => stop(child)
  signal?.addEventListener('abort', cancel, { once: true })
  child.stdin.on('error', error => { if (error.code !== 'EPIPE') cancel() })
  child.stdin.end(task)
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      let event
      try { event = JSON.parse(line) } catch { continue }
      if (event.type === 'final') final = event
    }
    const code = await done
    signal?.throwIfAborted()
    if (code !== 0 || final?.reason?.kind !== 'completed') throw Error('DSH failed (' + code + ', ' + final?.reason?.kind + ')')
    return final
  } finally {
    signal?.removeEventListener('abort', cancel)
  }
}

export function settings(values) {
  return {
    calls: integer(values.calls, 16, 256), parallel: integer(values.parallel, 2, 8),
    editable: values.edit ?? [], check: values.check, single: Boolean(values.single),
    resume: Boolean(values.resume),
  }
}

export async function execute({ root, home, task, values, env, signal, id = randomUUID(), onStart }) {
  const config = settings(values)
  const writing = config.editable.length > 0
  if (!task?.trim() || writing !== Boolean(config.check?.trim()) || (writing && values.resume))
    throw Error('Provide a task and pair edits with a check. Only read-only sessions can resume.')
  if (values.resume && !/^session-[a-f0-9-]{36}$/.test(values.resume)) throw Error('Invalid session ID')
  setup(root, home)
  const dir = join(home, id)
  const report = join(dir, 'report.json')
  const overlay = profile({ ...config, report }, values.model, env, values.local)
  const childEnv = { ...env, DSH_HOME: join(home, 'profile'), DSH_TELEMETRY_DISABLED: '1',
    DSH_PERMISSION_MODE: writing ? 'workspace-write' : 'read-only' }
  mkdirSync(dir, { mode: 0o700 })
  const file = join(dir, 'overlay.yml')
  save(file, overlay)
  onStart?.(id)
  const plan = writing ? prepare(root, dir, config.editable) : undefined
  const final = await run(writing ? join(dir, 'work') : root, childEnv, file, task, values.resume, writing, signal)
  const state = JSON.parse(readFileSync(report, 'utf8'))
  if (state.sessionId !== final.sessionId || !state.calls || state.rejected) throw Error('Incomplete run')
  const changes = writing ? finalize(dir, plan, state) : undefined
  const result = { run: id, session: final.sessionId, text: final.text, status: writing ? 'verified' : 'read-only',
    calls: state.calls, peak: state.peak, tokens: state.tokens, cached: state.cached, checks: state.checks,
    tasks: state.tasks.length, deliveries: state.deliveries, patch: changes && join(dir, 'changes.patch') }
  return { result, changes }
}
