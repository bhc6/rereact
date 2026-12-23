import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { functionScope } from '../native/function-scope.mjs'
import { reviewEdit } from '../native/edit-review.mjs'
import { workspaceVerifier } from '../native/checks.mjs'
import { checkExamples } from '../native/example-check.mjs'
import { localChat } from '../native/local.mjs'
import { currentTask } from '../native/scaling.mjs'
import { digest, save } from '../native/policy.mjs'
import { hash, weightHash } from './fix_docs.mjs'

const path = 'policy.mjs'
const entry = 'function integer(value, fallback, max)'
const model = 'results/local-llm/Qwen3-0.6B-Q8_0.gguf'
const memory = () => Number(execFileSync('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits', '-i', '0'],
  { windowsHide: true }).toString().trim())

async function check(cwd, signal) {
  const text = readFileSync(join(cwd, path), 'utf8')
  const unit = functionScope(text, entry)
  if (!unit) return { status: 'unknown' }
  const code = text.slice(unit.start, unit.end) +
    '\nfunction probe(...args) { try { return integer(...args) } catch { return "error" } }'
  const cases = [[[1, 2, 8], 1], [[8, 2, 8], 8], [[0, 2, 8], 'error'], [[9, 2, 8], 'error'],
    [[null, 2, 8], 2], [['3', 2, 8], 3], [[1.5, 2, 8], 'error'], [[null, 9, 8], 'error']]
  const verdict = await checkExamples('probe', code, cases.map(([args, value]) => ({ args, value })), signal)
  if (!verdict) return { status: 'unknown' }
  const index = verdict.indexOf(false)
  return index < 0 ? { status: 'pass' } : { status: 'fail', feedback: 'Failed case ' + JSON.stringify(cases[index]) }
}

async function run(directory) {
  const root = resolve(directory, 'copy')
  const read = name => readFileSync(join('native', name), 'utf8').replaceAll('\r\n', '\n')
  const original = read(path)
  const source = original.replace('number > max', 'number >= max')
  assert.notEqual(source, original)
  assert.equal(hash(model), weightHash)
  mkdirSync(directory)
  mkdirSync(root)
  const files = { 'run.mjs': read('run.mjs'), [path]: source }
  for (const [name, content] of Object.entries(files)) writeFileSync(join(root, name), content)
  const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true })
  git('init', '-q')
  git('-c', 'core.autocrlf=false', 'add', ...Object.keys(files))
  const verify = workspaceVerifier({ root, editable: [path], checks: [check] })
  assert.equal((await verify({ path, source, candidate: original, complete: true })).status, 'pass')
  assert.equal((await verify({ path, source, candidate: source, complete: true })).status, 'fail')
  const messages = [{ role: 'user', content: 'Fix integer in policy.mjs. Coerce the value with Number, use fallback ' +
    'for nullish input, and throw for anything except safe integers from 1 through max inclusive.' }]
  for (const [name, content] of Object.entries(files)) messages.push(
    { role: 'assistant', tool_calls: [{ id: name, function: { name: 'read', arguments: JSON.stringify({ path: name }) } }] },
    { role: 'tool', tool_call_id: name, content })
  const request = { messages, seed: 502, tools: [{ function: { name: 'edit', parameters: { properties: { path: {}, edits: {} } } } }] }
  const answer = { calls: [{ functionName: 'edit', params: { path, edits: [{ oldText: 'number >= max', newText: 'number < max' }] } }] }
  const protocol = { split: 'injected-fault-development', weights: weightHash, input: digest(JSON.stringify({ request, answer })),
    source: hash(new URL(import.meta.url)), node: process.version, rounds: 4,
    files: Object.fromEntries(['edit-review', 'checks', 'function-scope', 'revision', 'local', 'workspace', 'example-check']
      .map(name => [name, hash('native/' + name + '.mjs')])) }
  save(join(directory, 'protocol.json'), protocol)
  const gpu = { before: memory() }
  const calls = [], events = []
  const engine = await localChat('results/local-llm', model, { zeroDomain: true })
  const signal = AbortSignal.timeout(60000)
  try {
    const propose = async step => {
      const query = { model: 'rereact-local', stream: false, messages: step.messages, tools: [],
        seed: step.seed, temperature: step.temperature, max_tokens: step.max_completion_tokens }
      let response
      await engine.respond(query, { writeHead(status) { assert.equal(status, 200) },
        end(data) { response = JSON.parse(data) } }, signal, { external: true })
      const choice = response.choices[0]
      calls.push({ request: digest(JSON.stringify(query)), response: digest(JSON.stringify(choice)), tokens: response.usage.total_tokens })
      return { content: choice.message.content, calls: choice.message.tool_calls, truncated: choice.finish_reason === 'length' }
    }
    const result = await reviewEdit(currentTask(messages), request, answer, propose, event => events.push(event),
      verify, signal, undefined, { explore: true, checkSearch: { mode: 'function', rounds: protocol.rounds } })
    gpu.sample = memory()
    assert.equal(readFileSync(join(root, path), 'utf8'), source)
    assert(events[0].search.scope.references.length > 0)
    if (result.calls) {
      const { oldText, newText } = result.calls[0].params.edits[0]
      const candidate = source.replace(oldText, () => newText)
      assert.equal((await verify({ path, candidate, source, complete: true }, signal)).status, 'pass')
    }
    save(join(directory, 'events.json'), { calls, events, result })
    console.log(events[0].search.stop, 'proposals', calls.length, 'sites', events[0].search.scope.references.length)
  } finally {
    await engine.close()
    gpu.after = memory()
    save(join(directory, 'memory.json'), gpu)
  }
}

if (import.meta.main) await run(process.argv[2])
