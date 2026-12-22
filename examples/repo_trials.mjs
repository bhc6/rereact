import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { agentProfile, dsh, stop } from '../native/run.mjs'
import { digest, save } from '../native/policy.mjs'
import { localChat, localServer } from '../native/local.mjs'
import { hash, weightHash } from './fix_docs.mjs'

const [directory, runtime, weights, piDirectory] = process.argv.slice(2).map(path => resolve(path))
const cli = join(piDirectory, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js')
const guard = resolve('examples/repo_guard.mjs')
const piGuard = resolve('examples/repo_pi_guard.mjs')
const output = join(directory, 'runs')
const input = join(directory, 'public.json')
const tasks = JSON.parse(readFileSync(input))
const inventory = process.argv[6] === '--inventory'
const held = process.argv[6] === '--held'
const general = process.argv[6] === '--zero-domain'
const manifest = held && JSON.parse(readFileSync(join(directory, 'freeze.json')))
assert(held || inventory || general || process.argv[6] === undefined)
const freeze = () => ({ node: process.version, weights: hash(weights), input: hash(input),
  host: hash(new URL(import.meta.url)), guard: hash(guard), piGuard: hash(piGuard), pi: hash(cli), dsh: hash(dsh),
  locks: [runtime, piDirectory, 'native'].map(path => hash(join(path, 'package-lock.json'))),
  sources: Object.fromEntries(readdirSync('native').filter(name => name.endsWith('.mjs')).sort()
    .map(name => [name, hash(join('native', name))])),
  inventory, general, ...(held && { manifest: hash(join(directory, 'freeze.json')) }),
  limit: 12, timeout: 90000, temperature: 0, max_tokens: 768 })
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
const engine = await localChat(runtime, weights, { zeroDomain: general,
  onReasoning(event) { active.reviews.push(event) }, onInference() { active.inferences++ },
  get semanticChecks() { return !active.arm.endsWith('-single') },
  onCandidate(event) { active.reviews.push(event) } })
const rows = []
async function trial(task, index, arm) {
  const pi = arm.startsWith('pi-')
  const enhanced = !arm.endsWith('-native')
  const model = enhanced ? 'rereact' : 'rereact-local'
  const key = index + '-' + arm
  const home = join(directory, key)
  const pkg = held ? task.repo.split('/')[1] : 'flask'
  const source = held ? pkg : 'src'
  assert(/^\w+$/.test(pkg))
  const cwd = join(home, pkg + '-' + task.base_commit)
  const git = (...args) => execFileSync('git', args, { cwd, windowsHide: true })
  const base = git('write-tree').toString().trim()
  if (held) assert.equal(base, manifest.trees[task.instance_id])
  assert.equal(git('diff').length, 0)
  const prompt = 'Resolve the following issue in this repository. Search and read source files, then edit the implementation under ' + source + '/. Keep tests unchanged. An independent runner will test your changes. Report any limits.\n\n' + task.problem_statement
    + (inventory ? '\n\nTracked source paths in this checkout\n' + git('ls-files', '--', 'src').toString() : '')
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(path|pathext|systemroot|windir|temp|tmp|comspec|userprofile|home|appdata|localappdata|programfiles|programdata|systemdrive|psmodulepath)$/i.test(name)))
  Object.assign(env, server.env, { DSH_HOME: join(home, 'state'), DSH_TELEMETRY_DISABLED: '1' })
  env.TRIAL_PACKAGE = source
  const config = join(home, 'agent')
  mkdirSync(config)
  const profile = join(config, pi ? 'models.json' : 'profile.json')
  let args
  if (pi) {
    save(profile, { providers: { local: { baseUrl: server.env.REREACT_BASE_URL, api: 'openai-completions',
      apiKey: '$REREACT_API_KEY', models: [{ id: model, reasoning: false, contextWindow: 32768, maxTokens: 768, input: ['text'] }] } } })
    args = [cli, '--offline', '--agent-dir', config, '--no-session', '--tools', 'read,grep,edit',
      '--no-extensions', '--extension', piGuard, '--no-mcp', '--no-skills', '--no-prompt-templates',
      '--no-context-files', '--model', 'local/' + model, '--mode', 'json', '--print']
  } else {
    const id = 'rereact-local'
    const patch = agentProfile({ strategy: 'native', model: id, localId: id, gguf: true }, env)
    patch.push({ id: 'skill-filesystem', disabled: true }, { id: 'session-title-llm', disabled: true },
      { insert: [{ id: 'repo-trial-guard', name: guard }] })
    save(profile, patch)
    args = [dsh, 'headless', '--patch', profile, '--json', '--permission-mode', 'workspace-write', '--approval-policy', 'ask', '-']
  }
  const start = performance.now()
  active = { key, arm, id: task.instance_id, goal: digest(prompt), base, inferences: 0, reviews: [], requests: [], timeout: false, model }
  const child = spawn(process.execPath, args, { cwd, env, windowsHide: true })
  active.child = child
  const chunks = [], errors = []
  child.stdout.on('data', chunk => chunks.push(chunk))
  child.stderr.on('data', chunk => errors.push(chunk))
  child.stdin.on('error', error => { if (error.code !== 'EPIPE') stop(child) })
  child.stdin.end(prompt)
  const timer = setTimeout(() => { active.timeout = true; stop(child) }, protocol.timeout)
  const status = await new Promise((accept, reject) => {
    child.once('error', reject)
    child.once('close', accept)
  }).finally(() => { clearTimeout(timer); unlinkSync(profile) })
  delete active.child
  const transcript = Buffer.concat(chunks)
  writeFileSync(join(output, key + '.jsonl'), transcript, { flag: 'wx' })
  assert(active.requests.length, 'No request ' + key + ' ' + Buffer.concat(errors).toString().slice(-300))
  git('add', '-A')
  const patch = git('diff', '--cached', '--binary', base)
  writeFileSync(join(output, key + '.patch'), patch, { flag: 'wx' })
  const changed = git('diff', '--cached', '--name-only', base).toString().trim().split('\n').filter(Boolean)
  assert(changed.every(name => name.startsWith(source + '/') && !/(?:^|\/)(?:tests?\/|test_)|_test\.py$/i.test(name)))
  const row = { ...active, status, ms: Math.round(performance.now() - start),
    transcript: digest(transcript), patch: digest(patch), changed }
  rows.push(row)
  save(join(output, key + '.json'), row)
  console.log(key, status, row.requests.length, row.inferences, patch.length, row.ms)
}
try {
  server = await localServer({ respond(request, response, signal, settings) {
    if (active.requests.length >= protocol.limit) {
      active.exhausted = true
      if (active.child) stop(active.child)
      throw Error('Request limit')
    }
    const tools = request.tools.map(tool => tool.function.name)
    if (!active.requests.length) console.log(active.key, tools)
    assert(tools.every(name => ['read', 'grep', 'edit'].includes(name)))
    active.requests.push({ tools, prompt: digest(JSON.stringify(request.messages)) })
    return engine.respond({ ...request, model: active.model, temperature: protocol.temperature,
      max_tokens: protocol.max_tokens, max_completion_tokens: protocol.max_tokens }, response, signal, settings)
  } }, { port: 0 })
  for (const [index, task] of tasks.entries()) {
    const arms = held ? [...manifest.arms] : ['dsh-native', 'dsh-rr', 'pi-native', 'pi-rr']
    for (const arm of index % 2 ? arms.reverse() : arms) await trial(task, index, arm)
  }
  assert.deepEqual(protocol, freeze())
  save(join(output, 'events.json'), rows)
  save(join(output, 'audit.json'), { protocol: hash(join(output, 'protocol.json')), events: hash(join(output, 'events.json')) })
} finally {
  await server?.close()
  await engine.close()
}
