import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { dsh, stop } from '../native/run.mjs'
import { hostConfig, piCli, guard, piGuard, requireHostNode } from './repo_hosts.mjs'
import { digest, save } from '../native/policy.mjs'
import { localChat, localServer } from '../native/local.mjs'
import { hash, weightHash } from './fix_docs.mjs'
import { learnPairedPolicy } from '../native/continuation.mjs'
import { workspaceVerifier } from '../native/checks.mjs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const [directory, runtime, weights, piDirectory] = process.argv.slice(2).map(path => resolve(path))
requireHostNode()
const cli = piCli(piDirectory)
const output = join(directory, 'runs')
const input = join(directory, 'public.json')
const tasks = JSON.parse(readFileSync(input))
for (const mode of ['--inventory', '--held']) {
  if (process.argv.includes(mode)) assert.equal(process.argv[6], mode, mode + ' must be the first mode')
}
const inventory = process.argv[6] === '--inventory'
const held = process.argv[6] === '--held'
const general = process.argv.slice(6).includes('--zero-domain')
const liveNodes = process.argv.slice(6).includes('--live-nodes') && { calls: 32 }
if (liveNodes) assert(general && !held && !inventory && !process.argv.slice(6).includes('--ablate'))
const grounding = process.argv.slice(6).includes('--grounding')
const blockRecovery = process.argv.slice(6).includes('--ranges') ? { rounds: 2, thoughtTokens: 192 } :
  process.argv.slice(6).includes('--blocks')
if (blockRecovery) assert(grounding)
if (process.argv.slice(6).includes('--function-edits')) {
  assert(blockRecovery?.rounds && process.argv.slice(6).includes('--public-checks'))
  blockRecovery.whole = true
}
const publicChecks = process.argv.slice(6).includes('--public-checks')
const probeKeywords = process.argv.slice(6).includes('--probe-keywords')
if (probeKeywords) assert(blockRecovery?.whole && publicChecks)
const archive = process.argv.slice(6).includes('--archive-functions')
if (archive) {
  assert(probeKeywords && !held && !inventory)
  blockRecovery.rounds = 4
}
if (process.argv.slice(6).includes('--branch-search')) {
  assert(archive)
  blockRecovery.branches = true
}
if (process.argv.slice(6).includes('--program-search')) {
  assert(archive && !blockRecovery.branches)
  blockRecovery.programs = 6
}
const guided = process.argv.slice(6).includes('--guided-search')
if (guided) {
  assert(blockRecovery?.programs)
  blockRecovery.guided = true
}
const dispatch = process.argv.slice(6).includes('--dispatch')
const checkBehaviorChange = Boolean((guided || liveNodes) && publicChecks)
if (publicChecks) assert(grounding && !held && !inventory)
if (dispatch) assert(publicChecks && blockRecovery?.rounds)
const profiler = resolve('examples/public_dispatch.py')
const baselines = new Map()
async function publicSuite(cwd, version, trace, signal) {
  const python = resolve('results', version === '2.3' ? 'flask-23-311' : 'flask-20', 'Scripts/python.exe')
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|systemroot|temp|tmp|userprofile|systemdrive|comspec)$/i.test(key)))
  const { stdout } = await promisify(execFile)(python, ['-I', '-B', profiler, ...(trace ? ['--trace'] : [])],
    { cwd, env, signal, timeout: 30000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 })
  const result = JSON.parse(stdout)
  assert(result.passed.length && Array.isArray(result.failed) && Array.isArray(result.edges))
  return result
}

