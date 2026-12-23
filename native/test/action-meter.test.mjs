import test from 'node:test'
import assert from 'node:assert/strict'
import { sendCompletion } from '../local.mjs'

test('charge the final tool batch once before writing or saving a continuation', () => {
  const calls = [{ functionName: 'read', params: { path: 'source' } }]
  const events = []
  const response = { writeHead() { events.push('headers') }, end() { events.push('end') } }
  const store = { save() { events.push('saved') } }
  const send = charge => sendCompletion({}, response, { calls, continuation: {} }, {},
    { external: true }, store, {}, charge)
  assert.throws(() => send(() => { throw Error('Tool limit') }), /Tool limit/)
  assert.deepEqual(events, [])
  send(batch => events.push(batch))
  assert.deepEqual(events, [calls, 'saved', 'headers', 'end'])
})
