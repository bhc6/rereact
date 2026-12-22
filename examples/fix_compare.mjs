import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { refineExamples } from '../native/example-repair.mjs'
import { localChat } from '../native/local.mjs'
import { digest, save } from '../native/policy.mjs'
import { textRepair } from '../native/repair.mjs'
import { hash, lines, sampling, seed, sources, weightHash } from './fix_docs.mjs'
import { inputHash, model, nativeSources } from './fix_docs_native.mjs'

function runExamples() {
  const { createContext, runInContext } = require('node:vm')
  const { code, name, examples } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'))
  const context = createContext({}, { codeGeneration: { strings: false, wasm: false } })
  const options = { timeout: 300 }
  try { runInContext(code, context, options) } catch {
    console.log(JSON.stringify(examples.map(() => false)))
    return
  }
  const results = examples.map(({ args, value }) => {
    try {
      const input = JSON.stringify(args)
      const found = runInContext('JSON.stringify(' + name + '(...JSON.parse(' + JSON.stringify(input) + ')))', context, options)
      return found === JSON.stringify(value)
    } catch { return false }
  })
  console.log(JSON.stringify(results))
}

export function check(name, code, examples, signal) {
  if (!/^[\w$]+$/.test(name)) return
  const result = spawnSync(process.execPath, ['--random-seed=91407', '--permission', '--max-old-space-size=96',
    '-e', '(' + runExamples.toString() + ')()'], {
    input: JSON.stringify({ name, code, examples }), windowsHide: true, timeout: 2200, maxBuffer: 65536,
    encoding: 'utf8', signal, env: { SystemRoot: process.env.SystemRoot },
  })
  if (result.status === 0 && !result.stderr) return JSON.parse(result.stdout)
}

export const json = file => JSON.parse(readFileSync(file, 'utf8'))
export function sealed(directory) {
  const file = name => join(directory, name)
  const audit = json(file('audit.json'))
  assert.deepEqual(audit, { protocol: hash(file('protocol.json')), events: hash(file('events.jsonl')) })
  const events = lines(file('events.jsonl'))
  assert.equal(events.length, 164)
  return { audit, events, protocol: json(file('protocol.json')) }
}

export function inputs(base, native) {
  const input = join(base, 'input.jsonl')
  assert.equal(hash(input), inputHash)
  const direct = sealed(base)
  const host = sealed(native)
  for (const { protocol } of [direct, host]) {
    assert.equal(protocol.input, inputHash)
    assert.equal(protocol.weights, weightHash)
    assert.deepEqual(protocol.sampling, sampling)
  }
  assert.deepEqual(direct.protocol.sources, sources())
  assert.deepEqual(host.protocol.sources, nativeSources())
  assert.equal(host.protocol.model, model)
  const protocol = { direct: direct.audit, native: host.audit, sampling, weights: weightHash, input: inputHash,
    script: hash(new URL(import.meta.url)), refinement: hash(new URL('../native/example-repair.mjs', import.meta.url)) }
  const sessions = new Set()
  const tasks = lines(input).map(({ source }, index) => {
    const previous = direct.events[index]
    const event = host.events[index]
    const file = join(native, index + '.jsonl')
    assert.equal(event.index, index)
    assert.equal(previous.index, index)
    assert.equal(hash(file), event.transcript)
    assert.equal(event.seed, seed(index))
    assert.equal(event.prompt, previous.turns[0].prompt)
    const stream = lines(file)
    const session = stream.find(item => item.type === 'session')
    assert(session?.sessionId && !sessions.has(session.sessionId))
    sessions.add(session.sessionId)
    assert(!stream.some(item => item.type === 'tool_call'))
    const final = stream.find(item => item.type === 'final')
    const complete = event.status === 0 && final?.reason?.kind === 'completed'
    const nativeTokens = stream.reduce((sum, item) => sum + (item.phase === 'step_end' ? item.usage.totalTokens : 0), 0)
    return { source, index, previous, nativeTokens, nativeMs: event.ms, complete,
      nativeAnswer: { content: complete ? final.text : '' } }
  })
  return { tasks, protocol }
}

export async function compare(task, generate, signal) {
  const { index, source, previous, nativeAnswer } = task
  const repeat = async (initial, mode) => {
    let first
    return textRepair(source, async prompt => {
      if (!first) {
        assert.equal(digest(prompt), previous.turns[0].prompt)
        first = prompt
        return initial
      }
      return generate(mode, mode === 'resample' ? first : prompt, seed(index) + 1)
    }, signal)
  }
  let cursor = 0
  const direct = await textRepair(source, async prompt => {
    const turn = previous.turns[cursor]
    assert.equal(turn.prompt, digest(prompt))
    assert.equal(turn.seed, seed(index) + cursor++)
    return turn.answer
  }, signal)
  assert.deepEqual(direct, previous.result)
  assert.equal(cursor, previous.turns.length)
  const sample = await repeat(previous.turns[0].answer, 'resample')
  assert.equal(sample.reason, direct.reason)
  const host = task.complete ? await repeat(nativeAnswer, 'host') : { first: '', selected: '' }
  const refined = await refineExamples(source, direct.selected, {
    signal, check, infer: (prompt, kind) => generate(kind, prompt, 300000 + 2 * index + Number(kind === 'correct')),
  })
  return { native: host.first, host: host.selected, first: direct.first, resample: sample.selected,
    independent: direct.selected, refined }
}

async function run(base, native, out, runtime, weights) {
  const { tasks, protocol } = inputs(base, native)
  assert.equal(hash(weights), weightHash)
  mkdirSync(out)
  save(join(out, 'protocol.json'), protocol)
  const events = join(out, 'events.jsonl')
  const engine = await localChat(runtime, weights)
  try {
    for (const task of tasks) {
      const turns = []
      const signal = AbortSignal.timeout(60000)
      const generate = async (mode, prompt, seed) => {
        const request = { model: 'rereact-local', messages: [{ role: 'user', content: prompt }], seed, ...sampling }
        const start = performance.now()
        let response
        await engine.respond(request, { writeHead(status) { assert.equal(status, 200) },
          end(body) { response = JSON.parse(body) } }, signal, { external: true })
        const choice = response.choices[0]
        const answer = { content: choice.message.content, truncated: choice.finish_reason === 'length' }
        turns.push({ mode, prompt: digest(prompt), seed, answer, usage: response.usage, ms: Math.round(performance.now() - start) })
        return answer
      }
      const start = performance.now()
      const result = await compare(task, generate, signal)
      const ms = Math.round(performance.now() - start)
      appendFileSync(events, JSON.stringify({ index: task.index, result, turns, ms }) + '\n', { flush: true })
      if ((task.index + 1) % 16 === 0) console.log(task.index + 1, 'complete')
    }
  } finally { await engine.close() }
  assert.deepEqual(inputs(base, native).protocol, protocol)
  save(join(out, 'audit.json'), { events: hash(events), protocol: hash(join(out, 'protocol.json')) })
}

if (import.meta.main) await run(...process.argv.slice(2))
