import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { localChat, sendCompletion } from '../native/local.mjs'
import { reviewEdit } from '../native/edit-review.mjs'
import { currentTask } from '../native/scaling.mjs'
import { digest, save } from '../native/policy.mjs'
import { hash, weightHash } from './fix_docs.mjs'
import { fingerprints, json, validateCapture } from './loop_capture.mjs'
import { cases, assess, prompt } from './loop_cases.mjs'
import { requireHostNode } from './repo_hosts.mjs'

const runtime = 'results/local-llm'
const weights = join(runtime, 'Qwen3-0.6B-Q8_0.gguf')
const files = [...readdirSync(new URL('../native/', import.meta.url)).filter(name => name.endsWith('.mjs')).map(name => join('native', name)),
  'examples/paired_edits.mjs', 'examples/paired_edits_score.mjs', 'examples/loop_score.mjs',
  'examples/fix_docs.mjs', join(runtime, 'package-lock.json')]
export function protocol(control, contrast = false) {
  const rows = validateCapture(control)
  assert.equal(hash(weights), weightHash)
  return { split: 'development-retest', rows, node: process.version, weights: weightHash,
    sources: fingerprints(files), capture: hash(join(control, 'capture.json')),
    seeds: [502, 1502, 2502], temperature: 0.6, output: 768, tokens: 32000, ms: 45000,
    arms: contrast ? { native: null, dialogue: { mode: 'dialogue', rounds: 5, thoughtTokens: 0 },
      contract: { mode: 'contract', rounds: 5, thoughtTokens: 0 } } :
      { native: null, independent: { mode: 'independent', rounds: 5, thoughtTokens: 0 },
      dialogue: { mode: 'dialogue', rounds: 5, thoughtTokens: 0 },
      thought: { mode: 'dialogue', rounds: 5, thoughtTokens: 256 } } }
}

const memory = () => Number(execFileSync('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits', '-i', '0'],
  { windowsHide: true }).toString().trim())

function responseSink() {
  return { writeHead() {}, end(data) { this.value = JSON.parse(data) } }
}

async function replay(engine, request, signal) {
  const sink = responseSink()
  await engine.respond(request, sink, signal, { external: true })
  const { message, finish_reason } = sink.value.choices[0]
  const calls = message.tool_calls?.map(({ function: action }) => ({
    functionName: action.name, params: JSON.parse(action.arguments),
  }))
  return { response: sink.value, answer: { content: message.content, calls, truncated: finish_reason === 'length' } }
}

async function generate(control, directory) {
  requireHostNode()
  const file = name => join(directory, name)
  const contrast = process.argv.includes('--contract')
  const frozen = protocol(control, contrast)
  mkdirSync(directory)
  save(file('protocol.json'), frozen)
  const gpu = { before: memory(), peakSample: 0 }
  const engine = await localChat(runtime, weights, { zeroDomain: true })
  try {
    for (const [position, seed] of frozen.seeds.entries()) for (const { key, request: fingerprint } of frozen.rows) {
      const path = join(control, key + '.json')
      assert.equal(hash(path), fingerprint)
      const request = { ...json(path), seed, temperature: frozen.temperature, stream: false,
        max_tokens: frozen.output, max_completion_tokens: frozen.output }
      assert.equal(request.model, 'rereact-local')
      const task = cases[key.split('-')[0]]
      const context = currentTask(request.messages)
      assert(context.goal.includes(prompt(task)))
      const start = performance.now()
      const first = await replay(engine, request, AbortSignal.timeout(frozen.ms))
      const firstMs = Math.ceil(performance.now() - start)
      const firstTokens = first.response.usage.total_tokens
      const input = digest(JSON.stringify(request))
      const initial = digest(JSON.stringify(first.response))
      const variants = Object.entries(frozen.arms).filter(([, policy]) => policy)
      const rotate = (position + frozen.rows.findIndex(item => item.key === key)) % variants.length
      for (const [arm, policy] of [['native', null], ...variants.slice(rotate), ...variants.slice(0, rotate)]) {
        const row = { key, seed, arm, input, initial, tokens: firstTokens, ms: firstMs,
          inferences: 1, reviews: [], checks: 0, response: first.response }
        if (policy) {
          const launched = performance.now()
          const signal = AbortSignal.timeout(Math.max(1, frozen.ms - firstMs))
          const run = async step => {
            const result = await replay(engine, step, signal)
            row.tokens += result.response.usage.total_tokens
            row.inferences++
            if (row.tokens > frozen.tokens) { row.stop = 'tokens'; throw Error('Token cap') }
            return result.answer
          }
          const verify = async (edit, active) => {
            if (edit.path !== task.file || edit.offset !== 1 || !edit.complete ||
                ![task.source, task.source.trimEnd()].includes(edit.source)) return { status: 'unknown' }
            row.checks++
            return assess(task, edit.candidate, task.visible, active, undefined, edit.candidate !== edit.source)
          }
          try {
            const result = await reviewEdit(context, request, structuredClone(first.answer), run,
              event => row.reviews.push(event), verify, signal, undefined, { explore: true, checkSearch: policy })
            const sink = responseSink()
            sendCompletion(request, sink, result, {}, { external: true }, null, {})
            row.response = sink.value
          } catch (error) {
            if (!row.stop && !signal.aborted) throw error
            row.stop ??= 'timeout'
            row.response = { choices: [{ finish_reason: 'stop', message: {} }] }
          }
          row.ms += Math.ceil(performance.now() - launched)
        }
        if (row.ms > frozen.ms) row.stop ??= 'timeout'
        assert.equal(input, digest(JSON.stringify(request)))
        appendFileSync(file('events.jsonl'), JSON.stringify(row) + '\n')
        console.log(key, seed, arm, row.tokens, row.inferences, row.stop ?? 'ok')
      }
      gpu.peakSample = Math.max(gpu.peakSample, memory())
    }
  } finally {
    await engine.close()
    gpu.after = memory()
    save(file('memory.json'), gpu)
  }
  assert.deepEqual(frozen, protocol(control, contrast))
  save(file('seal.json'), { protocol: hash(file('protocol.json')), events: hash(file('events.jsonl')),
    memory: hash(file('memory.json')) })
}

if (import.meta.main) await generate(process.argv[2], process.argv[3])
