import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { localChat, localServer } from '../native/local.mjs'
import { digest, save } from '../native/policy.mjs'
import { workspaceVerifier } from '../native/checks.mjs'
import { dsh, stop } from '../native/run.mjs'
import { hash, weightHash } from './fix_docs.mjs'
import { hostConfig, piCli, guard, piGuard, requireHostNode } from './repo_hosts.mjs'
import { cases, assess, prompt } from './loop_cases.mjs'

requireHostNode()
const directory = resolve(process.argv[2])
const file = name => join(directory, name)
const runtime = 'results/local-llm'
const weights = join(runtime, 'Qwen3-0.6B-Q8_0.gguf')
const cli = piCli(resolve('results/pi-control'))
const mentor = process.argv.includes('--mentor')
const explore = process.argv.includes('--explore')
const format = process.argv.includes('--format')
assert([format, explore, mentor, process.argv.includes('--interaction'), process.argv.includes('--source')].filter(Boolean).length <= 1)
const experiment = format || explore || mentor || process.argv.includes('--interaction')
const policies = format ? {
  strict: { mode: 'dialogue', rounds: 5, thoughtTokens: 256, retryErrors: true },
  single: { mode: 'dialogue', rounds: 5, thoughtTokens: 256, retryErrors: true, singleBlock: true },
} : explore ? {
  control: { mode: 'dialogue', rounds: 5, thoughtTokens: 0, retryErrors: false },
  feedback: { mode: 'dialogue', rounds: 5, thoughtTokens: 0, retryErrors: true },
  thought: { mode: 'dialogue', rounds: 5, thoughtTokens: 256, retryErrors: true },
  adaptive: { mode: 'adaptive', rounds: 5, thoughtTokens: 0, retryErrors: true },
  combined: { mode: 'adaptive', rounds: 5, thoughtTokens: 256, retryErrors: true },
} : mentor ? { dialogue3: { mode: 'dialogue', rounds: 3 }, dialogue5: { mode: 'dialogue', rounds: 5 },
  mentor3: { mode: 'mentor', rounds: 3 } } : Object.fromEntries(['source', 'dialogue'].flatMap(mode =>
  [3, 8].map(rounds => [mode + rounds, { mode, rounds }])))
const modes = experiment ? Object.keys(policies) :
  process.argv.includes('--source') ? ['feedback', 'source'] : ['native', 'sample', 'feedback', 'diverse']
const arms = ['dsh', 'pi'].flatMap(host => modes.map(mode => host + '-' + mode))
const sources = [...readdirSync('native').filter(name => name.endsWith('.mjs')).map(name => 'native/' + name),
  ...['loop_trials', 'loop_cases', 'loop_score', 'repo_hosts', 'fix_docs'].map(name => 'examples/' + name + '.mjs'),
  ...['native', runtime, 'results/pi-control'].map(folder => folder + '/package-lock.json'), guard, piGuard, dsh, cli]
const freeze = () => ({ split: 'development-only', node: process.version, arms, weights: hash(weights),
  sources: Object.fromEntries(sources.map(path => [path, hash(path)])), seed: 500, temperature: 0, output: 768,
  ...(experiment && { policies, thoughtTokens: 0, proposalOutput: 512 }), ...(mentor && { questionOutput: 160 }),
  tokens: 32000, tools: 8, requests: 9, ms: 45000 })
const protocol = freeze()
assert.equal(protocol.weights, weightHash)
mkdirSync(directory)
save(file('protocol.json'), protocol)
const memory = () => Number(execFileSync('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits', '-i', '0'],
  { windowsHide: true }).toString().trim())
