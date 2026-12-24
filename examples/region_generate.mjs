import assert from 'node:assert/strict'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { localChat } from '../native/local.mjs'
import { digest } from '../native/policy.mjs'
import { apply, prompt } from './reach_generate.mjs'

async function run(out) {
  const hash = path => digest(readFileSync(path))
  const path = join(out, 'registration.json')
  const registration = hash(path)
  const plan = JSON.parse(readFileSync(path))
  const file = join(out, 'samples.jsonl')
  const input = join(out, 'tasks.json')
  function check() {
    assert.equal(hash(path), registration)
    assert.equal(hash(input), plan.input)
    for (const [name, value] of Object.entries(plan.files)) assert.equal(hash(name), value, name)
  }
  check()
  assert(!existsSync(file))
  let tokens = 0
  const engine = await localChat('results/local-llm', 'results/local-llm/Qwen3-0.6B-Q8_0.gguf',
    { generation: { outputLimit: plan.limit }, onUsage(used) { tokens += used } })
  try {
    for (const task of JSON.parse(readFileSync(input))) {
      const cache = new Map()
      for (const arm of plan.arms) for (const [sample, location] of task[arm].entries()) {
        const { first, last, start, end } = location
        const unit = { ...task, start, end, first, last }
        const content = prompt(unit, 'region')
        const key = [task.id, arm, sample].join('/')
        const span = [start, end, first, last].join('/')
        const cached = cache.get(span)
        if (!cached) {
          const before = performance.now()
          let body = ''
          tokens = 0
          await engine.respond({ model: 'rereact-local', messages: [{ role: 'user', content }], stream: false,
            temperature: 0, seed: plan.seed, max_completion_tokens: plan.limit },
          { writeHead() {}, write(data) { body += data }, end(data = '') { body += data } },
          AbortSignal.timeout(180000), { external: true })
          const choice = JSON.parse(body).choices[0]
          const reply = choice.message.content ?? ''
          const result = choice.finish_reason === 'length' ? { reason: 'truncated' } : apply(unit, 'region', reply)
          cache.set(span, { origin: key, prompt: digest(content), reply, tokens,
            ms: Math.round(performance.now() - before), ...result })
        }
        const value = cache.get(span)
        assert.equal(value.prompt, digest(content))
        appendFileSync(file, JSON.stringify({ key, id: task.id, arm, sample, location, ...value }) + '\n')
      }
    }
    check()
    writeFileSync(join(out, 'seal.json'), JSON.stringify({ registration, samples: hash(file) }), { flag: 'wx' })
  } finally { await engine.close() }
}

if (import.meta.main) await run(process.argv[2])