async function checkPublic(cwd, signal, argument, input) {
  const baseline = baselines.get(active.base)
  const result = await publicSuite(cwd, baseline.version, false, signal)
  const passed = new Set(result.passed)
  const lost = baseline.passed.filter(key => !passed.has(key))
  const added = result.failed.filter(key => !baseline.failed.includes(key))
  const details = added.slice(0, 2).map(key => result.failures[key])
  if (input && lost.length && lost.length === added.length && lost.every(key => added.includes(key))) {
    const original = input.source.split('\n')
    const revised = input.candidate.split('\n')
    const index = revised.findIndex((line, position) => line !== original[position])
    const guard = index >= 0 && /^\s*if .+:$/.test(revised[index]) &&
      /^\s+raise \w+Error\(/.test(revised[index + 1]) &&
      revised.toSpliced(index, 2).join('\n') === input.source
    const line = (input.offset ?? 1) + index + 1
    if (guard && added.every(key => {
      const last = result.failures[key]?.[1]?.at(-1)
      return last?.[0] === input.path && last[1] === line
    })) {
      active.reviews.push({ kind: 'guard-regression', path: input.path, line, lost: lost.length,
        candidate: digest(input.candidate), failures: added })
      active.conflicts.push({ ...input, line, failures: added })
    }
  }
  active.reviews.push({ kind: argument ? 'keyword-probe' : 'public-check', passed: passed.size,
    lost: lost.length, newFailures: added.length, ...(argument && { argument, details }) })
  if (lost.length || added.length) return { status: 'fail',
    feedback: 'The public regression suite lost ' + lost.length + ' passing checks and has ' +
      added.length + ' new failures. Preserve existing behavior. ' + JSON.stringify(details).slice(0, 400) }
  return { status: 'pass' }
}

async function verifyCandidate(input, signal) {
  const options = { root: active.project, editable: [input.path] }
  const previous = active.conflicts?.length
  const checks = [checkPython]
  if (checkBehaviorChange) checks.push(async (cwd, current) => {
    const { stdout } = await promisify(execFile)('python', ['-I', '-S', '-B', profiler, '--changed',
      join(active.project, input.path), join(cwd, input.path)], { signal: current, timeout: 5000, windowsHide: true })
    if (JSON.parse(stdout) === true) return { status: 'pass' }
    active.reviews.push({ kind: 'unchanged-implementation', candidate: digest(input.candidate) })
    return { status: 'fail', feedback: 'The Python syntax tree did not change. Propose a behavioral change.' }
  })
  if (publicChecks) checks.push((cwd, current) => checkPublic(cwd, current, undefined, guided && input))
  const result = await workspaceVerifier({ ...options, checks })(input, signal)
  if (guided && result.status === 'fail' && active.conflicts.length > previous) return { ...result, conflict: true }
  if (!probeKeywords || !input.anchor || result.status !== 'pass') return result
  signal?.throwIfAborted()
  const { anchor, source, candidate } = input
  const issue = tasks.find(task => task.instance_id === active.id).problem_statement
  const variant = JSON.parse(execFileSync('python', ['-I', '-S', '-B', profiler, '--variant'], {
    input: JSON.stringify({ issue, anchor, source, candidate }), timeout: 5000, windowsHide: true }))
  if (!variant) return result
  const probe = workspaceVerifier({ ...options, checks: [checkPython,
    (cwd, signal) => checkPublic(cwd, signal, variant.argument)] })
  const observation = await probe({ ...input, candidate: variant.candidate }, signal)
  if (observation.status !== 'fail') return observation.status === 'pass' ? result : observation
  return { status: 'fail', feedback: 'Using the example ' + variant.argument +
    ' as the default on existing public callers exposed a possible conflict. ' + observation.feedback }
}

async function measurePublic(root, path, version, trace) {
  const source = readFileSync(join(root, path), 'utf8').replaceAll('\r\n', '\n')
  let suite
  const control = workspaceVerifier({ root, editable: [path], checks: [async (cwd, signal) => {
    suite = await publicSuite(cwd, version, trace, signal)
    return { status: 'pass' }
  }] })
  const result = await control({ path, source, candidate: source, complete: true })
  assert.equal(result.status, 'pass')
  return suite
}
if (grounding) assert(general && !held && !inventory)
const ablate = general && (held || process.argv.slice(6).includes('--ablate'))
if (ablate && !held) assert.equal(process.argv[6], '--zero-domain')
const manifest = held && JSON.parse(readFileSync(join(directory, 'freeze.json')))
const study = manifest?.study
const budgetProbe = study?.development === 'flask-budget'
if (budgetProbe) assert.equal(hash(input), 'e313e0ee0c94d12185343b3775ef9119bd0d2ab47bf64735b91edd091e156015')
const learned = study && learnPairedPolicy(study.experience)
const checkPython = async (cwd, signal) => {
  try {
    await promisify(execFile)('python', ['-I', '-S', '-m', 'py_compile', active.checkPath],
      { cwd, signal, timeout: 15000, windowsHide: true })
    return { status: 'pass' }
  } catch (error) {
    if (error.code !== 1 || !/SyntaxError|IndentationError|TabError/.test(error.stderr ?? ''))
      return { status: 'unknown' }
    return { status: 'fail', feedback: error.stderr.split(/\r?\n/).filter(Boolean).at(-1).slice(0, 512) }
  }
}
assert(held || inventory || general || process.argv[6] === undefined)
const freeze = () => ({ node: process.version, weights: hash(weights), input: hash(input),
  launcher: hash('examples/repo_hosts.mjs'),
  host: hash(new URL(import.meta.url)), guard: hash(guard), piGuard: hash(piGuard), pi: hash(cli), dsh: hash(dsh),
  locks: [runtime, piDirectory, 'native'].map(path => hash(join(path, 'package-lock.json'))),
  sources: Object.fromEntries(readdirSync('native').filter(name => name.endsWith('.mjs')).sort()
    .map(name => [name, hash(join('native', name))])),
  inventory, general, ablate, grounding, blockRecovery, ...(liveNodes && { liveNodes }),
  ...(held && { manifest: hash(join(directory, 'freeze.json')) }),
  ...(publicChecks && { publicSuite: hash(profiler), dispatch, checkBehaviorChange }),
  ...(!held && { ripgrep: execFileSync('rg', ['--version'], { encoding: 'utf8', windowsHide: true,
    timeout: 5000 }).split(/\r?\n/, 1)[0] }),
  ...(probeKeywords && { probeKeywords }),
  ...(archive && { archive, candidateScorer: hash('examples/repo_candidates.py'),
    validator: hash('examples/swe_flask.py') }),
  limit: 12, timeout: 90000, temperature: study ? 0.2 : 0, max_tokens: 768 })
const protocol = freeze()
assert.equal(protocol.weights, weightHash)
assert.equal(protocol.input, held ? manifest.input : 'e313e0ee0c94d12185343b3775ef9119bd0d2ab47bf64735b91edd091e156015')
if (held) {
  assert.deepEqual(protocol.sources, manifest.sources)
  assert.equal(protocol.host, manifest.host)
}
mkdirSync(output)
save(join(output, 'protocol.json'), protocol)
let active, server
const memory = () => Number(execFileSync('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits', '-i', '0'],
  { windowsHide: true }).toString().trim())