const gpu = { before: memory(), peakSample: 0 }
let active
function charge(field, amount) {
  active[field] += amount
  if (active[field] > protocol[field]) {
    active.stop ??= field
    stop(active.child)
    throw Error('Budget exceeded')
  }
}
const engine = await localChat(runtime, weights, {
  zeroDomain: true,
  get checkSearch() { return policies[active.mode] ?? active.mode },
  get verifyEdit() { return active.verify },
  onReasoning(event) { active.reviews.push(event) },
  onUsage(tokens) { active.inferences.push(tokens); charge('tokens', tokens) },
  onActions(calls) {
    active.actions += calls.length
    if (active.actions > protocol.tools) {
      active.stop ??= 'tools'
      stop(active.child)
      throw Error('Tool budget exceeded')
    }
  },
})
async function trial(home, index, arm) {
  const task = cases[index]
  const [host, mode] = arm.split('-')
  const pi = host === 'pi'
  const model = mode === 'native' ? 'rereact-local' : 'rereact'
  const key = index + '-' + arm
  const cwd = join(home, 'project')
  mkdirSync(join(cwd, 'src'), { recursive: true })
  for (const item of cases) writeFileSync(join(cwd, item.file), item.source)
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd, windowsHide: true })
  git('init', '-q')
  git('add', 'src')
  const row = { key, index, arm, mode, prompt: digest(prompt(task)), tokens: 0, actions: 0, requests: 0,
    checks: 0, reviews: [], inferences: [], issues: [], errors: [], read: false }
  active = row
  row.verify = async (input, signal) => {
    if (!cases.some(item => item.file === input.path)) return { status: 'unknown' }
    row.checks++
    let issue
    const verdict = await workspaceVerifier({ root: cwd, editable: [input.path], checks: [async (copy, checkSignal) =>
      assess(task, readFileSync(join(copy, task.file), 'utf8'), task.visible, checkSignal,
        reason => { issue = reason }, policies[mode]?.retryErrors && input.source !== input.candidate)] })(input, signal)
    if (issue && verdict.status === 'fail') row.errors.push(issue)
    if (verdict.status === 'unknown') row.issues.push(issue ?? 'workspace-or-check')
    return verdict
  }
  const pending = []
  const server = await localServer({ respond(request, response, signal, settings) {
    if (row.stop) throw Error('Trial stopped')
    charge('requests', 1)
    assert.equal(request.model, model)
    assert(request.tools.every(tool => ['read', 'grep', 'edit'].includes(tool.function.name)))
    const action = engine.respond({ ...request, temperature: protocol.temperature, seed: protocol.seed + row.requests,
      max_tokens: protocol.output, max_completion_tokens: protocol.output }, response, signal, settings)
    pending.push(action.catch(() => { if (!row.stop) row.stop = 'inference' }))
    return action
  } }, { port: 0 })
  try {
    const { env, args } = hostConfig({ home, server, model, pi, cli, source: 'src' })
    const start = performance.now()
    const child = spawn(process.execPath, args, { env, cwd, windowsHide: true })
    row.child = child
    const chunks = []
    child.stdout.on('data', chunk => chunks.push(chunk))
    child.stderr.resume()
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') stop(child) })
    child.stdin.end(prompt(task))
    const timer = setTimeout(() => { row.stop ??= 'timeout'; stop(child) }, protocol.ms)
    row.exit = await new Promise((accept, reject) => {
      child.once('close', accept)
      child.once('error', reject)
    }).finally(() => clearTimeout(timer))
    row.ms = Math.round(performance.now() - start)
    await Promise.all(pending)
    delete row.child
    delete row.verify
    if (!row.requests) throw Error('Host failed before inference ' + key)
    const data = Buffer.concat(chunks)
    writeFileSync(file(key + '.jsonl'), data, { flag: 'wx' })
    row.transcript = digest(data)
    const calls = new Set()
    for (const line of data.toString().trim().split(/\r?\n/)) {
      let event
      try { event = JSON.parse(line) } catch { row.stop ??= 'transcript'; continue }
      if (event.type === (pi ? 'tool_execution_start' : 'tool_call') && (pi ? event.toolName : event.tool) === 'read')
        calls.add(pi ? event.toolCallId : event.callId)
      if (event.type === (pi ? 'tool_execution_end' : 'tool_result') && calls.has(pi ? event.toolCallId : event.callId) &&
          (pi ? event.isError === false : event.status === 'completed') && JSON.stringify(event.result).includes('function ' + task.name))
        row.read = true
    }
    row.code = readFileSync(join(cwd, task.file), 'utf8').replaceAll('\r\n', '\n')
    if (cases.some(item => item !== task && readFileSync(join(cwd, item.file), 'utf8') !== item.source) ||
        git('ls-files', '--others').length) row.stop ??= 'scope'
    appendFileSync(file('events.jsonl'), JSON.stringify(row) + '\n')
    console.log(key, row.stop ?? row.exit, row.ms, row.tokens)
  } finally { await server.close() }
}
try {
  for (const index of cases.keys()) for (const arm of index % 2 ? [...arms].reverse() : arms) {
    const home = mkdtempSync(join(tmpdir(), 'rr-loop-'))
    try { await trial(home, index, arm) }
    finally { rmSync(home, { recursive: true, force: true, maxRetries: 3 }) }
    gpu.peakSample = Math.max(gpu.peakSample, memory())
  }
} finally {
  await engine.close()
  gpu.after = memory()
  save(file('memory.json'), gpu)
}
assert.deepEqual(protocol, freeze())
save(file('seal.json'), { events: hash(file('events.jsonl')), protocol: hash(file('protocol.json')), memory: hash(file('memory.json')) })
