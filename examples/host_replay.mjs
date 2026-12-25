import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { localChat } from '../native/local.mjs'
import { currentTask } from '../native/scaling.mjs'
import { save } from '../native/policy.mjs'
import { inputs } from './diagnostic_tasks.mjs'
import { hash, weightHash } from './fix_docs.mjs'
import { requireHostNode } from './repo_hosts.mjs'

requireHostNode()
const [control, directory, runtime = 'results/local-llm'] = process.argv.slice(2)
const weights = join(runtime, 'Qwen3-0.6B-Q8_0.gguf')
const file = name => join(directory, name)
const sealed = name => join(control, name)
const json = name => JSON.parse(readFileSync(sealed(name)))
const arms = process.argv.includes('--synthesis') ? ['native', 'rr', 'synthesis'] :
  process.argv.includes('--diverse') ? ['feedback', 'diverse'] :
  process.argv.includes('--search') ? ['review', 'rr', 'sample', 'feedback'] :
  ['native', 'review', 'rr', 'span', 'thought']
const freeze = () => ({ split: 'diagnostic-only', arms, node: process.version, control: hash(sealed('seal.json')),
  weights: hash(weights), lock: hash(join(runtime, 'package-lock.json')), runner: hash(new URL(import.meta.url)),
  fixture: hash('examples/diagnostic_tasks.mjs'), max_completion_tokens: 768, temperature: 0, seed: 101,
  sources: Object.fromEntries(readdirSync('native').filter(name => name.endsWith('.mjs')).sort()
    .map(name => [name, hash(join('native', name))])) })
const protocol = freeze()
assert.equal(protocol.weights, weightHash)
const { rows, protocol: fingerprint } = json('seal.json')
assert.equal(fingerprint, hash(sealed('protocol.json')))
assert.equal(json('protocol.json').tasks, protocol.fixture)
const expected = inputs.flatMap((_, index) => [index + '-dsh', index + '-pi'])
assert.deepEqual(rows.map(row => row.key), expected)
mkdirSync(directory)
save(file('protocol.json'), protocol)
let inferences, reviews, recursion, variant
const engine = await localChat(runtime, weights, { zeroDomain: true,
  get recursion() { return recursion },
  get checkSearch() { return ['feedback', 'sample', 'diverse', 'synthesis'].includes(variant) ? variant : undefined },
  get spanRecovery() { return variant === 'span' || variant === 'thought' },
  get spanGeneration() { return { thoughtTokens: variant === 'thought' ? 512 : 0 } },
  onInference() { inferences++ }, onReasoning(event) { reviews.push(event) } })
try {
  for (const row of rows) {
    const { key } = row
    assert.equal(hash(sealed(key + '.json')), row.request)
    assert.equal(hash(sealed(key + '.jsonl')), row.transcript)
    const input = json(key + '.json')
    const task = currentTask(input.messages)
    const index = Number(key.split('-')[0])
    assert(task.goal.includes('Fix ' + inputs[index].name + ' in this Python project.'))
    for (const arm of index % 2 ? [...arms].reverse() : arms) {
      variant = arm
      recursion = arm !== 'review'
      const request = { ...structuredClone(input), stream: false, model: arm === 'native' ? 'rereact-local' : 'rereact',
        temperature: protocol.temperature, seed: protocol.seed, max_completion_tokens: protocol.max_completion_tokens }
      inferences = 0
      reviews = []
      const start = performance.now()
      let response
      await engine.respond(request, { writeHead() {}, end(data) { response = JSON.parse(data) } },
        AbortSignal.timeout(90000), { external: true })
      const ms = Math.round(performance.now() - start)
      appendFileSync(file('events.jsonl'), JSON.stringify({ key, arm, response, inferences, reviews, ms }) + '\n')
      console.log(key, arm, inferences, response.choices[0].finish_reason, ms)
    }
  }
} finally { await engine.close() }
assert.deepEqual(protocol, freeze())
save(file('seal.json'), { protocol: hash(file('protocol.json')), events: hash(file('events.jsonl')) })
