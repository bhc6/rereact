import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { localChat } from '../native/local.mjs'
import { digest, save } from '../native/policy.mjs'
import { inputs } from './diagnostic_tasks.mjs'
import { hash, weightHash } from './fix_docs.mjs'

const [directory, runtime = 'results/local-llm', weights = join(runtime, 'Qwen3-0.6B-Q8_0.gguf')] = process.argv.slice(2)
const arms = {
  original: { limit: 60 }, longer: {}, extended: { limit: 1536 }, think: { thought: 512 },
  blank: { blank: true }, blankThink: { blank: true, thought: 512 },
  json: { format: 'json' }, tool: { format: 'tool' }, toolThink: { format: 'tool', thought: 512 },
}
const tool = { type: 'function', function: { name: 'submit', description: 'Submit a corrected Python return expression.',
  parameters: { type: 'object', properties: { expression: { type: 'string' } },
    required: ['expression'], additionalProperties: false } } }
function requestFor(task, { limit = 768, blank, format }) {
  const goal = 'Fix ' + task.name + ' in this Python project.\n' +
    task.examples.map(([arg, output]) => 'assert ' + task.name + '(' + JSON.stringify(arg) + ') == ' + JSON.stringify(output)).join('\n')
  const source = blank ? task.source.split('return ')[0] + 'return ...' : task.source
  const instruction = format === 'json' ? 'Return only a JSON object with one string field "expression" giving the corrected return expression using x.'
    : format === 'tool' ? 'Call submit with the corrected single return expression using x. No explanation.'
    : 'Give just the corrected single return expression using x. No explanation.'
  const content = [goal, source, instruction].join('\n')
  return { model: 'rereact-local', messages: [{ role: 'user', content }], temperature: 0, seed: 101,
    max_tokens: limit, ...(format === 'tool' && { tools: [tool] }) }
}
const file = name => join(directory, name)
const freeze = () => ({ split: 'diagnostic-only', arms, tasks: digest(JSON.stringify(inputs)),
  node: process.version, weights: hash(weights), lock: hash(join(runtime, 'package-lock.json')),
  runner: hash(new URL(import.meta.url)), fixture: hash('examples/diagnostic_tasks.mjs'),
  sources: Object.fromEntries(readdirSync('native').filter(name => name.endsWith('.mjs')).sort()
    .map(name => [name, hash(join('native', name))])) })
const protocol = freeze()
assert.equal(protocol.weights, weightHash)
assert.equal(protocol.tasks, 'd12b218c3caaabe72c4aae638ff6a8ffdf4419f3d5372b4e48c0efd326008c9c')
mkdirSync(directory)
save(file('protocol.json'), protocol)
const usage = () => Number(execFileSync('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits', '-i', '0'],
  { windowsHide: true }).toString().trim())
const memory = { before: usage(), peakSample: 0 }
const generation = { outputLimit: 1536 }
const engine = await localChat(runtime, weights, { generation })
try {
  for (const [index, task] of inputs.entries()) {
    const entries = Object.entries(arms)
    for (const [arm, settings] of index % 2 ? entries.reverse() : entries) {
      generation.thoughtTokens = settings.thought ?? 0
      const request = requestFor(task, settings)
      const start = performance.now()
      let response
      await engine.respond(request, { writeHead() {}, end(data) { response = JSON.parse(data) } },
        AbortSignal.timeout(45000), { external: true })
      const ms = Math.round(performance.now() - start)
      appendFileSync(file('events.jsonl'), JSON.stringify({ index, arm, request, response, ms }) + '\n')
      console.log(index, arm, response.choices[0].finish_reason, response.usage.completion_tokens)
    }
    memory.peakSample = Math.max(memory.peakSample, usage())
  }
} finally {
  await engine.close()
  memory.after = usage()
  save(file('memory.json'), memory)
}
assert.deepEqual(protocol, freeze())
save(file('seal.json'), Object.fromEntries(['protocol.json', 'events.jsonl', 'memory.json'].map(name => [name, hash(file(name))])))
