import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { observeExamples } from '../native/example-check.mjs'
import { localChat } from '../native/local.mjs'
import { discoverPipeline, solvePipeline } from '../native/pipeline.mjs'
import { save } from '../native/policy.mjs'
import { proposalBudget } from '../native/revision.mjs'
import { hash, weightHash } from './fix_docs.mjs'
import { workspaceTrial } from './pipeline_workspace.mjs'

const cases = [
  ['round to the nearest integer with ties away from zero', 1.2, 1, -1.5, -2],
  ['round to the nearest integer with ties going to the even integer', 1.3, 1, 2.5, 2],
  ['return the nonnegative remainder modulo five', 6, 1, -1, 4],
  ['return the fractional part with the same sign as the input', 2.5, 0.5, -1.75, -0.75],
  ['return the number of decimal digits ignoring the sign', 10, 2, -1, 1],
  ['return the integer part by truncating towards zero', 2.7, 2, -1.5, -1],
]
const directory = process.argv[2]
const expanded = ['--search', '--think'].includes(process.argv[3])
const thoughtTokens = process.argv[3] === '--think' ? 256 : 0
const rounds = expanded ? 8 : 2
mkdirSync(directory)
const weights = 'results/local-llm/Qwen3-0.6B-Q8_0.gguf'
assert.equal(hash(weights), weightHash)
const files = { 'setup.js': 'const factor = 2',
  'main.js': 'function scale(raw) { return convert(raw / factor) }',
  'step.js': 'function convert(number) { return number }' }
const protocol = { cases, files, weights: weightHash, node: process.version, rounds, expanded, thoughtTokens,
  sources: Object.fromEntries(['examples/pipeline_retry.mjs', 'examples/pipeline_workspace.mjs', 'native/checks.mjs',
    'native/pipeline.mjs', 'native/workspace.mjs', 'native/local.mjs', 'native/example-check.mjs'].map(path => [path, hash(path)])) }
save(join(directory, 'protocol.json'), protocol)
const memory = () => Number(execFileSync('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits', '-i', '0'],
  { windowsHide: true }).toString().trim())
const gpu = { before: memory(), peak: 0 }
const engine = await localChat('results/local-llm', weights, { zeroDomain: true })
const records = []
try {
  for (const [index, [goal, input, value, boundary, expected]] of cases.entries()) {
    const task = { files, goal: 'Multiply by factor. In convert, ' + goal + '.',
      examples: [{ args: [input / 2], value }] }
    const parts = discoverPipeline(task)
    assert(parts)
    for (const directed of index % 2 ? [true, false] : [false, true]) {
      const search = expanded ? { mode: directed ? 'adaptive' : 'independent', rounds, maxTokens: 768, thoughtTokens } : undefined
      const signal = AbortSignal.timeout(expanded ? 180000 : 60000)
      const calls = []
      const generate = async (prompt, round, side, max_tokens, options) => {
        const start = performance.now()
        let response
        await engine.respond({ model: 'rereact-local', messages: [{ role: 'user', content: prompt }],
          [proposalBudget]: options.thoughtTokens,
          seed: 430000 + index * (expanded ? 64 : 8) + round * 2 + side, temperature: round ? 0.6 : 0, max_tokens },
        { writeHead(status) { assert.equal(status, 200) }, end(data) { response = JSON.parse(data) } },
        signal, { external: true })
        const choice = response.choices[0]
        const reply = { content: choice.message.content, truncated: choice.finish_reason === 'length' }
        calls.push({ round, side, ...reply, tokens: response.usage.total_tokens, ms: Math.ceil(performance.now() - start) })
        return reply
      }
      const boundaryCheck = async (cwd, signal) => {
        const stage = readFileSync(join(cwd, 'step.js'), 'utf8')
        const result = await observeExamples('convert', stage, [{ args: [boundary], value: expected }], signal)
        if (result?.[0]?.passed) return { status: 'pass' }
        return { status: 'fail', ...(directed && { failedPaths: ['step.js'],
          feedback: JSON.stringify({ input: boundary, expected, observed: result?.[0]?.actual }) }) }
      }
      const result = await workspaceTrial(task, parts, verifyEdits =>
        solvePipeline({ ...parts, verifyEdits, search }, generate, signal), boundaryCheck)
      records.push({ index, directed, search, calls, result })
      gpu.peak = Math.max(gpu.peak, memory())
      console.log(index, directed, calls.map(item => item.side), result.verified)
    }
  }
} finally {
  await engine.close()
  gpu.after = memory()
  save(join(directory, 'memory.json'), gpu)
}
for (const [path, expected] of Object.entries(protocol.sources)) assert.equal(hash(path), expected)
save(join(directory, 'records.json'), records)
