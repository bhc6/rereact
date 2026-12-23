import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { digest, save } from '../native/policy.mjs'
import { tasks } from './contract_cases.mjs'
import { assess } from './loop_cases.mjs'
import { extra } from './loop_score.mjs'
import { hash, lines } from './fix_docs.mjs'
import { freeze } from './contract_trials.mjs'

export const held = [...extra,
  [[[['x', '', '  z ', '', 'x']], ['x', '  z ', 'x']], [[['', '', '']], []]],
  [[[-17, 4], 3], [[0, 7], 0], [[13, 5], 3], [[-9, 1], 0]],
  [[[{ a: 0, b: 0 }, 0], 'a'], [[{ a: null, b: false }, false], 'b'], [[{ x: 1 }, 7], null]],
  [[[[0, 0, -1, -1, 0]], [0, -1, 0]], [[[4]], [4]], [[[2, 4, 4, 2, 4]], [2, 4, 2, 4]]],
]

async function score(directory) {
  const file = name => join(directory, name)
  const json = name => JSON.parse(readFileSync(file(name)))
  const seal = json('seal.json')
  for (const name of ['events', 'protocol', 'memory'])
    assert.equal(seal[name], hash(file(name === 'events' ? name + '.jsonl' : name + '.json')))
  const protocol = json('protocol.json')
  assert.deepEqual(protocol, freeze(protocol.boundary))
  const pending = new Set(tasks.flatMap((_, index) => protocol.seeds.flatMap(seed =>
    protocol.arms.map(arm => [index, seed, arm].join('-')))))
  const starts = new Map(), summary = {}, results = []
  for (const row of lines(file('events.jsonl'))) {
    const { index, seed, arm, calls, solution, trace } = row
    assert(pending.delete([index, seed, arm].join('-')))
    const task = tasks[index]
    const pair = index + '-' + seed
    const first = calls[0] && [calls[0].key, calls[0].output]
    if (starts.has(pair)) assert.deepEqual(starts.get(pair), first)
    starts.set(pair, first)
    assert.equal(row.tokens, calls.reduce((sum, item) => sum + item.tokens, 0))
    assert(calls.length <= protocol.rounds + 4)
    if (!row.stop) {
      assert.equal(row.solveCalls, solution.attempts.length)
      assert(row.solveCalls <= protocol.rounds)
      assert(row.tokens <= protocol.tokens && row.ms <= protocol.ms)
      if (solution.candidate) {
        assert.equal(trace.candidate, digest(solution.candidate))
        assert.equal(solution.attempts.at(-1).candidate, digest(solution.candidate.trim()))
      }
      if (row.suggestion) assert.equal(trace.suggestion, digest(row.suggestion))
    }
    const check = async code => Boolean(code && !row.stop && code.startsWith(task.signature) &&
      (await assess(task, code, [...task.visible, ...held[index]], AbortSignal.timeout(3000))).status === 'pass')
    const passed = await check(solution?.candidate)
    const revised = row.suggestion ? await check(row.suggestion) : passed
    const conflict = Boolean(trace?.probes.some(item => item.mismatch))
    const stats = summary[task.split + '-' + arm] ??= {}
    const counts = { total: 1, first: passed && row.solveCalls === 1, visible: Boolean(solution?.candidate), passed,
      alerts: conflict, falseAlerts: conflict && passed, detected: conflict && !passed,
      repairs: revised && !passed, regressions: passed && !revised, stopped: Boolean(row.stop),
      solveTokens: calls.slice(0, row.solveCalls).reduce((sum, item) => sum + item.tokens, 0),
      tokens: row.tokens, ms: row.ms }
    for (const [key, value] of Object.entries(counts)) stats[key] = (stats[key] ?? 0) + Number(value)
    results.push({ index, seed, arm, passed, revised, conflict, status: trace?.status ?? row.stop ?? solution.stop })
  }
  assert.equal(pending.size, 0)
  save(file('report.json'), { seal, summary, results })
  console.table(summary)
}

if (import.meta.main) await score(process.argv[2])
