import assert from 'node:assert/strict'
import { test } from 'node:test'
import { contractExamples } from '../contracts.mjs'
import { disagreement, exploration } from '../exploration.mjs'
import { trial } from '../../examples/discovery_trials.mjs'
import { audit } from '../../examples/discovery_score.mjs'

test('boundary hypotheses compare host observations without accepting a model expected result', async () => {
  const proposal = '{"args":[0],"expected":"bogus"}'
  const candidates = ['first', 'second']
  const result = await disagreement(proposal, candidates, ({ candidate }) => candidate)
  assert.deepEqual(result.args, [0])
  assert.doesNotMatch(JSON.stringify(result), /bogus|first|second|pass/)
  assert.equal(await disagreement(proposal, candidates, () => 'same'), undefined)
  assert.equal(await disagreement(proposal, candidates), undefined)
  await assert.rejects(disagreement(proposal, candidates, () => assert.fail(), AbortSignal.abort()))
})

test('document checks bind to the function, retain provenance, and reject conflicting or executable literals', () => {
  const source = notes => '/*\n' + notes + '\n*/\nfunction total(xs, n) {\n  return n\n}'
  const examples = contractExamples(source(
    'total([1, 2], 3) ==> 6\nInput: xs = [1, 2], n = 3\nOutput: 6\n' +
    'total([], -1) ➞ (0, True)\nother([], 4) = 5\ntotal([], 4) = process.exit()'))
  assert.equal(examples.examples.length, 2)
  assert.deepEqual(examples.examples[0].references.map(item => item.line), [2, 3])
  assert.deepEqual(examples.examples[1].value, [0, true])
  assert.equal(contractExamples(source('total([], 1) = 1\ntotal([], 1) = 2')), undefined)
  assert.equal(contractExamples(source('total([], 1) = 2 + 1')), undefined)
})

test('repeated behaviors switch decomposition without disclosing old code or elevating a hypothesis', () => {
  const state = exploration('secret original', 'fix both')
  const checks = [{ status: 'fail', feedback: 'first' }, { status: 'pass', feedback: 'second' }]
  state.observe('secret proposal', checks)
  assert.equal(state.question().dependency, 0)
  state.hypothesis('tentative')
  assert.equal(state.question().hypothesisOnly, 'tentative')
  state.observe('secret variation', checks)
  assert.equal(state.question().method, 'independent')
  state.observe('another secret variation', checks)
  assert.equal(state.question().method, 'reverse')
  assert.doesNotMatch(JSON.stringify(state.question()), /secret/)
  assert.doesNotMatch(JSON.stringify(state.snapshot()), /secret|tentative/)
})

test('only complementary disjoint edits compose and a merged proposal must pass a fresh whole check', async () => {
  const source = '/*\nf(0) == 2\nf(1) == 3\n*/\nfunction f(x) {\n  return x ? 0 : 1\n}'
  const task = { index: 0, source, costs: [], initial: [
    { code: source.replace('? 0', '? 3') }, { code: source.replace(': 1', ': 2') }] }
  const frozen = { max: 3, tokens: 1000, ms: 2000, tools: 5, arms: ['compose'] }
  const result = await trial(task, 'compose', frozen, () => assert.fail())
  const merged = result.steps.at(-1)
  assert.equal(merged.kind, 'merge')
  assert.deepEqual(merged.checks, [true, true])
  assert.equal(merged.tools, 3)
  assert.equal(result.selected, merged.hash)
  const events = JSON.parse(JSON.stringify([{ result, calls: [], index: 0, arm: 'compose' }]))
  await audit([task], events, frozen)
  events[0].result.steps[2].checks[1] = false
  await assert.rejects(audit([task], events, frozen))
  await assert.rejects(audit([task], [], frozen))
})
