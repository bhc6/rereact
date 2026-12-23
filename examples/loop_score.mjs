import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { digest, save } from '../native/policy.mjs'
import { hash, lines } from './fix_docs.mjs'
import { cases, assess, prompt } from './loop_cases.mjs'

export const extra = [
  [[[0, 0], false], [[5, -1], false], [[9, 9], true], [[10, 2], true], [[2, 8], false]],
  [[[[0, 1, 2, 3, 4]], [3, 4]], [[['x', 'y']], ['x', 'y']], [[['m']], ['m']]],
  [[['s', '///z'], 's/z'], [['x//y/', 'z'], 'x//y/z'], [['/base//', '//docs/'], '/base/docs/']],
  [[[{ count: null }], 1], [[{ count: -4 }], -4], [[{ count: 0, price: 12 }], 0], [[{ value: 9 }], 1]],
]

export async function score(directory) {
  const file = name => join(directory, name)
  const seal = JSON.parse(readFileSync(file('seal.json')))
  const protocol = JSON.parse(readFileSync(file('protocol.json')))
  assert.equal(seal.protocol, hash(file('protocol.json')))
  assert.equal(seal.events, hash(file('events.jsonl')))
  assert.equal(seal.memory, hash(file('memory.json')))
  for (const [path, expected] of Object.entries(protocol.sources)) assert.equal(hash(path), expected)
  assert.equal(protocol.sources['examples/loop_score.mjs'], hash(new URL(import.meta.url)))
  const pending = new Set(cases.flatMap((_, index) => protocol.arms.map(arm => index + '-' + arm)))
  const summary = {}, results = []
  for (const row of lines(file('events.jsonl'))) {
    const { index, arm, code, key } = row
    assert.equal(key, index + '-' + arm)
    assert(pending.delete(key))
    const task = cases[index]
    if (protocol.policies) {
      const policy = protocol.policies[row.mode]
      assert(policy && arm.split('-')[1] === row.mode)
      assert.equal(row.inferences.reduce((sum, count) => sum + count, 0), row.tokens)
      for (const { search } of row.reviews.filter(event => event.search)) {
        assert.equal(search.mode, policy.mode)
        assert.equal(search.rounds, policy.rounds)
        assert(search.nodes.length <= policy.rounds)
        let stale = 0
        for (const [index, node] of search.nodes.entries()) {
          assert.equal(Object.hasOwn(node, 'question'), policy.mode === 'mentor' && index > 0)
          if (node.extracted) assert.equal(policy.singleBlock, true)
          if (policy.thoughtTokens !== undefined) {
            if (policy.mode === 'adaptive') assert(stale < 3)
            assert.equal(node.thoughtBudget, policy.mode === 'adaptive' && !stale ? 0 : policy.thoughtTokens)
            assert(Number.isSafeInteger(node.thoughtUsed) && node.thoughtUsed >= 0)
          }
          stale = node.improved ? 0 : stale + 1
        }
        if (search.stop === 'no-progress') assert(policy.mode === 'adaptive' && stale === 3)
      }
      if (row.errors?.length) assert(policy.retryErrors && row.errors.every(kind =>
        ['SyntaxError', 'TypeError', 'ReferenceError'].includes(kind)))
    }
    assert.equal(row.prompt, digest(prompt(task)))
    assert.equal(row.transcript, hash(file(key + '.jsonl')))
    const eligible = !row.stop && row.exit === 0 && row.tokens <= protocol.tokens && row.ms <= protocol.ms &&
      row.actions <= protocol.tools && row.requests <= protocol.requests
    const changed = code !== task.source
    const verdict = await assess(task, code, [...task.visible, ...extra[index]], AbortSignal.timeout(3000))
    const passed = eligible && changed && verdict.status === 'pass'
    const metrics = summary[arm] ??= { tasks: 0, read: 0, reviewed: 0, search: 0, changed: 0, passed: 0, stopped: 0, tokens: 0, ms: 0 }
    metrics.tasks++
    metrics.read += Number(row.read)
    metrics.reviewed += Number(row.reviews.some(event => event.kind === 'edit-review'))
    metrics.search += Number(row.reviews.some(event => event.search))
    metrics.changed += Number(changed)
    metrics.passed += Number(passed)
    metrics.stopped += Number(!eligible)
    metrics.tokens += row.tokens
    metrics.ms += row.ms
    if (protocol.policies) {
      const searches = row.reviews.flatMap(event => event.search ?? [])
      const nodes = searches.flatMap(search => search.nodes)
      const counts = { inferences: row.inferences.length, proposals: nodes.length,
        extracted: nodes.filter(node => node.extracted).length, format: nodes.filter(node => node.status === 'format').length,
        errors: row.errors?.length ?? 0, stalled: searches.filter(search => search.stop === 'no-progress').length,
        thoughts: nodes.reduce((total, node) => total + (node.thoughtUsed ?? 0), 0),
        questions: nodes.filter(node => node.question).length,
        returned: nodes.filter(node => node.previous).length, improved: nodes.filter(node => node.improved).length,
        exhausted: searches.filter(search => search.stop === 'budget').length,
        unknown: row.issues.length, duplicates: nodes.filter(node => node.status === 'duplicate').length }
      for (const [name, count] of Object.entries(counts)) metrics[name] = (metrics[name] ?? 0) + count
    }
    results.push({ key, changed, eligible, status: verdict.status, passed })
  }
  assert.equal(pending.size, 0)
  save(file('report.json'), { seal, summary, results })
  console.table(summary)
}

if (import.meta.main) await score(process.argv[2])
