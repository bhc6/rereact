import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { digest } from '../native/policy.mjs'
import { run } from './envelope_core.mjs'

const read = name => readFileSync(join(process.argv[2], name))
const seal = JSON.parse(read('seal.json'))
assert.equal(digest(read('events.jsonl')), seal.events)
assert.equal(digest(read('registration.json')), seal.registration)
const reg = JSON.parse(read('registration.json'))
assert.equal(reg.input, digest(read('input.json')))
const docs = JSON.parse(read('input.json'))
const events = read('events.jsonl').toString().trim().split('\n').map(JSON.parse)
assert.equal(events.length, reg.n)
assert.equal(docs.length, reg.n)
for (const [i, e] of events.entries()) {
  assert.equal(e.i, i)
  assert.equal(e.registration, seal.registration)
  assert(docs[i].startsWith(e.prefix))
  const used = new Set()
  const out = await run(docs[i], String(i), async (key, prompt) => {
    assert(!used.has(key))
    used.add(key)
    const call = e.calls[key]
    assert.equal(digest(prompt), call.hash)
    assert(call.usage.usedInputTokens + call.usage.usedOutputTokens <= reg.window)
    if (key === 'prefix') assert(call.usage.usedInputTokens >= 32000)
    return call
  }, () => e.prefix)
  assert.equal(used.size, Object.keys(e.calls).length)
  assert.deepEqual(out, e.out)
}
console.log('Replayed', events.length, 'documents')
