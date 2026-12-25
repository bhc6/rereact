import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { digest } from '../native/policy.mjs'
import { prompts } from './mbpp_run.mjs'

const read = name => readFileSync(join(process.argv[2], name))
const reg = JSON.parse(read('registration.json'))
const seal = JSON.parse(read('seal.json'))
assert.equal(digest(read('registration.json')), seal.registration)
assert.equal(digest(read('events.jsonl')), seal.events)
assert.equal(digest(read('input.json')), reg.input)
const inputs = JSON.parse(read('input.json'))
const rows = read('events.jsonl').toString().trim().split('\n').map(JSON.parse)
assert.equal(rows.length, 2 * reg.n)
assert.equal(rows.length, inputs.length)
assert.equal(new Set(inputs.map(t => t.id)).size, reg.n)
const totals = { calls: 0, length: 0, tokens: 0, ms: 0 }
for (const [i, row] of rows.entries()) {
  const task = inputs[i]
  assert.equal(row.i, i)
  assert.equal(row.registration, seal.registration)
  assert.equal(task.version, i % 2 ? 'twin' : 'original')
  assert.equal(task.id, inputs[i - (i % 2)].id)
  assert.deepEqual(Object.keys(task).sort(), ['bug','id','imports','prompt','signature','test','version'])
  assert.equal(task.test.length, 1)
  assert.deepEqual(row.calls.map(c => c.hash), prompts(task).map(digest))
  for (const c of row.calls) {
    assert(['length','stop'].includes(c.stop))
    assert(c.usage.usedInputTokens + c.usage.usedOutputTokens < 32768)
    totals.calls++
    totals.length += Number(c.stop === 'length')
    totals.tokens += c.usage.usedInputTokens + c.usage.usedOutputTokens
    totals.ms += c.ms
  }
}
console.log(JSON.stringify(totals))
