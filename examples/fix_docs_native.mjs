import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { localChat, localServer } from '../native/local.mjs'
import { agentProfile, dsh, stop } from '../native/run.mjs'
import { digest, save } from '../native/policy.mjs'
import { textRepair } from '../native/repair.mjs'
import { hash, lines, sampling, seed, sources, weightHash } from './fix_docs.mjs'

export const model = 'Qwen3-0.6B-Q8_0'
export const inputHash = '292ae2d2250208cba67f9ddafe7c2e77a6784e1b367aa8dfadc1db82fa24862a'
export const nativeSources = () => ({ ...sources(), ...Object.fromEntries([
  './fix_docs_guard.mjs', './fix_docs_native.mjs', '../native/run.mjs', '../native/models.mjs',
].map(path => [path, hash(new URL(path, import.meta.url))])) })

export async function firstPrompt(source) {
  let prompt
  await textRepair(source, async text => {
    prompt ??= text
    return { content: '' }
  }, new AbortController().signal)
  return prompt
}

async function trial(index, prompt, env, out) {
  const home = mkdtempSync(join(tmpdir(), 'rr-docs-'))
  const cwd = join(home, 'project')
  mkdirSync(cwd)
  const profile = join(home, 'profile.json')
  const patch = agentProfile({ strategy: 'native', model, localId: model, gguf: true }, env)
  for (const entry of patch) {
    for (const policy of entry.config?.modelPolicies ?? []) policy.maxTokens = sampling.max_tokens
  }
  patch.push({ id: 'skill-filesystem', disabled: true }, { id: 'session-title-llm', disabled: true },
    { insert: [{ id: 'docs-only', name: fileURLToPath(new URL('./fix_docs_guard.mjs', import.meta.url)) }] })
  save(profile, patch)
  const start = performance.now()
  const child = spawn(process.execPath, [dsh, 'headless', '--patch', profile, '--json',
    '--permission-mode', 'read-only', '--approval-policy', 'ask', '-'], {
    cwd, windowsHide: true, env: { ...process.env, ...env, DSH_HOME: join(home, 'state'), DSH_TELEMETRY_DISABLED: '1' },
  })
  const chunks = []
  child.stdout.on('data', chunk => chunks.push(chunk))
  child.stderr.resume()
  child.stdin.on('error', error => { if (error.code !== 'EPIPE') stop(child) })
  child.stdin.end(prompt)
  const timer = setTimeout(() => stop(child), 45000)
  const status = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  }).finally(() => { clearTimeout(timer); unlinkSync(profile) })
  const transcript = Buffer.concat(chunks)
  writeFileSync(join(out, index + '.jsonl'), transcript, { flag: 'wx' })
  return { index, prompt: digest(prompt), transcript: digest(transcript), status, ms: Math.round(performance.now() - start) }
}

async function run(input, out, runtime, weights, mode) {
  assert(mode === undefined || mode === '--portable')
  assert.equal(hash(input), inputHash)
  assert.equal(hash(weights), weightHash)
  const protocol = { input: inputHash, weights: weightHash, sampling, model, node: process.version, sources: nativeSources(),
    ...(mode && { backend: 'rereact', verification: hash(new URL('../native/example-check.mjs', import.meta.url)),
      examples: hash(new URL('../native/example-repair.mjs', import.meta.url)) }),
    dsh: JSON.parse(readFileSync(new URL('../native/package.json', import.meta.url))).dependencies['@deepseek-ai/dsh'] }
  mkdirSync(out)
  save(join(out, 'protocol.json'), protocol)
  const events = join(out, 'events.jsonl')
  let active, server
  const engine = await localChat(runtime, weights, { onInference() { active.calls++ } })
  try {
    server = await localServer({ async respond(request, response, signal) {
      assert.equal(request.model, model)
      assert(!request.tools.length && !active.request)
      assert(request.messages.some(message => JSON.stringify(message.content).includes(JSON.stringify(active.prompt).slice(1, -1))))
      active.request = digest(JSON.stringify(request.messages))
      const start = performance.now()
      await engine.respond({ ...request, ...sampling, ...(mode && { model: 'rereact' }),
        max_completion_tokens: sampling.max_tokens, seed: active.seed }, response, signal)
      active.inferenceMs = Math.round(performance.now() - start)
    } })
    for (const [index, { source }] of lines(input).entries()) {
      active = { prompt: await firstPrompt(source), seed: seed(index), calls: 0 }
      const result = await trial(index, active.prompt, server.env, out)
      assert(active.request, 'Missing or mismatched native request at ' + index)
      appendFileSync(events, JSON.stringify({ ...result, seed: active.seed, request: active.request,
        calls: active.calls, inferenceMs: active.inferenceMs }) + '\n', { flush: true })
      if (index === 0 || (index + 1) % 16 === 0) console.log(index + 1, 'native sessions complete', result.status)
    }
    assert.deepEqual(nativeSources(), protocol.sources)
    save(join(out, 'audit.json'), { events: hash(events), protocol: hash(join(out, 'protocol.json')) })
  } finally {
    await server?.close()
    await engine.close()
  }
}

if (import.meta.main) await run(...process.argv.slice(2))