const gpu = grounding && { before: memory(), peak: 0 }
const engine = await localChat(runtime, weights, { zeroDomain: general, liveNodes,
  sourceRoot: grounding ? 'src' : undefined,
  blockRecovery: archive ? { ...blockRecovery, capture: entry => active.proposals.push(entry) } : blockRecovery,
  get dispatch() { return dispatch && baselines.get(active?.base)?.edges },
  lineRecovery: budgetProbe && study.lineRecovery === true,
  get recursion() { return !ablate || !/-(single|feedback)$/.test(active.arm) },
  get policy() { return study && active.arm.endsWith('-learned') ? learned : undefined },
  get verifyEdit() {
    if (!(study || grounding) || !/-(feedback|rr|learned)$/.test(active.arm)) return
    return (input, signal) => {
      if (!input.path.startsWith(active.source + '/') || !input.path.endsWith('.py') ||
          /(?:^|\/)(?:tests?\/|test_)|_test\.py$/i.test(input.path)) return { status: 'unknown' }
      active.checkPath = input.path
      return verifyCandidate(input, signal)
    }
  },
  remainingTokens() {
    return active.cap?.tokens == null ? Infinity : Math.max(0, active.cap.tokens - active.tokens)
  },
  onUsage(tokens) {
    if (!study) return
    active.tokens += tokens
    if (!(budgetProbe && active.cap.tokens === null) && active.tokens > active.cap.tokens) {
      active.exhausted = 'tokens'
      throw Error('Token limit')
    }
  },
  onActions(calls) {
    if (!study) return
    if (active.actions + calls.length > active.cap.tools) {
      active.exhausted = 'tools'
      throw Error('Tool limit')
    }
    active.actions += calls.length
  },
  onReasoning(event) { active.reviews.push(event) }, onInference() { active.inferences++ },
  get semanticChecks() { return !active.arm.endsWith('-single') },
  onCandidate(event) { active.reviews.push(event) } })
