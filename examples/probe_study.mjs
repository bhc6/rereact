import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { digest, save } from '../native/policy.mjs'
import { auditCandidates } from '../native/probes.mjs'
import { documentedCalls } from '../native/example-repair.mjs'
import { functionScope } from '../native/function-scope.mjs'
import { localChat } from '../native/local.mjs'
import { inputs, freeze } from './behavior_trials.mjs'
import { blind, hash, lines } from './fix_docs.mjs'

const prior = {
  'scope-a/run/events.jsonl': 'd48cfedf2c746cb22b3776a9d3af84823c145e768080f47fce8ca1c20038548c',
  'behavior-a/run/events.jsonl': '6aac21e20d13accba18371800f6c6beefed596a0f41ac840415bf42c2a758294',
  'contrast-node24-a/events.json': '1bd18504d09efb23d16493727a4c62984a7a7dd30a225040d54ee9a738668bcc',
  'recursive-node24-a/events.jsonl': 'e821a2c98e0f835c94a721f5e4ad0824689488015dc7e7eea0adc8286db54142',
}
const json = path => JSON.parse(readFileSync(path))
const [action, directory] = process.argv.slice(2)
const file = name => join(directory, name)
const arms = ['first', 'repeat', 'masked', 'resample', 'feedback', 'planned', 'local', 'combined',
  'extra', 'agreement', 'probes']
function registration() {
  for (const [path, expected] of Object.entries(prior)) assert.equal(hash(join('results', path)), expected)
  const frozen = freeze()
  for (const path of ['scope-a/run', 'behavior-a/run', 'recursive-node24-a']) {
    const protocol = json(join('results', path, 'protocol.json'))
    for (const key of ['node', 'weights', 'input']) assert.equal(protocol[key], frozen[key])
    const seal = json(join('results', path, 'seal.json'))
    assert.equal(seal.protocol, hash(join('results', path, 'protocol.json')))
    assert.equal(seal.events, prior[path + '/events.jsonl'])
  }
  for (const path of ['examples/probe_study.mjs', 'examples/recursive_score.mjs', 'examples/recursive_trials.mjs'])
    frozen.sources[path] = hash(path)
  return { ...frozen, study: 'JS docs-only development replay and independent probes', arms, prior,
    rounds: 2, seed: 820000, checkpoints: [0, 1, 2], exclusions: [] }
}

function tasks() {
  const [scope, behavior, local, recursive] = Object.keys(prior).map(path =>
    path.endsWith('.jsonl') ? lines(join('results', path)) : json(join('results', path)))
  assert.deepEqual([scope.length, behavior.length, local.length, recursive.length], [164, 328, 164, 164])
  return inputs().map(task => {
    const { index, source } = task
    const initial = scope[index]
    const pool = new Map()
    const add = code => {
      if (!code) return null
      pool.set(digest(code), code)
      return digest(code)
    }
    const selections = {}
    const record = (arm, selected, calls, candidates) => {
      const ids = [...new Set(candidates.filter(Boolean))]
      assert(!selected || ids.includes(selected))
      selections[arm] = { selected: selected ?? null, candidates: ids,
        tokens: calls.reduce((total, call) => total + call.tokens, 0),
        ms: calls.reduce((total, call) => total + call.ms, 0), calls: calls.length }
    }
    for (const arm of ['first', 'repeat', 'masked']) {
      const names = new Set(['first', arm])
      record(arm, initial.result.selected?.[arm], initial.calls.filter(call => names.has(call.arm)),
        [...names].map(name => add(initial.result.candidates?.[name]?.code)))
    }
    for (const arm of ['resample', 'feedback', 'planned']) {
      const events = arm === 'planned' ? [recursive[index]] : behavior.filter(row =>
        row.index === index && row.arm === (arm === 'feedback' ? 'evidence' : 'resample'))
      assert.equal(events.length, 1)
      const [event] = events
      assert.equal(event.index, index)
      record(arm, event.result.selected, [...task.costs, ...event.calls],
        [...selections.masked.candidates, ...event.result.steps.map(step => add(step.code))])
    }
    const repaired = add(local[index].candidate)
    record('local', repaired ?? selections.masked.selected, task.costs, [...selections.masked.candidates, repaired])
    selections.combined = repaired ? selections.local : selections.feedback
    return { index, source, pool, selections, add }
  })
}

async function evaluate(task, frozen, generate) {
  const { index, source, pool, selections, add } = task
  const spec = documentedCalls(source)
  const scope = functionScope(source)
  const baseline = selections.combined
  const picks = new Set([baseline.selected].filter(Boolean))
  const inspect = async () => auditCandidates({ name: spec.name, examples: spec.examples,
    candidates: [...picks].map(key => pool.get(key)) }, AbortSignal.timeout(10000))
  let audit
  if (scope && spec && spec.examples.length <= 16 && picks.size && pool.get(baseline.selected).length <= 9000) {
    audit = await inspect()
    if (['eligible', 'unknown', 'unsupported'].includes(audit.entries[0].status)) {
      for (let attempt = 0; attempt < frozen.rounds; attempt++) {
        const prompt = scope.prompt(true, { goal: 'Fix the bug according to the documentation.',
          approach: attempt ? 'Trace boundary cases and derive the general rule.' :
            'Use a simple independent implementation of the documented contract.' })
        const answer = await generate({ model: 'rereact-local', messages: [{ role: 'user', content: prompt }],
          ...frozen.sampling, seed: frozen.seed + index * frozen.rounds + attempt })
        const code = scope.merge(answer)
        if (code && code.length <= 9000) picks.add(add(code))
      }
      audit = await inspect()
    }
  }
  const eligible = audit?.entries.filter(entry => entry.status === 'eligible') ?? []
  function choose(properties) {
    if (eligible.length < 2 || eligible[0].hash !== baseline.selected) return baseline.selected
    const support = entry => eligible.filter(other => other.observations.every((value, position) =>
      value === entry.observations[position])).length
    return [...eligible].sort((left, right) => (properties && left.conflicts.length - right.conflicts.length) ||
      support(right) - support(left))[0].hash
  }
  return { index, audit, candidates: [...picks], extra: baseline.selected,
    agreement: choose(false), probes: choose(true) }
}

