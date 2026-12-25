import test from 'node:test'
import assert from 'node:assert/strict'
import { extract, parse, run } from './envelope_core.mjs'

const answer = reply => ({reply, stop: 'stop'})
test('membership validates coverage only', () => {
  const rows = ['P234 arrived but P345 is pending', 'P678 arrived but P789 is pending']
  assert(extract(rows, answer('P345 P789')).ok)
  for (const text of ['P234', 'P678 P234', 'P234 P999', 'P234 P678 P234']) {
    assert(!extract(rows, answer(text)).ok)
  }
  assert.equal(parse(answer('P234 P234 COUNT 2')), null)
  assert.equal(parse(answer('P234 P234 COUNT 1')), 'P234 COUNT 1')
})

test('failed roots split with matched shuffled calls', async () => {
  const doc = Array.from({length:16}, (_,i) => 'Receipt: P'+(300+i)+' arrived but P900 is pending.').join('\n')
  const keys = []
  const out = await run(doc, 'x', async (key, text) => {
    keys.push(key)
    return answer(text.split('\n').length===2 ? text.match(/P\d{3}/)?.[0] ?? '' : '')
  }, x => x)
  assert.equal(keys.length, 59)
  assert.equal(out.verified, out.shuffled)
  assert.match(out.verified, /COUNT 16$/)
  assert.equal(out.unchecked, ' COUNT 0')
})
