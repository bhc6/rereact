import assert from 'node:assert/strict'
import test from 'node:test'
import { ballot, parseVote } from '../../examples/span_vote.mjs'

test('rotated letters map back to the original line and ambiguity gives no vote', () => {
  const options = Array.from({ length: 12 }, (_, i) => ({ line: 30 + i, name: 'f', code: 'x' }))
  for (const round of [0, 1, 2]) {
    const view = ballot({ options, issue: 'fix', path: 'f.py' }, round)
    assert.equal(parseVote('A.', view.options), 30 + round * 4)
    assert.equal(parseVote('A or B', view.options), null)
    assert.equal(parseVote('M', view.options), null)
    assert.equal(parseVote('B', view.options.slice(0, 1)), null)
  }
})
