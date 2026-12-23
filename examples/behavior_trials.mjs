import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { behaviorSearch } from '../native/behavior.mjs'
import { documentedCalls } from '../native/example-repair.mjs'
import { checkExamples } from '../native/example-check.mjs'
import { functionScope } from '../native/function-scope.mjs'
import { localChat } from '../native/local.mjs'
import { digest, save } from '../native/policy.mjs'
import { hash, lines } from './fix_docs.mjs'
import { protocol as scopeProtocol } from './scope_trials.mjs'

const base = 'results/scope-a/run/events.jsonl'
const input = 'results/fix-docs164/input.jsonl'
const runtime = 'results/local-llm'
const model = join(runtime, 'Qwen3-0.6B-Q8_0.gguf')
const rounds = 4

export function freeze() {
  const protocol = scopeProtocol()
  const events = hash(base)
  assert.equal(events, 'd48cfedf2c746cb22b3776a9d3af84823c145e768080f47fce8ca1c20038548c')
  for (const path of ['examples/behavior_trials.mjs', 'examples/behavior_score.mjs'])
    protocol.sources[path] = hash(path)
  return { ...protocol, events, arms: ['resample', 'evidence'], rounds, checkpoints: [0, 1, 2, 4] }
}

export function inputs() {
  const prior = lines(base)
  const sources = lines(input)
  assert.equal(sources.length, 164)
  assert.equal(prior.length, sources.length)
  return sources.map(({ source }, index) => {
    assert.equal(prior[index].index, index)
    return initialTask(source, prior[index])
  })
}

export function initialTask(source, { index, result, calls }) {
  const arms = ['first', 'masked']
  const initial = arms.map(arm => result.candidates?.[arm]).filter(item => item?.code)
  const selected = initial.find(item => item.hash === result.selected?.masked)
  assert.equal(selected?.hash ?? null, result.selected?.masked ?? null)
  return { index, source, initial, selected, costs: calls.filter(call => arms.includes(call.arm))
    .map(({ tokens, ms }) => ({ tokens, ms })) }
}

export async function branch(task, arm, generate, signal) {
  const { index, source, initial } = task
  const spec = documentedCalls(source)
  const scope = functionScope(source)
  let best = task.selected
  const steps = []
  const finish = stop => ({ stop, steps, selected: best?.hash ?? null })
  if (!scope || !spec || spec.examples.length > 16) return finish('unsupported')
  if (best?.checks?.every(Boolean)) return finish('already-passed')
  const search = behaviorSearch()
  const seen = new Set(initial.map(item => item.hash))
  const observe = checks => checks && search.observe(checks.map((pass, position) => {
    const feedback = JSON.stringify(spec.examples[position])
    return { status: pass ? 'pass' : 'fail', feedback: feedback.length <= 1024 ? feedback : '' }
  }))
  for (const item of initial) if (item !== best) observe(item.checks)
  observe(best?.checks)
  for (let step = 0; step < rounds; step++) {
    signal.throwIfAborted()
    const plan = arm === 'evidence' ? search.next() : undefined
    const prompt = scope.prompt(true, { goal: 'Fix the bug according to the documentation.',
      ...(plan && { approach: plan.instruction, failedRequirement: plan.counterexample }) })
    const request = { model: 'rereact-local', messages: [{ role: 'user', content: prompt }],
      seed: 640000 + index * 8 + step, max_tokens: 512, temperature: 0.6, top_p: 0.95 }
    const reply = await generate(request)
    signal.throwIfAborted()
    const code = scope.merge(reply)
    const item = { approach: plan?.approach, status: 'invalid', selected: best?.hash ?? null }
    steps.push(item)
    if (reply.timeout) return finish('timeout')
    if (!code) continue
    const key = digest(code)
    if (seen.has(key)) { item.status = 'duplicate'; continue }
    seen.add(key)
    const checks = await checkExamples(spec.name, code, spec.examples, signal)
    signal.throwIfAborted()
    Object.assign(item, { code, hash: key, checks, ...observe(checks) })
    if (!checks) { item.status = 'unknown'; continue }
    const passed = checks.every(Boolean)
    const improves = best?.checks && best.checks.every((value, position) => !value || checks[position]) &&
      checks.some((value, position) => value && !best.checks[position])
    if (passed || improves || !best) {
      best = item
      item.selected = key
    }
    item.status = passed ? 'pass' : improves ? 'improved' : 'failed'
    if (passed) return finish('pass')
  }
  return finish('budget')
}

async function run(directory) {
  const file = name => join(directory, name)
  const protocol = freeze()
  const tasks = inputs()
  mkdirSync(directory)
  save(file('protocol.json'), protocol)
  const memory = () => Number(execFileSync('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits', '-i', '0'],
    { windowsHide: true }).toString().trim())
  const gpu = { before: memory(), peakSample: 0 }
  const engine = await localChat(runtime, model, { zeroDomain: true })
  try {
    for (const task of tasks) {
      const index = task.index
      const arms = index % 2 ? [...protocol.arms].reverse() : protocol.arms
      for (const arm of arms) {
        const calls = []
        const result = await branch(task, arm, async request => {
          const signal = AbortSignal.timeout(protocol.deadline)
          let response
          const start = performance.now()
          try {
            await engine.respond(request, { writeHead(status) { assert.equal(status, 200) },
              end(data) { response = JSON.parse(data) } }, signal, { external: true })
          } catch (error) {
            if (!signal.aborted) throw error
          }
          const choice = response?.choices[0]
          const reply = choice ? { content: choice.message.content, truncated: choice.finish_reason === 'length',
            calls: choice.message.tool_calls } : { timeout: true, truncated: true }
          calls.push({ request: digest(JSON.stringify(request)), reply, tokens: response?.usage.total_tokens ?? null,
            ms: Math.ceil(performance.now() - start) })
          return reply
        }, new AbortController().signal)
        appendFileSync(file('events.jsonl'), JSON.stringify({ index, arm, calls, result }) + '\n', { flush: true })
      }
      if (index % 8 === 0) gpu.peakSample = Math.max(gpu.peakSample, memory())
      if ((index + 1) % 16 === 0) console.log(index + 1, 'complete')
    }
  } finally {
    await engine.close()
    gpu.after = memory()
    save(file('memory.json'), gpu)
  }
  assert.deepEqual(protocol, freeze())
  save(file('seal.json'), { protocol: hash(file('protocol.json')), events: hash(file('events.jsonl')), memory: hash(file('memory.json')) })
}

if (import.meta.main) await run(process.argv[2])
