import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compileScalar, independentChecks, probes } from '../semantic.mjs'

const original = 'def transform(value):\n    return value - 2'
const answer = rows => ({ content: JSON.stringify(rows) })

test('bounded evaluation handles renamed parameters, local assignments and arithmetic', () => {
  const fn = compileScalar('def combine(left, right):\n    delta = left - right\n    return delta * -2')
  assert.equal(fn.evaluate([5, 2]), -6)
  assert.equal(fn.evaluate([1]), undefined)
  assert.equal(fn.evaluate([Number.MAX_SAFE_INTEGER, 0]), undefined)
  assert.equal(compileScalar('def normalize(x):\n    return x.strip().upper()').evaluate([' a bc ']), 'A BC')
})

test('no dynamic evaluation or host callbacks and no guesses outside the supported subset', () => {
  for (const code of ['value[0]', 'value.__class__', 'value.format()', 'unknown(value)', 'value / 2', 'value ** 2',
    'value + "!"', 'value.lower()', '1.3', '1 if value else 0']) {
    assert.equal(compileScalar('def fn(value):\n    return ' + code)?.evaluate([9]), undefined)
  }
  assert.equal(compileScalar('def fn(x):\n    return x\nother()'), undefined)
  assert.equal(compileScalar('def fn(x):\n    return x.lower()').evaluate(['Ä']), undefined)
  assert.equal(compileScalar('def fn(x):\n    return x + x').evaluate(['x'.repeat(200)]), undefined)
})

test('malformed, repetitive, non-discriminating and incomplete generated checks are ignored', () => {
  const fn = compileScalar(original)
  const good = answer([[[2], 2], [[3], 3]])
  for (const response of [{ ...good, truncated: true }, { ...good, calls: [{}] }, { content: 'unstructured' },
    answer([[[1], 3], [[1], 4]]), answer([[[1], 3], [[2], 3]]), answer([[[1], -1], [[3], 1]]),
    answer([[[true], 1], [[2], 2]]), answer([[[1, 2], 3], [[2], 4]])]) {
    assert.equal(probes(response, fn), undefined)
  }
  assert.equal(probes(good, fn).length, 2)
})

test('only simple assertions for this signature become data', () => {
  const fn = compileScalar(original)
  const valid = 'assert transform(-2) == -1\nassert transform(7) == 8'
  assert.equal(probes({ content: valid }, fn).length, 2)
  for (const bad of [valid.replace('transform', 'other'), valid.replace('-2', 'other()'),
    valid.replace('==', '!='), valid + '\nprint(1)', valid.replace('8', 'other()')])
    assert.equal(probes({ content: bad }, fn), undefined)
})

test('explicit examples preserve existing correct behavior even without an original failure', async () => {
  const check = await independentChecks('Expected behavior\nassert transform(7) == 5', original, () => assert.fail())
  assert.equal(check.explicit, true)
  assert.equal(check(original), true)
  assert.equal(check(original.replace('- 2', '+ 1')), false)
})

test('no guessed oracle when inference is disabled or no discriminating cases exist', async () => {
  assert.equal(await independentChecks('Repair', original, () => assert.fail(), undefined, false), undefined)
  assert.equal(await independentChecks('Repair', original, async () => answer([[[1], -1], [[2], 0]])), undefined)
})

test('blind examples distinguish a compensating patch from a local fix without logging user data', async () => {
  const events = []
  const code = 'def process(value):\n    return value.upper()'
  const check = await independentChecks('Change case and preserve spacing.', code, async prompt => {
    assert.ok(prompt.includes('def process(value):'))
    assert.ok(!prompt.includes('upper()'))
    return answer([[[' Example  '], ' example  '], [['FOO'], 'foo'], [[''], '']])
  }, event => events.push(event))
  assert.equal(check(code.replace('upper()', 'lower().strip()')), false)
  assert.equal(check(code.replace('upper()', 'lower()')), true)
  assert.equal(check(code.replace('upper()', 'unknown()')), false)
  assert.equal(events.at(-1).unknown, true)
  assert.ok(!JSON.stringify(events).includes('Example'))
})
