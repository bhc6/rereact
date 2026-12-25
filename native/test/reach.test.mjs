import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply, prompt } from '../../examples/reach_generate.mjs'

const task = { name: 'f', path: 'pkg/a.py', issue: 'Return the double.', start: 3, end: 5, first: 5, last: 5,
  source: 'import os\n\n    def f(self, a):\n        b = a\n        return b\n\nend = 1' }
const fence = code => '```python\n' + code + '\n```'
const fixed = task.source.replace('return b', 'return b * 2')

test('each edit format rebuilds the same file and restores dropped indentation', () => {
  assert.equal(apply(task, 'function', fence('def f(self, a):\n    b = a\n    return b * 2')).candidate, fixed)
  assert.equal(apply(task, 'lines', '5-5\n' + fence('return b * 2')).candidate, fixed)
  assert.equal(apply(task, 'region', fence('        return b * 2')).candidate, fixed)
  assert.equal(apply(task, 'lines', '5-5\n' + fence('5:         return b * 2')).candidate, fixed)
})

test('unusable replies keep a reason instead of a guess', () => {
  assert.equal(apply(task, 'region', 'return b * 2').reason, 'no-block')
  assert.equal(apply(task, 'region', fence('return b')).reason, 'unchanged')
  assert.equal(apply(task, 'lines', fence('return 1')).reason, 'no-range')
  assert.equal(apply(task, 'lines', '1-5\n' + fence('return 1')).reason, 'bad-range')
  assert.equal(apply(task, 'function', fence('def g():\n    pass')).reason, 'wrong-function')
  assert.equal(apply(task, 'function', fence('import re\n\ndef f(self, a):\n    b = a\n    return b * 2')).candidate, fixed)
})

test('only the region arm reveals the reference lines', () => {
  assert.match(prompt(task, 'region'), /# Lines to replace\n```python\n        return b\n```/)
  for (const arm of ['function', 'lines']) assert.doesNotMatch(prompt(task, arm), /Lines to replace/)
})

test('the reference change reaches the oracle edit prompt and nothing else', async () => {
  const { intentPrompt, editPrompt, statedIntent } = await import('../../examples/intent_generate.mjs')
  const secret = 'SECRET-REFERENCE'
  assert.doesNotMatch(intentPrompt(task), /SECRET/)
  assert.doesNotMatch(prompt(task, 'region'), /SECRET/)
  assert.match(editPrompt(task, secret), /SECRET-REFERENCE/)
  assert.match(intentPrompt(task), /no change needed/)
  assert.equal(statedIntent('<think>x</think>\nNo change needed.').reason, 'declined')
  assert.equal(statedIntent('```python\ncode\n```').reason, 'empty')
  assert.equal(statedIntent('Raise the minimum to 3.9.0.').intent, 'Raise the minimum to 3.9.0.')
})
