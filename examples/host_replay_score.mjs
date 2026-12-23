import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { save } from '../native/policy.mjs'
import { inputs } from './diagnostic_tasks.mjs'
import { evaluate } from './interface_score.mjs'
import { hash, lines } from './fix_docs.mjs'

export function grade(index, host, choice) {
  const calls = choice.message.tool_calls ?? []
  if (choice.finish_reason === 'length') return { status: 'truncated' }
  if (calls.length !== 1 || calls[0].function.name !== 'edit') return { status: 'other' }
  const args = JSON.parse(calls[0].function.arguments)
  const pi = host === 'pi'
  const edit = pi && args.edits?.length === 1 ? args.edits[0] : undefined
  const path = pi ? args.path : args.file_path
  const before = pi ? edit?.oldText : args.old_string
  const after = pi ? edit?.newText : args.new_string
  if (!before || typeof before !== 'string' || typeof after !== 'string') return { status: 'shape' }
  const task = inputs[index]
  const original = task.source + '\n'
  const result = { edit: true, unchanged: before === after, numbered: /^\d+: /m.test(before) }
  if (path !== 'src/' + task.file) return { ...result, status: 'path' }
  if (original.split(before).length !== 2) return { ...result, status: 'anchor' }
  if (result.unchanged) return { ...result, status: 'noop' }
  const candidate = original.replace(before, () => after)
  const prefix = task.source.split('return ')[0] + 'return '
  const status = candidate.startsWith(prefix) ? evaluate(index, candidate.slice(prefix.length).trimEnd()) : 'unsupported'
  return { ...result, changed: true, status }
}

function report(directory, delivery) {
  const file = name => join(directory, name)
  const json = name => JSON.parse(readFileSync(file(name)))
  const seal = json('seal.json')
  assert.equal(seal.protocol, hash(file('protocol.json')))
  assert.equal(seal.events, hash(file('events.jsonl')))
  const protocol = json('protocol.json')
  assert.equal(protocol.fixture, hash('examples/diagnostic_tasks.mjs'))
  assert.equal(protocol.sources['semantic.mjs'], hash('native/semantic.mjs'))
  const pending = new Set(inputs.flatMap((_, index) => ['dsh', 'pi'].flatMap(host =>
    protocol.arms.map(arm => [index, host, arm].join('-')))))
  const summary = {}, details = []
  const recovery = {}, search = {}
  for (const { key, arm, response, inferences, reviews, ms } of lines(file('events.jsonl'))) {
    assert(pending.delete(key + '-' + arm))
    const [index, host] = key.split('-')
    const result = grade(Number(index), host, response.choices[0])
    const attempts = reviews.filter(event => event.kind === 'edit-review')
    for (const event of attempts.filter(item => item.search)) {
      const branch = event.search
      assert.equal(branch.mode, arm)
      const counters = search[host + '-' + arm] ??= { tasks: 0, calls: 0, format: 0, duplicate: 0,
        failedCheck: 0, newBehavior: 0, improved: 0, passed: 0, unverified: 0 }
      counters.tasks++
      counters.calls += branch.nodes.length
      counters.passed += Number(branch.stop === 'pass' && result.status === 'pass')
      counters.unverified += Number(branch.stop === 'unverified')
      for (const node of branch.nodes) {
        if (node.status === 'format' || node.status === 'duplicate') counters[node.status]++
        if (node.status === 'counterexample') counters.failedCheck++
        if (node.newBehavior) counters.newBehavior++
        if (node.improved) counters.improved++
      }
    }
    const stats = recovery[host + '-' + arm] ??= { mapped: 0, retries: 0, distinct: 0, accepted: 0, passed: 0 }
    stats.mapped += Number(attempts.some(event => event.numbered))
    stats.retries += Number(attempts.some(event => event.span))
    stats.distinct += Number(attempts.some(event => event.span?.attempted))
    stats.accepted += Number(attempts.some(event => event.span?.accepted))
    stats.passed += Number(result.status === 'pass' && attempts.some(event => event.span?.accepted))
    details.push({ key, arm, ...result })
    const row = summary[host + '-' + arm] ??= { edit: 0, reviewed: 0, unchanged: 0, numbered: 0, changed: 0,
      pass: 0, unsupported: 0, truncated: 0, inferences: 0, tokens: 0, ms: 0 }
    for (const metric of ['edit', 'unchanged', 'numbered', 'changed']) row[metric] += Number(Boolean(result[metric]))
    for (const status of ['pass', 'unsupported', 'truncated']) row[status] += Number(result.status === status)
    row.reviewed += Number(reviews.some(event => event.kind === 'edit-review'))
    row.inferences += inferences
    row.tokens += response.usage.total_tokens
    row.ms += ms
  }
  assert.equal(pending.size, 0)
  let applied
  if (delivery) {
    const read = name => join(delivery, name)
    const delivered = JSON.parse(readFileSync(read('seal.json')))
    assert.equal(hash(read('protocol.json')), delivered.protocol)
    assert.equal(JSON.parse(readFileSync(read('protocol.json'))).replay, hash(file('seal.json')))
    assert.deepEqual(delivered.rows.map(row => row.key),
      details.filter(item => item.changed).map(item => item.key + '-' + item.arm))
    for (const row of delivered.rows) {
      assert.equal(hash(read(row.key + '.jsonl')), row.transcript)
      assert.equal(hash(read(row.key + '.json')), row.request)
      assert.equal(row.applied, true, row.key + ' did not apply exactly')
    }
    applied = { count: delivered.rows.length, seal: hash(read('seal.json')) }
  }
  save(file('report.json'), { seal, scorer: hash(new URL(import.meta.url)), evaluator: hash('examples/interface_score.mjs'),
    applied, summary, recovery, search, details })
  console.table(summary)
  console.table(recovery)
  if (Object.keys(search).length) console.table(search)
  if (applied) console.log('Confirmed host edits', applied.count)
}
if (import.meta.main) report(process.argv[2], process.argv[3])
