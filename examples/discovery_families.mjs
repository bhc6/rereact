import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { digest, save } from '../native/policy.mjs'
import { hash } from './fix_docs.mjs'
import { checkExamples } from '../native/example-check.mjs'

const families = [
  ['threshold', 'retain values greater than or equal to the limit', 'values.filter(value => value > limit)', (values, limit) => values.filter(value => value >= limit)],
  ['offset', 'subtract the limit from each value', 'values.map(value => value + limit)', (values, limit) => values.map(value => value - limit)],
  ['prefix', 'return the first limit values in original order', 'values.slice(0, limit + 1)', (values, limit) => values.slice(0, limit)],
  ['windows', 'sum consecutive non-overlapping groups of limit values, including a short final group', 'values.slice(0, limit)', (values, limit) => {
    const sums = []
    for (let index = 0; index < values.length; index += limit)
      sums.push(values.slice(index, index + limit).reduce((sum, item) => sum + item, 0))
    return sums
  }],
  ['rotate', 'rotate to the left by limit positions with wraparound', 'values.slice(limit)', (values, limit) =>
    values.map((_, index) => values[(index + limit) % values.length])],
  ['runs', 'return the starting index of each maximal run of equal values with length at least limit',
    'values.filter(value => value === limit)', (values, limit) => {
      const indices = []
      for (let start = 0; start < values.length;) {
        let end = start + 1
        while (values[end] === values[start]) end++
        if (end - start >= limit) indices.push(start)
        start = end
      }
      return indices
    }],
]

export function fixtures() {
  const tasks = [], acceptance = []
  for (const [group, [family, goal, bug, answer]] of families.entries()) {
    for (let offset = 0; offset < 8; offset++) {
      const id = digest(family + '-' + offset).slice(0, 12)
      const limit = 2 + offset % 4
      const shift = offset < 4 ? 1 : -2
      const inputs = Array.from({ length: 14 }, (_, index) => {
        const length = index === 2 ? 0 : index === 3 ? 1 : 7 + index
        return Array.from({ length }, (_, position) =>
          position < limit + 1 ? limit - shift : (position * 13 + index * 5 + offset) % 17 - 8)
      })
      const cases = inputs.map(values => ({ args: [values], value: answer(values.map(item => item + shift), limit) }))
      const files = {
        'config.js': 'const limit = ' + limit + '\nconst shift = ' + shift,
        'transform.js': '/* ' + goal + ' */\nfunction transform(values) {\n  return ' + bug + '\n}',
        'index.js': 'function run(input) {\n  return transform(input.map(value => value - shift))\n}',
      }
      tasks.push({ id, family, split: group < 3 ? 'development' : 'held', files,
        goal: 'Fix both stages. First add shift to every integer. Then ' + goal + '. Keep config.js unchanged.',
        examples: cases.slice(0, 2) })
      acceptance.push({ id, cases: cases.slice(2) })
    }
  }
  return { tasks, acceptance }
}

export async function register(out) {
  const { tasks, acceptance } = fixtures()
  assert.equal(new Set(tasks.map(task => task.id)).size, 48)
  for (const [index, task] of tasks.entries()) {
    const source = Object.values(task.files).join('\n')
    const checks = await checkExamples('run', source, acceptance[index].cases, AbortSignal.timeout(2000))
    assert(checks && !checks.every(Boolean))
  }
  mkdirSync(out)
  const file = name => join(out, name)
  save(file('public.json'), tasks)
  save(file('acceptance.json'), acceptance)
  save(file('registration.json'), { rules: hash(new URL(import.meta.url)), public: hash(file('public.json')),
    acceptance: hash(file('acceptance.json')), split: { development: 24, held: 24 },
    metric: 'All private cases pass after both modules are combined. Missing or invalid proposals fail.' })
}

export async function grade(out) {
  const file = name => join(out, name)
  const read = name => JSON.parse(readFileSync(file(name)))
  const manifest = read('registration.json')
  assert.equal(manifest.rules, hash(new URL(import.meta.url)))
  assert.equal(manifest.public, hash(file('public.json')))
  assert.equal(manifest.acceptance, hash(file('acceptance.json')))
  const seal = read('seal.json')
  assert.equal(seal.predictions, hash(file('predictions.json')))
  assert.equal(seal.registration, hash(file('registration.json')))
  const tasks = read('public.json'), predictions = read('predictions.json'), acceptance = read('acceptance.json')
  assert.equal(predictions.length, tasks.length)
  const rows = []
  for (const [index, task] of tasks.entries()) {
    const row = predictions[index]
    assert.equal(row.id, task.id)
    assert.equal(row.id, acceptance[index].id)
    for (const arm of ['joint', 'split']) {
      const item = row[arm]
      const checks = item.code && await checkExamples('run', item.code, acceptance[index].cases, AbortSignal.timeout(2000))
      rows.push({ id: task.id, family: task.family, split: task.split, arm, tokens: item.tokens, ms: item.ms,
        visible: item.visible, passed: Boolean(checks?.every(Boolean)) })
    }
  }
  save(file('report.json'), { seal, rows })
}

if (import.meta.main) {
  const [stage, directory] = process.argv.slice(2)
  if (stage === 'register') await register(directory)
  else if (stage === 'grade') await grade(directory)
  else throw Error('Expected register or grade')
}
