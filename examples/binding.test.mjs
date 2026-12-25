import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture, prompt } from './binding_trial.mjs'
import { item } from './binding_swap.mjs'

test('each lookup has one current answer regardless of position and archive', () => {
  for (let i = 0; i < 40; i++) for (let a = 0; a < 8; a++) {
    const { key, codes } = fixture(i)
    const lines = prompt(i,a).split('\n')
    const current = lines.filter(s => s.startsWith('current ' + key + ' = '))
    assert.deepEqual(current, ['current ' + key + ' = ' + codes[0]])
    assert.equal(lines.at(a & 1 ? -2 : 3), current[0])
    assert.equal(lines.includes('archived ' + key + ' = ' + codes[1]), Boolean(a & 2))
  }
})

test('swapping either query or mapping changes the answer, swapping both restores it', () => {
  for (let i = 0; i < 40; i++) {
    const rows = [0,1,2,3].map(j => item(i,j))
    assert.equal(new Set(rows.map(r => r.table)).size, 1)
    for (const [j,r] of rows.entries()) {
      const key = r.mapping.split('\n').find(line => line.startsWith('service ' + r.query + ' ')).split(' ').at(-1)
      assert.equal(key,r.key)
      assert.equal(r.table.split('\n').find(line => line.startsWith(key + ' = ')), key + ' = ' + r.value)
      assert.notEqual(rows[j ^ 1].value,r.value)
      assert.notEqual(rows[j ^ 2].value,r.value)
      assert.equal(rows[j ^ 3].value,r.value)
    }
  }
})
