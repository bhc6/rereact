import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { localChat } from '../native/local.mjs'
import { functionScope } from '../native/function-scope.mjs'
import { documentedCalls } from '../native/example-repair.mjs'
import { checkExamples } from '../native/example-check.mjs'
import { digest, save } from '../native/policy.mjs'
import { hash, lines, weightHash } from './fix_docs.mjs'
import { inputHash } from './fix_docs_native.mjs'

const input = 'results/fix-docs164/input.jsonl'
const runtime = 'results/local-llm'
const weights = join(runtime, 'Qwen3-0.6B-Q8_0.gguf')
const sampling = { max_tokens: 512, temperature: 0.6, top_p: 0.95 }
const deadline = 30000
export function protocol() {
  assert.equal(hash(weights), weightHash)
  assert.equal(hash(input), inputHash)
  const paths = [...readdirSync('native').filter(name => name.endsWith('.mjs')).map(name => 'native/' + name),
    ...['scope_trials', 'scope_score', 'fix_tasks', 'fix_docs', 'fix_docs_native', 'fix_docs_score', 'fix_score']
      .map(name => 'examples/' + name + '.mjs'), 'native/package-lock.json', runtime + '/package-lock.json']
  return { study: 'HumanEvalFix JS docs-only retest', weights: weightHash, node: process.version,
    input: inputHash, sampling, deadline, arms: ['first', 'repeat', 'masked'], count: 164,
    sources: Object.fromEntries(paths.map(path => [path, hash(path)])) }
}

export async function trial(source, index, generate) {
  const scope = functionScope(source)
  if (!scope) return { status: 'unsupported' }
  const spec = documentedCalls(source)
  const candidates = {}
  const order = index % 2 ? ['first', 'masked', 'repeat'] : ['first', 'repeat', 'masked']
  for (const arm of order) {
    const prompt = scope.prompt(arm === 'masked', { goal: 'Fix the bug according to the documentation.' })
    const seed = 91407 + index * 2 + Number(arm !== 'first')
    const request = { model: 'rereact-local', messages: [{ role: 'user', content: prompt }], seed, ...sampling }
    const reply = await generate(arm, request)
    const code = scope.merge(reply)
    const checks = code && spec && await checkExamples(spec.name, code, spec.examples, AbortSignal.timeout(2000))
    candidates[arm] = { hash: code ? digest(code) : null, checks: checks ?? null, code }
  }
  const first = candidates.first
  const select = arm => {
    const candidate = candidates[arm]
    if (!first.code) return candidate.hash
    if (!candidate.checks) return first.hash
    if (!first.checks) return candidate.checks.every(Boolean) ? candidate.hash : first.hash
    const preserves = first.checks.every((pass, index) => !pass || candidate.checks[index])
    return preserves && first.checks.some((pass, index) => !pass && candidate.checks[index]) ? candidate.hash : first.hash
  }
  return { status: spec ? 'examples' : 'syntax-only', candidates,
    selected: { first: first.hash, repeat: select('repeat'), masked: select('masked') } }
}

async function run(directory) {
  const file = name => join(directory, name)
  const frozen = protocol()
  const tasks = lines(input)
  assert.equal(tasks.length, frozen.count)
  mkdirSync(directory)
  save(file('protocol.json'), frozen)
  const memory = () => Number(execFileSync('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits', '-i', '0'],
    { windowsHide: true }).toString().trim())
  const gpu = { before: memory(), peakSample: 0 }
  const engine = await localChat(runtime, weights, { zeroDomain: true })
  try {
    for (const [index, { source }] of tasks.entries()) {
      const calls = []
      const result = await trial(source, index, async (arm, request) => {
        const signal = AbortSignal.timeout(deadline)
        const start = performance.now()
        let response
        try {
          await engine.respond(request, { writeHead(status) { assert.equal(status, 200) },
            end(data) { response = JSON.parse(data) } }, signal, { external: true })
        } catch (error) {
          if (!signal.aborted) throw error
        }
        const choice = response?.choices[0]
        const reply = choice ? { content: choice.message.content, truncated: choice.finish_reason === 'length',
          calls: choice.message.tool_calls } : { truncated: true, timeout: true }
        calls.push({ arm, key: digest(JSON.stringify(request)), reply, ms: Math.ceil(performance.now() - start),
          tokens: response?.usage.total_tokens ?? null })
        return reply
      })
      appendFileSync(file('events.jsonl'), JSON.stringify({ index, calls, result }) + '\n', { flush: true })
      if (index % 8 === 0) gpu.peakSample = Math.max(gpu.peakSample, memory())
      if ((index + 1) % 16 === 0) console.log(index + 1, 'complete')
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
