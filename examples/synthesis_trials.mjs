import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { workspaceVerifier } from '../native/checks.mjs'
import { localChat, localServer } from '../native/local.mjs'
import { save } from '../native/policy.mjs'
import { dsh } from '../native/run.mjs'
import { inputs } from './diagnostic_tasks.mjs'
import { hash, weightHash } from './fix_docs.mjs'
import { guard, hostConfig, piCli, piGuard, requireHostNode } from './repo_hosts.mjs'

export const transfer = [
  ['area', 'width, height', 'width + height', [[[4, 7], 28], [[3, 5], 15], [[2, 8], 16]]],
  ['net', 'amount, fee', 'fee - amount', [[[17, 2], 15], [[31, 8], 23], [[7, 11], -4]]],
  ['distance', 'point, origin', 'point - origin', [[[4, 1], 9], [[1, 5], 16], [[2, 2], 0]]],
  ['label', 'first, last', 'first', [[['ab', 'YZ'], 'YZab'], [['e', 'F'], 'Fe'], [['12', '3'], '312']]],
  ['badge', 'value', 'value', [[[' ab '], 'AB'], [['cD '], 'CD'], [[' eF'], 'EF']]],
  ['magnitude', 'num', 'num', [[[-3], 3], [[2], 2], [[-1], 1]]],
].map(([name, args, expression, examples], index) => ({
  name, file: 'part' + (index % 3) + '.py', source: 'def ' + name + '(' + args + '):\n    return ' + expression, examples,
}))
export const tasks = [...inputs.map(task => ({ ...task, examples: task.examples.map(([arg, out]) => [[arg], out]) })), ...transfer]
export const files = Object.fromEntries(Object.entries(Object.groupBy(tasks, task => task.file))
  .map(([file, group]) => ['src/' + file, group.map(task => task.source).join('\n\n') + '\n']))
export const arms = ['native', 'rr', 'synthesis']
export const hosts = ['dsh', 'pi']

async function main(directory) {
  requireHostNode()
  const runtime = 'results/local-llm', weights = join(runtime, 'Qwen3-0.6B-Q8_0.gguf')
  const cli = piCli(resolve('results/pi-control'))
  const output = name => join(directory, name)
  const freeze = () => ({ split: 'development-only', arms, hosts, node: process.version, weights: hash(weights),
    dsh: hash(dsh), pi: hash(cli), guard: hash(guard), piGuard: hash(piGuard), runner: hash(new URL(import.meta.url)),
    files: Object.fromEntries(['diagnostic_tasks', 'repo_hosts', 'synthesis_score', 'interface_score']
      .map(name => [name, hash('examples/' + name + '.mjs')])),
    sources: Object.fromEntries(readdirSync('native').filter(name => name.endsWith('.mjs')).sort()
      .map(name => [name, hash(join('native', name))])),
    requests: 8, timeout: 60000, max_tokens: 768, seed: 101, temperature: 0 })
  const protocol = freeze()
  assert.equal(protocol.weights, weightHash)
  mkdirSync(directory)
  save(output('protocol.json'), protocol)
  const memory = () => Number(execFileSync('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits', '-i', '0'],
    { windowsHide: true }).toString().trim())
  const gpu = { before: memory(), peak: 0 }
  let active, server
  const engine = await localChat(runtime, weights, { zeroDomain: true, sourceRoot: 'src',
    get checkSearch() { return active.arm === 'synthesis' ? 'synthesis' : undefined },
    get verifyEdit() { return active.verify },
    onReasoning(event) { active.events.push(event) }, onUsage(tokens) { active.tokens += tokens },
  })
  try {
    server = await localServer({ respond(request, response, signal, settings) {
      assert.equal(request.model, active.model)
      if (active.requests >= protocol.requests) {
        active.exhausted = true
        throw Error('Request limit')
      }
      active.requests++
      return engine.respond({ ...request, temperature: protocol.temperature, seed: protocol.seed,
        max_tokens: protocol.max_tokens, max_completion_tokens: protocol.max_tokens }, response, signal, settings)
    } }, { port: 0 })
    for (const [index, task] of tasks.entries()) for (const host of hosts) {
      for (const arm of index % 2 ? arms.toReversed() : arms) {
        const home = mkdtempSync(join(tmpdir(), 'rr-synthesis-'))
        const cwd = join(home, 'project')
        try {
          mkdirSync(join(cwd, 'src'), { recursive: true })
          for (const [path, source] of Object.entries(files)) writeFileSync(join(cwd, path), source)
          const git = (...args) => execFileSync('git', args, { cwd, windowsHide: true })
          git('init', '-q')
          git('-c', 'core.autocrlf=false', 'add', 'src')
          const model = arm === 'native' ? 'rereact-local' : 'rereact'
          const key = [index, host, arm].join('-')
          const { env, args } = hostConfig({ home, server, model, pi: host === 'pi', cli, source: 'src' })
          const prompt = 'Search and read the code, then edit the implementation under src/. Keep other functions intact.\n\n' +
            'Fix ' + task.name + '.\n' + task.examples.map(([values, expected]) => 'assert ' + task.name +
              '(' + values.map(value => JSON.stringify(value)).join(', ') + ') == ' + JSON.stringify(expected)).join('\n')
          active = { key, arm, host, index, model, requests: 0, tokens: 0, events: [], verify: workspaceVerifier({
            root: cwd, editable: Object.keys(files), checks: [dir => {
              try {
                execFileSync('python', ['-I', '-S', '-m', 'py_compile', ...Object.keys(files)],
                  { cwd: dir, windowsHide: true, timeout: 5000, stdio: 'pipe' })
                return { status: 'pass' }
              } catch (error) { return { status: error.status === 1 ? 'fail' : 'unknown' } }
            }],
          }) }
          const start = performance.now()
          const stdout = await new Promise(accept => {
            const child = execFile(process.execPath, args, { cwd, env, timeout: protocol.timeout,
              maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, out) => {
              active.status = error ? error.code ?? 'timeout' : 0
              accept(out)
            })
            child.stdin.on('error', error => { if (error.code !== 'EPIPE') child.kill() })
            child.stdin.end(prompt)
          })
          await engine.drain()
          active.ms = Math.round(performance.now() - start)
          assert.ok(active.requests)
          writeFileSync(output(key + '.jsonl'), stdout, { flag: 'wx' })
          active.transcript = hash(output(key + '.jsonl'))
          active.changes = {}
          for (const [path, source] of Object.entries(files)) {
            const actual = readFileSync(join(cwd, path), 'utf8').replaceAll('\r\n', '\n')
            if (source !== actual) active.changes[path] = actual
          }
          assert.equal(git('ls-files', '--others').length, 0)
          appendFileSync(output('events.jsonl'), JSON.stringify(active) + '\n')
          console.log(key, active.status, active.requests, active.tokens, Object.keys(active.changes).length)
          gpu.peak = Math.max(gpu.peak, memory())
        } finally {
          rmSync(home, { recursive: true, force: true, maxRetries: 3 })
        }
      }
    }
  } finally {
    await server?.close()
    await engine.close()
  }
  assert.deepEqual(protocol, freeze())
  save(output('seal.json'), { protocol: hash(output('protocol.json')), events: hash(output('events.jsonl')),
    gpu: { ...gpu, after: memory() } })
}

if (import.meta.main) await main(resolve(process.argv[2]))