async function run() {
  const frozen = registration()
  mkdirSync(directory)
  save(file('protocol.json'), frozen)
  const memory = () => Number(execFileSync('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits',
    '-i', '0'], { windowsHide: true }).toString().trim())
  const gpu = { before: memory(), peak: 0 }
  const engine = await localChat('results/local-llm', 'results/local-llm/Qwen3-0.6B-Q8_0.gguf', { zeroDomain: true })
  try {
    for (const task of tasks()) {
      const calls = []
      const result = await evaluate(task, frozen, async request => {
        const start = performance.now()
        let response
        await engine.respond(request, { writeHead(status) { assert.equal(status, 200) },
          end(data) { response = JSON.parse(data) } }, AbortSignal.timeout(frozen.deadline), { external: true })
        const choice = response.choices[0]
        const reply = { content: choice.message.content, truncated: choice.finish_reason === 'length' }
        calls.push({ request: digest(JSON.stringify(request)), reply, tokens: response.usage.total_tokens,
          ms: Math.ceil(performance.now() - start) })
        return reply
      })
      appendFileSync(file('events.jsonl'), JSON.stringify({ calls, result }) + '\n', { flush: true })
      gpu.peak = Math.max(gpu.peak, memory())
      if (task.index % 16 === 15) console.log(task.index + 1, 'complete')
    }
  } finally {
    await engine.close()
    gpu.after = memory()
    save(file('memory.json'), gpu)
  }
  assert.deepEqual(frozen, registration())
  save(file('seal.json'), { protocol: hash(file('protocol.json')), events: hash(file('events.jsonl')),
    memory: hash(file('memory.json')) })
}

async function score() {
  const frozen = registration()
  assert.deepEqual(frozen, json(file('protocol.json')))
  const seal = json(file('seal.json'))
  assert.deepEqual(seal, { protocol: hash(file('protocol.json')), events: hash(file('events.jsonl')),
    memory: hash(file('memory.json')) })
  const events = lines(file('events.jsonl'))
  const tests = tasks()
  assert.equal(events.length, tests.length)
  for (const task of tests) {
    const { calls, result } = events[task.index]
    let cursor = 0
    const replay = await evaluate(task, frozen, request => {
      const call = calls[cursor++]
      assert.equal(call.request, digest(JSON.stringify(request)))
      return call.reply
    })
    assert.equal(cursor, calls.length)
    assert.deepEqual(JSON.parse(JSON.stringify(replay)), result)
    for (const arm of ['extra', 'agreement', 'probes']) {
      const prior = task.selections.combined
      task.selections[arm] = { selected: result[arm], candidates: [...new Set([...prior.candidates, ...result.candidates])],
        calls: prior.calls + calls.length, ms: prior.ms + calls.reduce((sum, item) => sum + item.ms, 0),
        tokens: prior.tokens + calls.reduce((sum, item) => sum + item.tokens, 0) }
    }
  }
  const { verifyDocs } = await import('./fix_docs_score.mjs')
  const { dataset } = await import('./fix_tasks.mjs')
  const { comparison } = await import('./behavior_score.mjs')
  const { checkExamples } = await import('../native/example-check.mjs')
  const data = dataset('results/humanevalpack-fix-js.jsonl')
  assert.equal(digest(blind(data)), frozen.input)
  const cwd = realpathSync.native('results/fix-docs164')
  assert.equal(hash(join(cwd, 'node_modules/js-md5/src/md5.js')), 'e2d6d6818e2d63adc7c7e7aa13e445cd2c65da05f313ea6c9f54ee4e35733f0f')
  const rows = [], summary = {}
  for (const { index, selections, pool, source } of tests) {
    const sample = data[index]
    assert(verifyDocs(cwd, sample, sample.prompt + sample.canonical_solution))
    const cache = new Map()
    const pass = key => {
      if (!key) return false
      if (!cache.has(key)) cache.set(key, verifyDocs(cwd, sample, pool.get(key)))
      return cache.get(key)
    }
    const spec = documentedCalls(source)
    for (const arm of arms) {
      const { selected, candidates, calls, tokens, ms } = selections[arm]
      const delivered = pass(selected)
      const checked = Boolean(selected && spec && (await checkExamples(spec.name, pool.get(selected),
        spec.examples, AbortSignal.timeout(2000)))?.every(Boolean))
      const stats = { delivered, possible: candidates.some(pass), checked, falsePass: checked && !delivered,
        calls, tokens, ms }
      const sums = summary[arm] ??= {}
      for (const [name, value] of Object.entries(stats)) sums[name] = (sums[name] ?? 0) + Number(value)
      rows.push({ id: sample.task_id, arm, ...stats })
    }
  }
  const comparisons = arms.filter(arm => arm !== 'probes').map(arm => comparison(rows, 'probes', arm))
  const coverage = { sampled: events.filter(item => item.calls.length).length,
    disputed: events.filter(item => item.result.audit?.differing.length).length,
    changed: events.filter(item => item.result.probes !== item.result.extra).length }
  save(file('report.json'), { seal, summary, coverage, comparisons, rows })
  console.table(summary)
  console.log(coverage)
}

if (action === 'run') await run()
else if (action === 'score') await score()
else if (action === 'check') console.log(registration().count, tasks().length)
else throw Error('Expected run, score or check')
