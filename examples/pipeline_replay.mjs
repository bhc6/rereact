import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { digest } from '../native/policy.mjs'
import { discoverPipeline, solvePipeline } from '../native/pipeline.mjs'

const directory = process.argv[2]
const bytes = name => readFileSync(join(directory, name + '.json'))
const read = name => JSON.parse(bytes(name))
const protocol = read('protocol')
for (const [name, hash] of Object.entries(read('seal'))) assert.equal(digest(bytes(name)), hash)
assert.equal(protocol.input, digest(bytes('public')))
assert.equal(protocol.search.mode, 'independent')
const tasks = read('public'), predictions = read('predictions')
assert.equal(tasks.length, predictions.length)
let original = 0, replay = 0, skipped = 0, matched = 0
for (const [position, task] of tasks.entries()) {
  const { id, pipeline } = predictions[position]
  assert.equal(id, task.id)
  const parts = discoverPipeline(task)
  const search = { ...protocol.search, deferEntry: true }
  const remaining = new Set(pipeline.calls)
  const result = await solvePipeline({ ...parts, search }, async (prompt, round, side, cap, budget) => {
    const call = pipeline.calls.find(item => item.side === side && item.round === round)
    assert(remaining.delete(call))
    assert.equal(call.prompt, digest(prompt))
    const event = pipeline.trace.find(item => item.round === round && item.part && item.prompt === call.prompt)
    assert.equal(event.maxTokens, cap)
    assert.equal(event.thoughtTokens, budget.thoughtTokens)
    replay += call.tokens
    return call
  }, AbortSignal.timeout(30000))
  original += pipeline.tokens
  skipped += remaining.size
  assert.equal(result.visible, pipeline.verified)
  if (result.visible) {
    assert.equal(result.code, pipeline.code)
    matched++
  }
}
console.log({ tasks: tasks.length, original, replay, skipped, matched })
