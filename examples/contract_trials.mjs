import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { challengeEdit, solveContract } from '../native/challenge.mjs'
import { observeExamples } from '../native/example-check.mjs'
import { localChat } from '../native/local.mjs'
import { save, digest } from '../native/policy.mjs'
import { hash, weightHash } from './fix_docs.mjs'
import { tasks } from './contract_cases.mjs'
import { assess } from './loop_cases.mjs'
import { requireHostNode } from './repo_hosts.mjs'

const runtime = 'results/local-llm'
const model = join(runtime, 'Qwen3-0.6B-Q8_0.gguf')
export function boundaryInputs(visible) {
  const seen = new Set(visible.map(([args]) => JSON.stringify(args)))
  const inputs = []
  for (const [args] of visible) {
    for (const [index, value] of args.entries()) {
      const variations = typeof value === 'number' ? [value + 1, value - 1] :
        typeof value === 'string' ? [value + value, value.slice(1)] :
        Array.isArray(value) ? [value.concat(value), value.slice().reverse()] :
        value && typeof value === 'object' ? [Object.fromEntries(Object.entries(value).reverse()), {}] : []
      for (const variation of variations) {
        const input = args.with(index, variation)
        const key = JSON.stringify(input)
        if (!seen.has(key)) { seen.add(key); inputs.push(input) }
        if (inputs.length === 3) return inputs
      }
    }
  }
  return inputs
}

export function freeze(boundary = false) {
  const files = [...readdirSync('native').filter(file => file.endsWith('.mjs')).map(file => 'native/' + file),
    ...['contract_trials', 'contract_cases', 'contract_score', 'loop_cases', 'loop_score', 'fix_docs', 'repo_hosts']
      .map(name => 'examples/' + name + '.mjs'), 'native/package-lock.json', runtime + '/package-lock.json']
  assert.equal(hash(model), weightHash)
  return { split: 'development-only', seeds: [502, 1502, 2502],
    arms: boundary ? ['contract'] : ['sample', 'feedback', 'alternate', 'contract'], boundary, rounds: 4, temperature: 0.6,
    model: weightHash, node: process.version, sources: Object.fromEntries(files.map(file => [file, hash(file)])),
    tokens: 16000, ms: 45000, tasks: tasks.map(task => digest(JSON.stringify(task))) }
}

async function main(directory) {
  requireHostNode()
  const file = name => join(directory, name)
  const protocol = freeze(process.argv.includes('--boundary'))
  mkdirSync(directory)
  save(file('protocol.json'), protocol)
  const memory = () => Number(execFileSync('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits', '-i', '0'],
    { windowsHide: true }).toString().trim())
  const gpu = { before: memory(), peakSample: 0 }
  const engine = await localChat(runtime, model, { zeroDomain: true })
  try {
    for (const [position, seed] of protocol.seeds.entries()) for (const [index, task] of tasks.entries()) {
      const { signature, contract: goal, source, visible } = task
      const cache = new Map()
      for (const arm of (position + index) % 2 ? [...protocol.arms].reverse() : protocol.arms) {
        const row = { index, seed, arm, calls: [], tokens: 0, ms: 0 }
        const signal = AbortSignal.timeout(protocol.ms)
        const infer = async (content, max_tokens, active) => {
          active.throwIfAborted()
          const request = { model: 'rereact-local', stream: false, messages: [{ role: 'user', content }],
            seed: seed + row.calls.length, temperature: protocol.temperature, max_tokens, tools: [] }
          const key = digest(JSON.stringify(request))
          if (!cache.has(key)) {
            let response
            const start = performance.now()
            await engine.respond(request, { writeHead() {}, end(data) { response = JSON.parse(data) } }, active, { external: true })
            const choice = response.choices[0]
            const answer = { content: choice.message.content, truncated: choice.finish_reason === 'length',
              calls: choice.message.tool_calls }
            cache.set(key, { answer, ms: Math.ceil(performance.now() - start), tokens: response.usage.total_tokens })
          }
          const { answer, tokens, ms } = cache.get(key)
          row.calls.push({ key, output: digest(JSON.stringify(answer)), tokens, ms })
          row.tokens += tokens
          row.ms += ms
          if (row.tokens > protocol.tokens || row.ms > protocol.ms) { row.stop = 'budget'; throw Error('Budget') }
          return answer
        }
        const verify = async (code, active) => {
          let issue
          const verdict = await assess(task, code, visible, active, reason => { issue = reason }, true)
          return issue === 'non-json' ? { status: 'fail', feedback: 'Expected a JSON result, got no value.' } : verdict
        }
        const observe = async (code, inputs, active) => {
          const rows = await observeExamples(task.name, code, inputs.map(args => ({ args })), active)
          return rows?.map(item => item.actual)
        }
        try {
          row.solution = await solveContract({ goal, signature, source, verify, infer, signal, rounds: protocol.rounds,
            alternate: ['alternate', 'contract'].includes(arm), feedback: ['feedback', 'contract'].includes(arm) })
          row.solveCalls = row.calls.length
          if (row.solution.candidate) {
            const verdict = await challengeEdit({ goal, candidate: row.solution.candidate, visible, infer, verify,
              ...(protocol.boundary && { probeInputs: boundaryInputs(visible) }),
              observe, signal, record: event => { row.trace = event } })
            row.suggestion = verdict.suggestion
          }
        } catch (error) {
          if (!signal.aborted && !row.stop) throw error
          row.stop ??= 'timeout'
        }
        appendFileSync(file('events.jsonl'), JSON.stringify(row) + '\n')
        console.log(index, seed, arm, row.calls.length, row.stop ?? row.trace?.status ?? row.solution.stop)
      }
      gpu.peakSample = Math.max(gpu.peakSample, memory())
    }
  } finally {
    await engine.close()
    gpu.after = memory()
    save(file('memory.json'), gpu)
  }
  assert.deepEqual(protocol, freeze(protocol.boundary))
  save(file('seal.json'), { events: hash(file('events.jsonl')), protocol: hash(file('protocol.json')), memory: hash(file('memory.json')) })
}

if (import.meta.main) await main(process.argv[2])
