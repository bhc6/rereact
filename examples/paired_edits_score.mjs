import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { digest, save } from '../native/policy.mjs'
import { hash, lines } from './fix_docs.mjs'
import { cases, assess } from './loop_cases.mjs'
import { extra } from './loop_score.mjs'
import { applyEdits, candidate, json } from './loop_capture.mjs'
import { protocol } from './paired_edits.mjs'

export function validatePairs(frozen, events, inputs) {
  const pending = new Set(frozen.rows.flatMap(({ key }) => frozen.seeds.flatMap(seed =>
    Object.keys(frozen.arms).map(arm => [key, seed, arm].join(':')))))
  const initial = new Map()
  for (const row of events) {
    const { key, seed, arm } = row
    assert(pending.delete([key, seed, arm].join(':')))
    const request = { ...inputs[key], seed, temperature: frozen.temperature, stream: false,
      max_tokens: frozen.output, max_completion_tokens: frozen.output }
    assert.equal(row.input, digest(JSON.stringify(request)))
    const pair = key + ':' + seed
    if (arm === 'native') initial.set(pair, digest(JSON.stringify(row.response)))
    assert(initial.has(pair) && row.initial === initial.get(pair))
    const policy = frozen.arms[arm]
    for (const { search } of row.reviews.filter(event => event.search)) {
      assert.equal(search.mode, policy.mode)
      assert.equal(search.rounds, policy.rounds)
      assert(search.nodes.length <= policy.rounds)
      for (const [index, node] of search.nodes.entries()) {
        assert.equal(node.thoughtBudget, policy.thoughtTokens)
        if (arm === 'independent') assert.equal(node.previous, undefined)
        assert.equal(Boolean(node.fresh), arm === 'contract' && index % 2 === 1)
        if (node.fresh) assert.equal(node.previous, undefined)
      }
    }
    assert(Number.isSafeInteger(row.tokens) && row.tokens >= 0 && row.ms >= 0)
  }
  assert.equal(pending.size, 0)
}

async function score(control, directory) {
  const file = name => join(directory, name)
  const seal = json(file('seal.json'))
  for (const [name, path] of Object.entries({ events: 'events.jsonl', memory: 'memory.json', protocol: 'protocol.json' }))
    assert.equal(seal[name], hash(file(path)))
  const frozen = json(file('protocol.json'))
  const contrast = Boolean(frozen.arms.contract)
  assert.deepEqual(frozen, protocol(control, contrast))
  const events = lines(file('events.jsonl'))
  const inputs = Object.fromEntries(frozen.rows.map(({ key }) => [key, json(join(control, key + '.json'))]))
  validatePairs(frozen, events, inputs)
  const deliveryFile = file('deliveries.json')
  if (!existsSync(deliveryFile)) await applyEdits(directory, events)
  const deliveries = new Map(json(deliveryFile).map(row => [row.id, row]))
  const results = [], summary = {}
  for (const row of events) {
    const { key, arm, seed, tokens, ms } = row
    const [index, host] = key.split('-')
    const edit = candidate(key, row.response)
    const eligible = !row.stop && tokens <= frozen.tokens && ms <= frozen.ms
    let applied = false, passed = false
    if (edit) {
      const id = digest(JSON.stringify([key, edit.params]))
      const delivery = deliveries.get(id)
      assert(delivery && delivery.transcript === hash(file(id + '.jsonl')))
      applied = delivery.applied && delivery.actual === digest(edit.code)
      const task = cases[index]
      const verdict = await assess(task, edit.code, [...task.visible, ...extra[index]], AbortSignal.timeout(3000))
      passed = eligible && applied && verdict.status === 'pass'
    }
    const search = row.reviews.find(item => item.search)?.search
    const stats = summary[host + '-' + arm] ??= { total: 0, search: 0, proposed: 0, applied: 0,
      passed: 0, failedDelivery: 0, stopped: 0, tokens: 0, ms: 0, inferences: 0 }
    stats.total++
    stats.search += Number(Boolean(search))
    stats.proposed += Number(Boolean(edit))
    stats.applied += Number(applied)
    stats.passed += Number(passed)
    stats.failedDelivery += Number(applied && !passed)
    stats.stopped += Number(!eligible)
    stats.tokens += tokens
    stats.ms += ms
    stats.inferences += row.inferences
    results.push({ key, arm, seed, eligible, applied, passed })
  }
  const paired = {}
  for (const arm of contrast ? ['native', 'dialogue'] : ['native', 'independent', 'dialogue']) {
    const other = contrast ? 'contract' : arm === 'dialogue' ? 'thought' : 'dialogue'
    const counts = paired[other + '-vs-' + arm] = { wins: 0, losses: 0, ties: 0 }
    for (const row of results.filter(item => item.arm === arm)) {
      const match = results.find(item => item.arm === other && item.key === row.key && item.seed === row.seed)
      counts[row.passed === match.passed ? 'ties' : row.passed ? 'losses' : 'wins']++
    }
  }
  save(file('report.json'), { seal, deliveries: hash(deliveryFile), summary, paired, results })
  console.table(summary)
  console.table(paired)
}

if (import.meta.main) await score(process.argv[2], process.argv[3])
