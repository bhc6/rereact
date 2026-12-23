import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { digest, save } from '../native/policy.mjs'
import { hash, weightHash } from './fix_docs.mjs'

const measures = [
  ['minimum', items => Math.min(...items)],
  ['maximum', items => Math.max(...items)],
  ['product', items => items.reduce((total, value) => total * value, 1)],
]
const scope = [
  ['of each full sliding window of width elements, advancing one element', (values, width) =>
    values.slice(width - 1).map((_, index) => values.slice(index, index + width))],
  ['of each nonempty prefix in increasing length order', values =>
    values.map((_, index) => values.slice(0, index + 1))],
  ['of each nonempty suffix in decreasing length order', values =>
    values.map((_, index) => values.slice(index))],
  ['of consecutive disjoint batches of width elements including any incomplete final batch', (values, width) =>
    values.flatMap((_, index) => index % width ? [] : [values.slice(index, index + width)])],
]
const directory = process.argv[2]
mkdirSync(directory)
const tasks = [], acceptance = []
const visible = [[2, -7, 1, 0, 9, -3, 4], [-5, 1, 8, -1, 2, -6, 3, 1]]
const hidden = [[], [0], [-3], [3, -9], [-3, 2, 1], [2, 1, 0, -1], [9, 9, -9, -9, 3, 3],
  [-2, 4, -8, 2, 9, -6, 6, 7, -1], [3, 3, 3, 3, 3], [-4, -5, -7, -2, -3, -1, -9]]
for (const [description, split] of scope) for (const [label, measure] of measures) {
  const goal = 'Subtract bias from every integer. Then in aggregate, return the ' + label + ' ' + description + '.'
  const id = digest(goal).slice(0, 16)
  const files = { 'settings.js': 'const bias = 2\nconst width = 3',
    'service.js': 'function run(data) { return aggregate(data.map(item => item + bias)) }',
    'measure.js': 'function aggregate(sequence) { return sequence.slice(1) }' }
  const cases = inputs => inputs.map(values => ({ args: [values], value: split(values.map(item => item - 2), 3).map(measure) }))
  tasks.push({ id, family: description, split: 'diagnostic', goal, files, examples: cases(visible) })
  acceptance.push({ id, cases: cases(hidden) })
}
assert.equal(new Set(tasks.map(task => task.id)).size, 12)
save(join(directory, 'acceptance.json'), acceptance)
const sources = ['native/pipeline.mjs', 'native/lifting.mjs', 'native/example-check.mjs',
  'examples/discovery_modules.mjs', 'examples/pipeline_workspace.mjs', 'examples/pipeline_score.mjs']
const registration = { rules: hash(new URL(import.meta.url)), acceptance: hash(join(directory, 'acceptance.json')),
  sources: Object.fromEntries(sources.map(path => [path, hash(path)])), weights: weightHash,
  arms: process.argv[3] === '--challenge' ? ['local', 'challenge'] :
    process.argv[3] === '--compare' ? ['extra', 'local', 'isolated'] :
    process.argv[3] === '--fallback' ? ['lifting', 'fallback'] :
    process.argv[3] === '--active' ? ['lifting', 'active'] : ['deferred', 'lifting'], rounds: 8, exclusions: [] }
for (const arm of registration.arms) {
  const root = join(directory, arm)
  mkdirSync(root)
  save(join(root, 'public.json'), tasks)
  save(join(root, 'registration.json'), { ...registration, public: hash(join(root, 'public.json')) })
}
const copies = registration.arms.map(arm => readFileSync(join(directory, arm, 'registration.json')))
for (const copy of copies.slice(1)) assert.deepEqual(copy, copies[0])
