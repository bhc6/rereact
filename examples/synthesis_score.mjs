import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { save } from '../native/policy.mjs'
import { compileScalar } from '../native/semantic.mjs'
import { arms, files, hosts, tasks, transfer } from './synthesis_trials.mjs'
import { evaluate } from './interface_score.mjs'
import { hash, lines } from './fix_docs.mjs'

const checks = {
  area: [[[-4, 3], -12], [[1, 0], 0], [[17, 5], 85]],
  net: [[[9, 15], -6], [[0, 0], 0], [[80, 23], 57]],
  distance: [[[6, 0], 36], [[-1, 6], 49], [[5, 3], 4]],
  label: [[['', 'z'], 'z'], [['blue', 'red'], 'redblue'], [['98', 'o'], 'o98']],
  badge: [[[''], ''], [['a b'], 'A B'], [['  Xy '], 'XY']],
  magnitude: [[[-9], 9], [[0], 0], [[25], 25]],
}

function correct({ index, changes, status, exhausted }) {
  if (status !== 0 || exhausted || Object.keys(changes).length !== 1) return false
  const task = tasks[index]
  const path = 'src/' + task.file
  const candidate = changes[path]
  if (!candidate) return false
  const [before, after] = files[path].split(task.source)
  if (!candidate.startsWith(before) || !candidate.endsWith(after)) return false
  const changed = candidate.slice(before.length, candidate.length - after.length)
  const prefix = task.source.split('return ')[0] + 'return '
  if (!changed.startsWith(prefix)) return false
  const compiled = compileScalar(changed)
  if (!compiled || !task.examples.every(([args, expected]) => compiled.evaluate(args) === expected)) return false
  if (!transfer.includes(task)) return evaluate(index, changed.slice(prefix.length)) === 'pass'
  return checks[task.name].every(([args, expected]) => compiled.evaluate(args) === expected)
}

const file = name => join(process.argv[2], name)
const seal = JSON.parse(readFileSync(file('seal.json')))
assert.equal(hash(file('protocol.json')), seal.protocol)
assert.equal(hash(file('events.jsonl')), seal.events)
const protocol = JSON.parse(readFileSync(file('protocol.json')))
for (const [name, digest] of Object.entries(protocol.files)) assert.equal(hash('examples/' + name + '.mjs'), digest)
assert.equal(hash('examples/synthesis_trials.mjs'), protocol.runner)
assert.equal(hash('native/semantic.mjs'), protocol.sources['semantic.mjs'])
const pending = new Set(tasks.flatMap((_, index) => hosts.flatMap(host => arms.map(arm => [index, host, arm].join('-')))))
const groups = {}
const details = []
for (const row of lines(file('events.jsonl'))) {
  const { key, host, arm, index } = row
  assert.equal(key, [index, host, arm].join('-'))
  assert.ok(pending.delete(key))
  assert.equal(hash(file(key + '.jsonl')), row.transcript)
  const pass = correct(row)
  const group = groups[host + '-' + arm] ??= { original: 0, transfer: 0, changes: 0, synthesized: 0,
    failedExit: 0, tokens: 0, ms: 0 }
  group[transfer.includes(tasks[index]) ? 'transfer' : 'original'] += Number(pass)
  group.changes += Number(Object.keys(row.changes).length > 0)
  group.synthesized += Number(row.events.some(event => event.kind === 'synthesis' && event.status === 'pass'))
  group.failedExit += Number(row.status !== 0 || Boolean(row.exhausted))
  group.tokens += row.tokens
  group.ms += row.ms
  details.push({ key, pass })
}
assert.equal(pending.size, 0)
save(file('report.json'), { seal, groups, details })
console.table(groups)
