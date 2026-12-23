import test from 'node:test'
import assert from 'node:assert/strict'
import { auditCandidates } from '../probes.mjs'
import { solvePipeline } from '../pipeline.mjs'

const examples = [2, 4, 7].map(value => ({ args: [value], value: value * value }))
const task = { name: 'square', examples, candidates: [
  'function square(value) { return value < 0 ? 0 : value * value }',
  'function square(value) { return value * value }',
] }

test('independent audits prioritize disagreements without sending candidate answers to a host', async () => {
  const audit = await auditCandidates({ ...task, oracle(question) {
    assert.deepEqual(Object.keys(question), ['name', 'inputs'])
    assert(question.inputs[0][0] < 0)
    assert(question.inputs.every(args => !examples.some(item => item.args[0] === args[0])))
    return { source: 'public square contract', values: question.inputs.map(([value]) => value ** 2) }
  } }, AbortSignal.timeout(5000))
  assert.deepEqual(audit.entries.map(item => item.status), ['rejected', 'matched'])
  assert(audit.differing.length > 0)
  assert.doesNotMatch(JSON.stringify(audit), /square|return|public/)
})

test('probes cover strings, arrays and multiple arguments without granting verification', async () => {
  const signal = AbortSignal.timeout(5000)
  for (const values of [[['cat', 1], ['dog', 2], ['fox', 3]], [[[1, 2]], [[3]], [[4, 5, 6]]]]) {
    const audit = await auditCandidates({ name: 'copy', candidates: ['function copy(value) { return value }'],
      examples: values.map(args => ({ args, value: args[0] })) }, signal)
    assert(audit.inputs.length > 1 && audit.inputs.length <= 12)
    assert.equal(audit.entries[0].status, 'eligible')
    assert.equal(audit.host, undefined)
  }
  await assert.rejects(auditCandidates({ ...task, oracle: () => ({ values: [] }) }, signal), /sourced/)
  const controller = new AbortController()
  await assert.rejects(auditCandidates({ ...task, oracle: () => controller.abort() }, controller.signal),
    { name: 'AbortError' })
})

test('a direct implementation rejected by the host probe is retried before workspace verification', async () => {
  const spec = { config: '', examples, entry: { path: 'main.js', source: 'function start(value) { return square(0) }' },
    stage: { path: 'square.js', source: 'function square(value) { return 0 }' },
    search: { mode: 'independent', rounds: 2, deferEntry: true },
    probeOracle: ({ inputs }) => ({ source: 'square rule', values: inputs.map(([value]) => value ** 2) }),
    verifyEdits(changes) {
      assert.doesNotMatch(changes[1].candidate, /value < 0/)
      return { status: 'pass' }
    } }
  const generate = async (prompt, round, side) => ({ content: '\x60\x60\x60js\n' +
    (side ? task.candidates[round] : 'function start(value) { return value }') + '\n\x60\x60\x60' })
  const result = await solvePipeline(spec, generate, AbortSignal.timeout(5000))
  assert.equal(result.verified, true)
  assert.deepEqual(result.trace.filter(item => item.audit).map(item => item.audit.entries[0].status),
    ['rejected', 'matched'])
  const pending = await solvePipeline({ ...spec, probeOracle: () => undefined, verifyEdits: assert.fail },
    generate, AbortSignal.timeout(5000))
  assert.equal(pending.reason, 'unresolved-challenge')
  assert.equal(pending.changes, undefined)
})