const rows = []
async function trial(task, index, arm) {
  const pi = arm.startsWith('pi-')
  const enhanced = !/-(native|repeat)$/.test(arm)
  const model = enhanced ? 'rereact' : 'rereact-local'
  const key = index + '-' + arm
  const home = join(directory, key)
  const pkg = held && !budgetProbe ? task.repo.split('/')[1] : 'flask'
  const source = held && !budgetProbe ? pkg : 'src'
  assert(/^[\w-]+$/.test(pkg))
  const cwd = join(study?.reset ? join(directory, '..', 'workspace') : home, pkg + '-' + task.base_commit)
  const git = (...args) => execFileSync('git', args, { cwd, windowsHide: true })
  const base = git('write-tree').toString().trim()
  if (held) assert.equal(base, manifest.trees[task.instance_id])
  assert.equal(git('diff').length, 0)
  if (study?.reset) assert.equal(git('ls-files', '--others').length, 0)
  if (publicChecks && !baselines.has(base)) {
    assert.equal(git('ls-files', '--others').length, 0)
    const started = performance.now()
    const path = git('ls-files', '--', source).toString().split('\n').find(name => name.endsWith('.py'))
    const result = await measurePublic(cwd, path, task.version, true)
    const unchanged = await measurePublic(cwd, path, task.version, false)
    assert.deepEqual(result.passed, unchanged.passed, 'Public tests drifted across untouched copies')
    assert.deepEqual(result.failed, unchanged.failed, 'Public failures drifted across untouched copies')
    assert.equal(git('diff').length, 0)
    assert.equal(git('ls-files', '--others').length, 0)
    baselines.set(base, { ...result, version: task.version })
    save(join(output, index + '-public.json'), { ...result, base, ms: Math.round(performance.now() - started) })
    console.log('public', index, result.passed.length, result.failed.length, result.edges.length)
  }
  const prompt = 'Resolve the following issue in this repository. Search and read source files, then edit the implementation under ' + source + '/. Keep tests unchanged. An independent runner will test your changes. Report any limits.\n\n' + task.problem_statement
    + (inventory ? '\n\nTracked source paths in this checkout\n' + git('ls-files', '--', 'src').toString() : '')
  const { env, args, profile } = hostConfig({ home, server, model, pi, cli, source })
  const start = performance.now()
  active = { key, arm, id: task.instance_id, goal: digest(prompt), base, inferences: 0, reviews: [], requests: [], timeout: false, model }
  if (grounding) Object.assign(active, { source, project: cwd })
  if (archive) active.proposals = []
  if (guided) active.conflicts = []
  if (publicChecks) active.publicBaseline = hash(join(output, index + '-public.json'))
  if (study) Object.assign(active, { tokens: 0, actions: 0, source, project: cwd, cap: study.caps[arm] })
  const child = spawn(process.execPath, args, { cwd, env, windowsHide: true })
  active.child = child
  const chunks = [], errors = []
  child.stdout.on('data', chunk => chunks.push(chunk))
  child.stderr.on('data', chunk => errors.push(chunk))
  child.stdin.on('error', error => { if (error.code !== 'EPIPE') stop(child) })
  child.stdin.end(prompt)
  const timer = setTimeout(() => { active.timeout = true; stop(child) }, active.cap?.ms ?? protocol.timeout)
  const status = await new Promise((accept, reject) => {
    child.once('error', reject)
    child.once('close', accept)
  }).finally(() => { clearTimeout(timer); unlinkSync(profile) })
  const hostMs = Math.round(performance.now() - start)
  delete active.child
  await engine.drain()
  const generationMs = Math.round(performance.now() - start)
  const transcript = Buffer.concat(chunks)
  writeFileSync(join(output, key + '.jsonl'), transcript, { flag: 'wx' })
  if (!active.requests.length && study && status !== 0 && !active.timeout) {
    active.hostFailure = 'before-inference'
    active.exhausted = 'host-start'
  } else if (!active.requests.length && !(study && active.timeout)) {
    const detail = Buffer.concat(errors).toString().replaceAll(server.env.REREACT_API_KEY, '[redacted]').slice(-500)
    throw Error('Host exited before inference ' + key + ' Node ' + process.version + ' status ' + status + ' ' + detail)
  }
  git('add', '-A')
  const patch = git('diff', '--cached', '--binary', base)
  writeFileSync(join(output, key + '.patch'), patch, { flag: 'wx' })
  const changed = git('diff', '--cached', '--name-only', base).toString().trim().split('\n').filter(Boolean)
  assert(changed.every(name => name.startsWith(source + '/') && !/(?:^|\/)(?:tests?\/|test_)|_test\.py$/i.test(name)))
  if (study?.reset && changed.length) {
    git('restore', '--source', base, '--staged', '--worktree', '--', '.')
    assert.equal(git('write-tree').toString().trim(), base)
    assert.equal(git('diff').length, 0)
  }
  delete active.project
  if (guided) {
    const conflicts = join(output, active.key + '-conflicts.json')
    save(conflicts, active.conflicts)
    active.conflicts = hash(conflicts)
  }
  if (archive) {
    const file = join(output, key + '-functions.json')
    save(file, active.proposals)
    active.functions = hash(file)
    delete active.proposals
  }
  const row = { ...active, status, ms: generationMs, hostMs, collectionMs: Math.round(performance.now() - start) - generationMs,
    transcript: digest(transcript), patch: digest(patch), changed }
  rows.push(row)
  if (gpu) gpu.peak = Math.max(gpu.peak, memory())
  save(join(output, key + '.json'), row)
  console.log(key, status, row.requests.length, row.inferences, patch.length, row.ms)
}
try {
  server = await localServer({ respond(request, response, signal, settings) {
    if (!active?.child) throw Error('No active trial')
    if (active.exhausted || active.requests.length >= (active.cap?.requests ?? protocol.limit)) {
      active.exhausted ||= 'requests'
      if (active.child) stop(active.child)
      throw Error('Request limit')
    }
    const tools = request.tools.map(tool => tool.function.name)
    if (!active.requests.length) console.log(active.key, tools)
    assert(tools.every(name => ['read', 'grep', 'edit'].includes(name)))
    assert.equal(request.model, active.model)
    active.requests.push({ model: request.model, tools, prompt: digest(JSON.stringify(request.messages)) })
    return engine.respond({ ...request, temperature: protocol.temperature,
      ...(study && { seed: study.seed + active.requests.length }),
      max_tokens: protocol.max_tokens, max_completion_tokens: protocol.max_tokens }, response, signal, settings)
  } }, { port: 0 })
  for (const [index, task] of tasks.entries()) {
    const arms = held ? [...manifest.arms] : ['dsh-native', 'dsh-rr', 'pi-native', 'pi-rr']
    if (!held && ablate) arms.push('dsh-single', 'pi-single')
    for (const arm of index % 2 ? arms.reverse() : arms) await trial(task, index, arm)
  }
  assert.deepEqual(protocol, freeze())
  save(join(output, 'events.json'), rows)
  save(join(output, 'audit.json'), { protocol: hash(join(output, 'protocol.json')), events: hash(join(output, 'events.json')) })
} finally {
  await server?.close()
  await engine.close()
  if (gpu) save(join(output, 'memory.json'), { ...gpu, after: memory() })
}
