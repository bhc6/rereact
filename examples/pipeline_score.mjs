import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkExamples } from '../native/example-check.mjs'
import { digest, save } from '../native/policy.mjs'

const [original, out] = process.argv.slice(2)
const read = name => JSON.parse(readFileSync(join(out, name)))
const hash = path => digest(readFileSync(path))
const seal = read('seal.json')
for (const name of ['registration', 'protocol', 'predictions'])
  assert.equal(seal[name], hash(join(out, name + '.json')))
const registration = read('registration.json')
if (registration.arms) {
  assert.equal(registration.rules, hash(new URL('./lifting_tasks.mjs', import.meta.url)))
  const protocol = read('protocol.json')
  assert.equal(protocol.weights, registration.weights)
  assert.equal(protocol.rounds, registration.rounds)
  assert.equal(protocol.search.mode, 'independent')
  assert.equal(protocol.search.deferEntry, true)
  for (const [path, expected] of Object.entries(registration.sources)) assert.equal(hash(path), expected)
  for (const arm of registration.arms) {
    const other = name => readFileSync(join(original, arm, name + '.json'))
    const otherSeal = JSON.parse(other('seal'))
    assert.equal(otherSeal.registration, seal.registration)
    for (const name of ['protocol', 'predictions']) assert.equal(otherSeal[name], digest(other(name)))
    const paired = JSON.parse(other('protocol'))
    for (const key of ['weights', 'sources', 'input', 'registration', 'node', 'rounds', 'workspace', 'discover'])
      assert.deepEqual(paired[key], protocol[key])
    assert.equal(paired.input, digest(other('public')))
    assert.equal(paired.registration, seal.registration)
    const settings = paired.search
    if (['extra', 'local', 'isolated', 'challenge'].includes(arm)) {
      assert.deepEqual(settings, { mode: 'independent', deferEntry: true, lifting: true, localFallback: 4,
        fallbackStrategy: arm === 'extra' ? 'independent' : arm === 'challenge' ? 'local' : arm,
        ...(arm === 'challenge' && { challenge: true }), rounds: 8, maxTokens: 768, thoughtTokens: 256 })
      continue
    }
    assert.equal(Boolean(settings.lifting), arm !== 'deferred')
    assert.equal(Boolean(settings.localProposals), arm === 'active')
    assert.equal(settings.localFallback ?? 0, arm === 'fallback' ? 4 : 0)
  }
} else assert.equal(registration.rules, hash(new URL('./discovery_families.mjs', import.meta.url)))
assert.equal(registration.public, hash(join(out, 'public.json')))
assert.equal(registration.acceptance, hash(join(original, 'acceptance.json')))
assert.deepEqual(read('protocol.json').arms, ['pipeline'])
const tasks = read('public.json'), predictions = read('predictions.json')
const acceptance = JSON.parse(readFileSync(join(original, 'acceptance.json')))
assert.equal(tasks.length, predictions.length)
assert.equal(tasks.length, acceptance.length)
const rows = []
for (const [index, task] of tasks.entries()) {
  const { id, pipeline } = predictions[index]
  assert.equal(id, task.id)
  assert.equal(id, acceptance[index].id)
  const { code, visible, tokens, ms, trace } = pipeline
  const passed = Boolean(code && (await checkExamples('run', code, acceptance[index].cases,
    AbortSignal.timeout(2000)))?.every(Boolean))
  rows.push({ id, family: task.family, split: task.split, visible, passed, tokens, ms,
    calls: pipeline.calls.length, merges: trace.filter(event => event.merge).length })
}
save(join(out, 'report.json'), { seal, scorer: hash(new URL(import.meta.url)), rows })
console.table(Object.entries(Object.groupBy(rows, row => row.family)).map(([family, group]) => ({
  family, merged: group.filter(row => row.merges).length, visible: group.filter(row => row.visible).length,
  passed: group.filter(row => row.passed).length, tokens: group.reduce((sum, item) => sum + item.tokens, 0),
})))
