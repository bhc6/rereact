import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { localChat } from '../native/local.mjs'
import { digest, save } from '../native/policy.mjs'
import { contractExamples } from '../native/contracts.mjs'
import { checkExamples } from '../native/example-check.mjs'
import { documentedCalls } from '../native/example-repair.mjs'
import { exploration } from '../native/exploration.mjs'
import { functionScope } from '../native/function-scope.mjs'
import { contrastEdit } from '../native/contrast.mjs'
import { freeze, inputs } from './behavior_trials.mjs'
import { hash } from './fix_docs.mjs'

export function protocol() {
  const frozen = freeze()
  for (const name of ['discovery_trials', 'discovery_score']) {
    const path = 'examples/' + name + '.mjs'
    frozen.sources[path] = hash(path)
  }
  const { weights, input, events, sources, count, node } = frozen
  return { weights, input, events, sources, count, node, checkpoints: [2, 4, 8, 16, 32],
    arms: ['sample', 'verify', 'compose', 'full'], tokens: 3400, ms: 9000, tools: 48, max: 32 }
}

export async function trial(task, arm, cap, generate) {
  const scope = functionScope(task.source)
  const spec = (['verify', 'full'].includes(arm) && contractExamples(task.source)) || documentedCalls(task.source)
  const goal = 'Fix the bug according to the documentation.'
  const state = exploration(task.source, goal)
  const seen = new Set(), steps = []
  let tokens = 0, ms = 0, tools = 0, chosen, best = -1
  const signal = new AbortController().signal
  const recursive = arm === 'compose' || arm === 'full'
  const examine = async code => {
    if (!spec || !code || tools >= cap.tools) return
    tools++
    return checkExamples(spec.name, code, spec.examples, signal)
  }
  async function record(kind, code, cost, dependencies) {
    tokens += cost.tokens
    ms += cost.ms
    const step = { kind, dependencies, tokens, ms, tools }
    if (code && !seen.has(digest(code))) {
      const hash = digest(code)
      seen.add(hash)
      const checks = await examine(code)
      const observations = checks?.map((pass, index) => ({ status: pass ? 'pass' : 'fail',
        feedback: JSON.stringify({ args: spec.examples[index].args, value: spec.examples[index].value }) }))
      const observation = state.observe(code, observations, 'documentation')
      Object.assign(step, { hash, code, checks, tools, behavior: observation?.behavior, repeated: observation?.repeated })
      const score = checks ? checks.filter(Boolean).length : -1
      if (!chosen || score > best || kind === 'initial' && hash === task.selected?.hash && score === best) {
        best = score
        chosen = hash
      }
    }
    step.selected = chosen ?? null
    steps.push(step)
  }
  const finish = stop => ({ stop, steps, state: state.snapshot(), tools, checked: Boolean(spec), selected: chosen ?? null })
  const base = task.costs.reduce((sum, call) => ({ tokens: sum.tokens + call.tokens, ms: sum.ms + call.ms }), { tokens: 0, ms: 0 })
  for (let index = 0; index < 2; index++)
    await record('initial', task.initial[index]?.code, index ? { tokens: 0, ms: 0 } : base)
  if (!scope || !spec) return finish('unsupported')
  if (best === spec.examples.length) return finish('visible-pass')
  if (arm === 'full' || arm === 'verify') {
    const local = await contrastEdit({ source: task.source, start: scope.start, end: scope.end, signal,
      verify: async code => {
        const checks = await examine(code)
        return { status: !checks ? 'unknown' : checks.every(Boolean) ? 'pass' : 'fail' }
      } })
    if (local.candidate) {
      await record('local', local.candidate, { tokens: 0, ms: 0 })
      if (best === spec.examples.length) return finish('visible-pass')
    }
  }
  let attempt = 0
  while (steps.length < cap.max && tools < cap.tools && ms < cap.ms && tokens < cap.tokens) {
    const merge = recursive && state.combine()
    if (merge && !seen.has(digest(merge.code))) {
      await record('merge', merge.code, { tokens: 0, ms: 0 }, merge.dependencies)
    } else {
      const problem = recursive && state.question()
      const prompt = scope.prompt(true, { goal, ...(problem && { problem,
        instruction: 'Solve the unresolved requirement and preserve confirmed cases. Derive the algorithm using the specified method.' }) })
      const request = { model: 'rereact-local', messages: [{ role: 'user', content: prompt }],
        seed: 910000 + task.index * 64 + attempt++, max_tokens: 512, temperature: 0.6, top_p: 0.95 }
      const call = await generate(request, cap.tokens - tokens, cap.ms - ms)
      if (!call) return finish('capacity')
      if (call.timeout || ms + call.ms > cap.ms || tokens + call.tokens > cap.tokens) {
        await record('exhausted', undefined, call)
        return finish('exhausted')
      }
      await record(problem?.method ?? 'sample', scope.merge(call.reply), call)
    }
    if (best === spec.examples.length) return finish('visible-pass')
  }
  return finish('budget')
}

async function run(out) {
  const frozen = protocol()
  const file = name => join(out, name)
  mkdirSync(out)
  save(file('protocol.json'), frozen)
  const memory = () => Number(execFileSync('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits', '-i', '0'],
    { windowsHide: true }).toString().trim())
  const gpu = { before: memory(), peak: 0 }
  const engine = await localChat('results/local-llm', 'results/local-llm/Qwen3-0.6B-Q8_0.gguf', { zeroDomain: true })
  try {
    for (const task of inputs()) {
      const cache = new Map()
      const arms = task.index % 2 ? [...frozen.arms].reverse() : frozen.arms
      for (const arm of arms) {
        const calls = []
        const result = await trial(task, arm, frozen, async (request, remaining) => {
          if (engine.tokenize(request.messages[0].content).length + request.max_tokens + 64 > remaining) return
          const key = digest(JSON.stringify(request))
          let call = cache.get(key)
          if (!call) {
            const start = performance.now()
            let response
            await engine.respond(request, { writeHead(status) { assert.equal(status, 200) },
              end(data) { response = JSON.parse(data) } }, AbortSignal.timeout(frozen.ms), { external: true })
            const choice = response.choices[0]
            call = { key, reply: { content: choice.message.content, truncated: choice.finish_reason === 'length',
              calls: choice.message.tool_calls }, tokens: response.usage.total_tokens, ms: Math.ceil(performance.now() - start) }
            cache.set(key, call)
          }
          calls.push(call)
          return call
        })
        appendFileSync(file('events.jsonl'), JSON.stringify({ index: task.index, arm, result, calls }) + '\n', { flush: true })
      }
      if (task.index % 4 === 0) gpu.peak = Math.max(gpu.peak, memory())
      if ((task.index + 1) % 8 === 0) console.log(task.index + 1, 'complete')
    }
  } finally {
    await engine.close()
    gpu.after = memory()
    save(file('memory.json'), gpu)
  }
  assert.deepEqual(frozen, protocol())
  save(file('seal.json'), { protocol: hash(file('protocol.json')), events: hash(file('events.jsonl')), memory: hash(file('memory.json')) })
}

if (import.meta.main) await run(process.argv[2])
