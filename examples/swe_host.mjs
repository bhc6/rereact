import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { localChat, localServer } from '../native/local.mjs'
import { digest, save } from '../native/policy.mjs'
import { agentProfile, dsh, stop } from '../native/run.mjs'
import { hash, weightHash } from './fix_docs.mjs'

const [root, runtime, weights] = process.argv.slice(2, 5).map(path => resolve(path))
const model = 'Qwen3-0.6B-Q8_0'
const file = join(root, 'public.json')
const freeze = process.argv[6] && JSON.parse(readFileSync(process.argv[6]))
const holdout = freeze || hash(file) === 'c57f750bde46e6669d2d32839c33f52eb3d43986e1e108776b8961cceba1f2b1'
if (!holdout) assert.equal(hash(file), 'e313e0ee0c94d12185343b3775ef9119bd0d2ab47bf64735b91edd091e156015')
assert.equal(hash(weights), weightHash)
const tasks = JSON.parse(readFileSync(file))
const out = holdout && process.argv[5] ? join(resolve(process.argv[5]), 'runs') : join(root, 'runs')
mkdirSync(out)
const events = join(out, 'events.jsonl')
const sources = () => Object.fromEntries(readdirSync(new URL('../native/', import.meta.url))
  .filter(name => name.endsWith('.mjs')).map(name => [name, hash(new URL('../native/' + name, import.meta.url))]))
const protocol = { input: hash(file), model, weights: weightHash, limit: 16, timeout: 90000, repositoryRepair: true,
  script: hash(new URL(import.meta.url)), node: process.version, sources: sources() }
if (freeze) {
  assert.deepEqual(protocol.sources, freeze.sources)
  assert.equal(protocol.script, freeze.host)
  assert.equal(protocol.input, freeze.input)
  assert.equal(hash(new URL('../native/package-lock.json', import.meta.url)), freeze.lock)
  protocol.freeze = hash(process.argv[6])
  protocol.revision = 'generalization'
} else if (holdout) {
  const frozen = JSON.parse(readFileSync(new URL('../docs/swe-flask-focused.json', import.meta.url))).protocol
  if (protocol.sources['localization.mjs'] === '8a3992ee4d608806e9c2f273991723f315cd0f2d117322ec1fe8da3afcc1733e') {
    frozen.sources['localization.mjs'] = protocol.sources['localization.mjs']
    const joint = protocol.sources['failures.mjs'] === 'df6a7742f2247df8518300088452568659eb35a6031f9368420a31db781a1fd1'
    frozen.sources['failures.mjs'] = joint ? protocol.sources['failures.mjs'] :
      'ee68a1b44a90f301553cad61da81c1a721c1505f4e5005a6455cbf15e0354b1f'
    protocol.revision = joint ? 'joint-repair' : 'multi-repair'
  }
  if (protocol.sources['localization.mjs'] === 'ca5c81fb01a92d89b00acf11fb2e630d75bcbc0ee27227343935f17f8d0e7659') {
    frozen.sources['localization.mjs'] = protocol.sources['localization.mjs']
    protocol.revision = 'symbol-review'
  }
  assert.deepEqual(protocol.sources, frozen.sources)
  protocol.sample = 'lite-cross-repo-sha256-3'
}
save(join(out, 'protocol.json'), protocol)
let inferences, candidates
const engine = await localChat(runtime, weights, { onInference() { inferences++ }, onCandidate(item) { candidates.push(item) } })
let requests, server
try {
  server = await localServer({ respond(request, response, signal) {
    if (requests.length >= protocol.limit) throw Error('Trial exhausted')
    requests.push({ model: request.model, tools: request.tools.map(tool => tool.function.name),
      prompt: digest(JSON.stringify(request.messages)) })
    return engine.respond({ ...request, temperature: 0, max_tokens: 768, max_completion_tokens: 768 }, response, signal)
  } })
  for (const [index, task] of tasks.entries()) {
    const goal = 'Fix the following issue in this repository. Inspect the code, edit the implementation and run relevant pytest tests. Keep tests intact. Report what you verified.\n\n' + task.problem_statement
    for (const arm of index % 2 ? ['rereact', 'native'] : ['native', 'rereact']) {
      const key = index + '-' + arm
      const home = join(root, key)
      const repo = holdout ? task.repo.split('/')[1] : 'flask'
      const cwd = join(home, repo + '-' + task.base_commit)
      const git = (...args) => execFileSync('git', args, { cwd, windowsHide: true })
      const base = git('write-tree').toString().trim()
      if (freeze) assert.equal(base, freeze.trees[task.instance_id])
      assert.equal(git('diff').length, 0)
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
        /^(path|pathext|systemroot|windir|temp|tmp|comspec|userprofile|home|appdata|localappdata|programfiles|programdata|systemdrive|psmodulepath)$/i.test(name)))
      const venv = resolve(holdout ? 'results/swe-' + repo : 'results/flask-' + task.version.replace('.', ''))
      const path = Object.keys(env).find(name => name.toLowerCase() === 'path')
      env[path] = join(venv, 'Scripts') + ';' + env[path]
      Object.assign(env, server.env, { DSH_HOME: join(home, 'state'), DSH_TELEMETRY_DISABLED: '1',
        VIRTUAL_ENV: venv, PYTHONPATH: holdout ? cwd : join(cwd, 'src'), PYTHONDONTWRITEBYTECODE: '1' })
      const profile = join(home, 'profile.json')
      const patch = agentProfile({ strategy: arm === 'native' ? 'native' : 'auto', model: arm === 'native' ? model : arm,
        localId: model, gguf: weights, 'repository-repair': arm === 'rereact' }, env)
      patch.push({ id: 'skill-filesystem', disabled: true }, { id: 'session-title-llm', disabled: true })
      save(profile, patch)
      requests = []
      inferences = 0
      candidates = []
      const start = performance.now()
      const child = spawn(process.execPath, [dsh, 'headless', '--patch', profile, '--json', '--permission-mode',
        'workspace-write', '--approval-policy', 'ask', '-'], { env, cwd, windowsHide: true })
      const chunks = []
      child.stdout.on('data', chunk => chunks.push(chunk))
      child.stderr.resume()
      child.stdin.on('error', error => { if (error.code !== 'EPIPE') stop(child) })
      child.stdin.end(goal)
      let timeout = false
      const timer = setTimeout(() => { timeout = true; stop(child) }, protocol.timeout)
      const status = await new Promise((accept, reject) => {
        child.once('error', reject)
        child.once('close', accept)
      }).finally(() => { clearTimeout(timer); unlinkSync(profile) })
      const ms = Math.round(performance.now() - start)
      const transcript = Buffer.concat(chunks)
      writeFileSync(join(out, key + '.jsonl'), transcript)
      assert(requests.length, 'Missing local request')
      git('add', '-A')
      const diff = git('diff', '--cached', '--binary', base)
      writeFileSync(join(out, key + '.patch'), diff)
      appendFileSync(events, JSON.stringify({ key, id: task.instance_id, base, goal: digest(goal), status, timeout, ms,
        requests, inferences, candidates, transcript: digest(transcript), patch: digest(diff) }) + '\n', { flush: true })
      console.log(key, status, requests.length, diff.length, ms)
    }
  }
  assert.deepEqual(protocol.sources, sources())
  save(join(out, 'audit.json'), { protocol: hash(join(out, 'protocol.json')), events: hash(events) })
} finally {
  await server?.close()
  await engine.close()
}
