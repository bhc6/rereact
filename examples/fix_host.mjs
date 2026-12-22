import { spawn, execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { localChat, localServer } from '../native/local.mjs'
import { digest, save, version } from '../native/policy.mjs'
import { agentProfile, dsh, stop } from '../native/run.mjs'

const [file, out, runtime, weights, ...arms] = process.argv.slice(2)
const model = 'Qwen3-0.6B-Q8_0'
const expected = '9465e63a22add5354d9bb4b99e90117043c7124007664907259bd16d043bb031'
if (!weights || digest(readFileSync(weights)) !== expected) throw Error('Unexpected local weights')
if (!arms.length || arms.some(name => !['native', 'base', 'focus', 'once', 'blind', 'retry', 'auto', 'rebuild', 'candidate', 'anchored'].includes(name))
  || new Set(arms).size !== arms.length) throw Error('Choose distinct trial arms')
const publicData = readFileSync(file)
const { goal, tasks } = JSON.parse(publicData)
if (JSON.parse(publicData).split === 'candidate' && (
  digest(publicData) !== 'b99c7126becfd85e9206ff5fa6fce10659259f25e0ca29e9e54874a389bd89f0' ||
  arms.join(',') !== 'native,once,auto,rebuild,anchored,candidate'))
  throw Error('Unexpected candidate trial protocol')
const guard = fileURLToPath(new URL('./fix_guard.mjs', import.meta.url))
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'rereact-fix-')))
const limit = 12
const timeout = 45000
mkdirSync(out)
const events = join(out, 'events.jsonl')
const sources = () => Object.fromEntries(['../native/', './'].flatMap(dir =>
  readdirSync(new URL(dir, import.meta.url)).filter(name => dir === './' ? /^fix_(?:host|guard|tasks)\.mjs$/.test(name)
    : name.endsWith('.mjs')).map(name => [name, digest(readFileSync(new URL(dir + name, import.meta.url)))])))
const manifest = { fixtures: digest(publicData), weights: expected, model, arms, timeout, limit, sources: sources(),
  node: process.version, dsh: JSON.parse(readFileSync(new URL('../native/package.json', import.meta.url))).dependencies['@deepseek-ai/dsh'] }
save(join(out, 'protocol.json'), manifest)

async function trial(index, arm, env) {
  const { id, code, tests } = tasks[index]
  const key = index + '-' + arm
  const home = join(root, key)
  const cwd = join(home, 'project')
  const state = join(home, 'state')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(state)
  writeFileSync(join(cwd, 'source.js'), code)
  writeFileSync(join(cwd, 'check.cjs'), tests)
  execFileSync('git', ['init', '--quiet'], { cwd, windowsHide: true })
  execFileSync('git', ['-c', 'core.autocrlf=false', 'add', '.'], { cwd, windowsHide: true })
  const log = join(home, 'checks.jsonl')
  writeFileSync(log, '')
  const profile = join(home, 'profile.json')
  const native = arm === 'native'
  const patch = agentProfile({ strategy: native ? 'native' : 'auto', localId: model,
    gguf: weights, model: native ? model : 'rereact' }, env)
  for (const entry of patch) {
    for (const policy of entry.config?.modelPolicies ?? []) policy.maxTokens = 768
    if (arm === 'base' && entry.insert?.[0]?.id === 'rereact-agent') entry.insert[0].config.localRepair = false
  }
  patch.push({ id: 'skill-filesystem', disabled: true }, { id: 'session-title-llm', disabled: true },
    { insert: [{ id: 'trial-guard', name: guard, config: { cwd, log } }] })
  save(profile, patch)
  const start = performance.now()
  const child = spawn(process.execPath, [dsh, 'headless', '--patch', profile, '--json',
    '--permission-mode', 'workspace-write', '--approval-policy', 'ask', '-'], {
    cwd, windowsHide: true, env: { ...process.env, ...env, DSH_HOME: state, DSH_TELEMETRY_DISABLED: '1' },
  })
  const chunks = []
  child.stdout.on('data', chunk => chunks.push(chunk))
  child.stderr.resume()
  child.stdin.on('error', error => { if (error.code !== 'EPIPE') stop(child) })
  child.stdin.end(goal)
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; stop(child) }, timeout)
  const status = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  }).finally(() => { clearTimeout(timer); unlinkSync(profile) })
  const ms = Math.round(performance.now() - start)
  const transcript = Buffer.concat(chunks).toString('utf8')
  writeFileSync(join(out, key + '.jsonl'), transcript, { flag: 'wx' })
  const entries = transcript.split('\n').slice(0, -1).filter(Boolean).map(line => JSON.parse(line))
  const final = entries.find(event => event.type === 'final')
  const checks = readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
  let candidate
  try {
    if (readdirSync(cwd).length === 3 && version(cwd, 'check.cjs') === digest(tests) && version(cwd, 'source.js'))
      candidate = readFileSync(join(cwd, 'source.js'), 'utf8')
  } catch {}
  if (candidate !== undefined) writeFileSync(join(out, key + '.txt'), candidate, { flag: 'wx' })
  return { id, index, arm, status, timedOut, ms, reason: final?.reason?.kind, checks,
    source: candidate === undefined ? null : digest(candidate), transcript: digest(transcript),
    tools: entries.filter(event => event.type === 'tool_call').map(event => event.tool) }
}

const options = { onCandidate(event) {
  requests.at(-1)?.proposals.push(event)
}, onInference(request) {
  requests.at(-1)?.inferences.push({ prompt: digest(JSON.stringify(request.messages)),
    cap: request.max_tokens ?? request.max_completion_tokens })
} }
const engine = await localChat(runtime, weights, options)
let server, requests
try {
  server = await localServer({ respond(request, response, signal) {
    if (request.tools?.length) {
      if (requests.length >= limit) throw Error('Trial budget exhausted')
      requests.push({ model: request.model, prompt: digest(JSON.stringify(request.messages)),
        tools: request.tools.map(entry => entry.function.name), cap: request.max_tokens ?? request.max_completion_tokens, inferences: [], proposals: [] })
    }
    return engine.respond(request, response, signal)
  } })
  for (const index of tasks.keys()) {
    const offset = index % arms.length
    for (const arm of [...arms.slice(offset), ...arms.slice(0, offset)]) {
      requests = []
      options.repair = arm === 'base' ? 'off' : arm
      const result = await trial(index, arm, server.env)
      appendFileSync(events, JSON.stringify({ ...result, requests }) + '\n', { flush: true })
      console.log(index, arm, result.status, result.reason, result.tools.join(','), result.checks.map(x => x.exit), result.ms)
      if (!requests.length) throw Error('No local agent turn')
    }
  }
  if (JSON.stringify(sources()) !== JSON.stringify(manifest.sources)) throw Error('Changed runtime during trials')
  save(join(out, 'audit.json'), { events: digest(readFileSync(events)), protocol: digest(readFileSync(join(out, 'protocol.json'))) })
} finally {
  await server?.close()
  await engine.close()
}
