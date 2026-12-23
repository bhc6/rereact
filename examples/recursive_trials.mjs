import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { localChat } from '../native/local.mjs'
import { functionScope } from '../native/function-scope.mjs'
import { documentedCalls } from '../native/example-repair.mjs'
import { checkExamples } from '../native/example-check.mjs'
import { digest, save } from '../native/policy.mjs'
import { hash } from './fix_docs.mjs'
import { freeze, inputs } from './behavior_trials.mjs'

const runtime = 'results/local-llm'
const weights = join(runtime, 'Qwen3-0.6B-Q8_0.gguf')
const approaches = [
  'derive a general invariant from the contract and trace one failing example',
  'use a direct reference algorithm and check empty, singleton and boundary inputs',
  'work backwards from the required output and preserve ordering and multiplicity',
  'separate parsing, state updates and result construction, then check each stage',
]

function planItems(value) {
  if (typeof value !== 'string') return []
  const items = value.trim().split(/\r?\n+/).map(line => line
    .replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').replace(/\s+/g, ' ').trim())
    .filter(item => item && item.length <= 240 && !/[{}<>`]/.test(item))
  return [...new Set(items)].slice(0, 2)
}

export function protocol() {
  const { input, events, weights, node, sources, count, deadline } = freeze()
  for (const path of ['examples/recursive_trials.mjs', 'examples/recursive_score.mjs', 'examples/recursive_compare.mjs'])
    sources[path] = hash(path)
  return { study: 'HumanEvalFix JS recursive planning retest', input, events, weights, node, sources,
    count, deadline, rounds: approaches.length, plannerTokens: 192, solverTokens: 512 }
}

function requestFor(task, { kind, index, prompt }, frozen) {
  return { model: 'rereact-local', messages: [{ role: 'user', content: prompt }],
    seed: 720000 + task.index * 16 + index * 2 + (kind === 'solve' ? 1 : 0),
    max_tokens: kind === 'plan' ? frozen.plannerTokens : frozen.solverTokens,
    temperature: kind === 'plan' ? 0 : 0.6, top_p: 0.95 }
}

export async function branch(task, frozen, generate, signal) {
  const scope = functionScope(task.source)
  const spec = documentedCalls(task.source)
  let best = task.selected
  const seen = new Set(task.initial.map(item => item.hash))
  const steps = []
  const plans = []
  const finish = stop => ({ stop, selected: best?.hash ?? null, steps, state: {
    candidates: [...seen], plans: plans.map(plan => plan.hash),
    verified: best?.checks?.every(Boolean) ? [best.hash] : [],
    remaining: frozen.rounds - steps.length } })
  if (!scope || !spec || spec.examples.length > 16) return finish('unsupported')
  if (best?.checks?.every(Boolean)) return finish('already-passed')
  const invoke = details => generate(details.kind, requestFor(task, details, frozen))
  for (let index = 0; index < frozen.rounds; index++) {
    signal.throwIfAborted()
    const planner = await invoke({ kind: 'plan', index, prompt:
      'Decompose the original programming task into at most two independently checkable obligations. ' +
      'Do not propose code or claim success. Use only the contract and the sanitized failed examples. ' +
      'Choose a different reasoning focus when the same failure repeats. Return a short numbered list.\n' +
      JSON.stringify({ signature: scope.signature, approach: approaches[index],
        failure: best?.checks?.map((pass, position) => pass ? null : spec.examples[position]).filter(Boolean),
        priorPlans: plans.map(plan => plan.items) }) })
    if (planner.timeout) return finish('timeout')
    const items = !planner.truncated && !planner.calls?.length ? planItems(planner.content) : []
    const plan = items.length ? items.map((item, position) => `${position + 1}. ${item}`).join('\n') : undefined
    const planHash = plan ? digest(plan) : null
    const repeatedPlan = Boolean(planHash && plans.some(item => item.hash === planHash))
    if (planHash) plans.push({ hash: planHash, items })
    const reply = await invoke({ kind: 'solve', index, prompt: scope.prompt(true, {
      goal: 'Fix the bug according to the documentation.',
      approach: approaches[index],
      ...(plan && { independentObligations: plan }),
      ...(repeatedPlan && { repeatedPlan: true }),
      ...(best?.checks && { failedExamples: spec.examples.filter((_, position) => !best.checks[position]) }),
    }) })
    if (reply.timeout) return finish('timeout')
    const code = scope.merge(reply)
    const step = { index, approach: approaches[index], plan: planHash, planItems: items.length,
      repeatedPlan, status: 'invalid', selected: best?.hash ?? null }
    steps.push(step)
    if (!code) continue
    const key = digest(code)
    if (seen.has(key)) { step.status = 'duplicate'; continue }
    seen.add(key)
    const checks = await checkExamples(spec.name, code, spec.examples, signal)
    Object.assign(step, { hash: key, code, checks })
    if (!checks) { step.status = 'unknown'; continue }
    const improves = !best?.checks || best.checks.every((pass, position) => !pass || checks[position]) &&
      checks.some((pass, position) => pass && !best.checks[position])
    if (improves || checks.every(Boolean)) { best = step; step.selected = key }
    step.status = checks.every(Boolean) ? 'pass' : improves ? 'improved' : 'failed'
    if (checks.every(Boolean)) return finish('pass')
  }
  return finish('budget')
}

async function run(directory) {
  const frozen = protocol()
  const file = name => join(directory, name)
  mkdirSync(directory)
  save(file('protocol.json'), frozen)
  const gpu = { before: Number(execFileSync('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits', '-i', '0']).toString().trim()), peakSample: 0 }
  const engine = await localChat(runtime, weights, { zeroDomain: true })
  try {
    for (const task of inputs()) {
      const calls = []
      const result = await branch(task, frozen, async (kind, request) => {
        const signal = AbortSignal.timeout(frozen.deadline)
        const start = performance.now()
        let response
        try {
          await engine.respond(request, { writeHead(status) { assert.equal(status, 200) },
            end(data) { response = JSON.parse(data) } }, signal, { external: true })
        } catch (error) { if (!signal.aborted) throw error }
        const choice = response?.choices[0]
        const reply = choice ? { content: choice.message.content, truncated: choice.finish_reason === 'length',
          calls: choice.message.tool_calls } : { timeout: true, truncated: true }
        calls.push({ kind, request: digest(JSON.stringify(request)), reply,
          tokens: response?.usage.total_tokens ?? null, ms: Math.ceil(performance.now() - start) })
        return reply
      }, new AbortController().signal)
      appendFileSync(file('events.jsonl'), JSON.stringify({ index: task.index, calls, result }) + '\n', { flush: true })
      gpu.peakSample = Math.max(gpu.peakSample, Number(execFileSync('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits', '-i', '0']).toString().trim()))
      if ((task.index + 1) % 16 === 0) console.log(task.index + 1, 'complete')
    }
  } finally {
    await engine.close()
    gpu.after = Number(execFileSync('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits', '-i', '0']).toString().trim())
    save(file('memory.json'), gpu)
  }
  assert.deepEqual(frozen, protocol())
  save(file('seal.json'), { protocol: hash(file('protocol.json')), events: hash(file('events.jsonl')), memory: hash(file('memory.json')) })
}

if (import.meta.main) await run(process.argv[2])
