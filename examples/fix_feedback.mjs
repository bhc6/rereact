import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { observeExamples } from '../native/example-check.mjs'
import { refineExamples } from '../native/example-repair.mjs'
import { localChat } from '../native/local.mjs'
import { digest, save } from '../native/policy.mjs'
import { textRepair } from '../native/repair.mjs'
import { check } from './fix_compare.mjs'
import { hash, lines, sampling, seed, sources, weightHash } from './fix_docs.mjs'
import { inputHash } from './fix_docs_native.mjs'

export function protocol() {
  return { input: inputHash, weights: weightHash, sampling, node: process.version, sources: { ...sources(),
    ...Object.fromEntries(['./fix_feedback.mjs', './fix_compare.mjs', '../native/package-lock.json',
      '../native/example-repair.mjs', '../native/example-check.mjs'].map(file => [file, hash(new URL(file, import.meta.url))])) } }
}

export async function trial(index, source, generate, signal) {
  let turn = 0
  const direct = await textRepair(source, prompt => generate(turn ? 'rewrite' : 'first', prompt, seed(index) + turn++), signal)
  const seeds = { independent: 300000 + 2 * index, correct: 300001 + 2 * index,
    diagnose: 400000 + 2 * index, feedback: 400001 + 2 * index }
  const refined = await refineExamples(source, direct.selected, {
    check, signal, observe: observeExamples,
    infer: (prompt, kind) => generate(kind, prompt, seeds[kind]),
  })
  const { previous, selected, ...trace } = refined
  return { first: direct.first, independent: direct.selected, legacy: previous?.selected ?? selected, feedback: selected, trace }
}

async function run(input, out, runtime, weights) {
  assert.equal(hash(input), inputHash)
  assert.equal(hash(weights), weightHash)
  const tasks = lines(input)
  assert.equal(tasks.length, 164)
  const frozen = { ...protocol(), runtime: hash(join(runtime, 'package-lock.json')) }
  mkdirSync(out)
  const config = join(out, 'protocol.json')
  const events = join(out, 'events.jsonl')
  save(config, frozen)
  const engine = await localChat(runtime, weights)
  try {
    for (const [index, { source }] of tasks.entries()) {
      const turns = []
      const signal = AbortSignal.timeout(90000)
      const start = performance.now()
      const result = await trial(index, source, async (mode, prompt, seed) => {
        const request = { model: 'rereact-local', messages: [{ role: 'user', content: prompt }], seed, ...sampling }
        let response
        const started = performance.now()
        await engine.respond(request, { writeHead(status) { assert.equal(status, 200) },
          end(body) { response = JSON.parse(body) } }, signal, { external: true })
        const choice = response.choices[0]
        const answer = { content: choice.message.content, truncated: choice.finish_reason === 'length' }
        turns.push({ mode, prompt: digest(prompt), seed, answer, usage: response.usage, ms: Math.round(performance.now() - started) })
        return answer
      }, signal)
      appendFileSync(events, JSON.stringify({ index, result, turns, ms: Math.round(performance.now() - start) }) + '\n', { flush: true })
      if ((index + 1) % 16 === 0) console.log(index + 1, 'complete')
    }
  } finally { await engine.close() }
  assert.deepEqual(frozen, { ...protocol(), runtime: hash(join(runtime, 'package-lock.json')) })
  assert.equal(hash(input), inputHash)
  save(join(out, 'audit.json'), { protocol: hash(config), events: hash(events) })
}

if (import.meta.main) await run(...process.argv.slice(2))
