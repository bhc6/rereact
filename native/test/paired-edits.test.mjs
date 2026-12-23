import assert from 'node:assert/strict'
import { test } from 'node:test'
import { candidate } from '../../examples/loop_capture.mjs'
import { validatePairs } from '../../examples/paired_edits_score.mjs'
import { digest } from '../policy.mjs'

const response = params => ({ choices: [{ finish_reason: 'tool_calls', message: {
  tool_calls: [{ function: { name: 'edit', arguments: JSON.stringify(params) } }],
} }] })

test('paired delivery checks host path, unique source and actual replacement', () => {
  const path = 'src/orders.js'
  const edit = { oldText: 'stock > quantity', newText: 'stock >= quantity' }
  const pi = response({ path, edits: [edit] })
  const dsh = response({ file_path: path, old_string: edit.oldText, new_string: edit.newText })
  assert.equal(candidate('0-pi', pi).code, candidate('0-dsh', dsh).code)
  assert.equal(candidate('0-dsh', pi), undefined)
  assert.equal(candidate('1-pi', pi), undefined)
  for (const edits of [[edit, edit], [{ ...edit, oldText: 'stock' }], [{ ...edit, oldText: edit.newText }]])
    assert.equal(candidate('0-pi', response({ path, edits })), undefined)
})

test('paired scoring requires every combination and the exact request and initial answer', () => {
  const key = '0-pi', seed = 101
  const protocol = { seeds: [seed], arms: { native: null, dialogue: {} }, rows: [{ key }], temperature: 0.6, output: 768 }
  const inputs = { [key]: { model: 'test' } }
  const input = digest(JSON.stringify({ ...inputs[key], seed, temperature: 0.6, stream: false, max_tokens: 768, max_completion_tokens: 768 }))
  const row = { key, seed, input, initial: digest('{}'), tokens: 1, ms: 1, response: {}, reviews: [] }
  const native = { ...row, arm: 'native' }, dialogue = { ...row, arm: 'dialogue' }
  validatePairs(protocol, [native, dialogue], inputs)
  for (const events of [[native], [native, native], [native, { ...dialogue, input: 'other' }],
    [native, { ...dialogue, initial: 'other' }], [native, { ...dialogue, seed: 102 }]])
    assert.throws(() => validatePairs(protocol, events, inputs))
})
