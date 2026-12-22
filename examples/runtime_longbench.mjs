import { randomUUID } from 'node:crypto'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { localChat, localServer } from '../native/local.mjs'
import { verifyTrace } from '../native/recursive.mjs'
import { digest } from '../native/policy.mjs'

const [directory, runtime, weights, mode] = process.argv.slice(2)
const audit = mode === '--audit'
if (!weights || process.argv.length !== (audit ? 6 : 5)) throw Error('Expected blind directory, GGUF runtime and weights')
const read = name => readFileSync(join(directory, name), 'utf8')
const manifest = read('manifest.json')
const plans = {
  confirmation: 'd98fc51749fb3794f0aa242a9c53c97637645c3db1f0f5bcff8ab2cd44964bff',
  pilot: '7ed1b4dbe05279d84cc5eb367f157221d33196598cfbfccd84de9b1e75a8e04e',
  control: 'b3dfd16c99b0cf9c23b4abbecf4128115264e5f2c4e38596e7d0a800349f6823',
  short: '624efb79e305a303a91845e2d4ea708141d9963bc32890361e9c3260af441252',
}
const { ids, controls, split = 'pilot', arms = ['full', 'ends', 'rereact'],
  temperature = 0, sampling_seed: seed, ends_limit: limit = 32256 } = JSON.parse(manifest)
if (digest(manifest) !== plans[split]) throw Error('Blind manifest changed')
function promptFor(id) {
  const text = read(id + '.txt')
  if (digest(text) !== id) throw Error('Blind inputs changed')
  return text
}
if (split !== 'control') ids.forEach(promptFor)
controls?.forEach(promptFor)
const file = join(directory, 'events.jsonl')
const traceFile = (id, arm) => id + (arm === 'sources' ? '.sources' : '') + '.trace.json'

function inputs(engine, index) {
  const prompt = promptFor(split === 'control' ? controls[index] : ids[index])
  const tokens = engine.tokenize(prompt)
  const ends = tokens.length <= limit ? prompt :
    engine.detokenize(tokens.slice(0, limit / 2)) + engine.detokenize(tokens.slice(-limit / 2))
  const offset = index % arms.length
  return [...arms.slice(offset), ...arms.slice(0, offset)].map(arm => {
    const model = arm === 'rereact' || arm === 'sources' ? 'rereact' : 'rereact-local'
    const content = arm === 'none' ? promptFor(controls[index]) : arm === 'ends' ? ends : prompt
    const messages = [{ role: 'user', content }]
    const body = JSON.stringify({ model, messages, temperature, seed, max_tokens: 128, rereact_trace: true })
    return { arm, model, messages, body, promptTokens: tokens.length, input: digest(content), request: digest(body) }
  })
}

function replay(engine) {
  const log = read('events.jsonl')
  const events = log.trim().split(/\r?\n/).map(line => JSON.parse(line))
  if (events.length !== ids.length * arms.length) throw Error('Incomplete run')
  const report = { events: digest(log), manifest: digest(manifest), requests: 0, traces: 0, leaves: 0,
    merges: 0, quotes: 0, sourceUnits: 0 }
  function quotes(node) {
    return node.children.length ? node.children.reduce((sum, child) => sum + quotes(child), 0) : Number(!!node.quote)
  }
  const traceHashes = []
  let batch
  for (const [index, entry] of events.entries()) {
    const task = Math.floor(index / arms.length)
    if (index % arms.length === 0) batch = inputs(engine, task)
    const expected = batch[index % arms.length]
    if (entry.id !== ids[task] || entry.arm !== expected.arm || entry.promptTokens !== expected.promptTokens)
      throw Error('Invalid trial')
    if (entry.request || split !== 'pilot') {
      if (entry.input !== expected.input || entry.request !== expected.request) throw Error('Request mismatch')
      report.requests++
    }
    if (!entry.trace) {
      if (entry.leaves || entry.merges || (expected.model === 'rereact' && entry.status === 'stop' &&
          entry.promptTokens > 32768)) throw Error('Missing trace')
      continue
    }
    const raw = read(traceFile(entry.id, entry.arm))
    traceHashes.push(digest(raw))
    const trace = JSON.parse(raw)
    const { calls, leaves } = verifyTrace(expected.messages, trace)
    if (expected.model !== 'rereact' || entry.trace !== trace.id || leaves !== entry.leaves ||
        entry.merges !== calls - leaves) throw Error('Evidence mismatch')
    if (entry.arm === 'sources') {
      if (trace.review && trace.review.mode !== 'more-sources') throw Error('Unexpected review')
      report.sourceTrials = (report.sourceTrials ?? 0) + Number(Boolean(trace.review))
      report.passages = (report.passages ?? 0) + (trace.review?.attempts.length ?? 0)
      const other = events.find(row => row.arm === 'rereact' && row.id === entry.id)
      if (other.trace) {
        const base = JSON.parse(read(traceFile(entry.id, other.arm)))
        report.identicalTrees = (report.identicalTrees ?? 0) +
          Number(JSON.stringify(trace.sources) === JSON.stringify(base.sources))
      }
    } else if (trace.review) throw Error('Unexpected baseline review')
    report.traces++
    report.leaves += leaves
    report.merges += calls - leaves
    report.quotes += quotes(trace.sources[0].root)
    report.sourceUnits += expected.messages[0].content.length
  }
  report.trace_digest = digest(traceHashes.join(''))
  writeFileSync(join(directory, 'audit.json'), JSON.stringify(report, null, 2))
  console.log(report)
}
if (digest(readFileSync(weights)) !== '9465e63a22add5354d9bb4b99e90117043c7124007664907259bd16d043bb031')
  throw Error('Unexpected GGUF')
const settings = { reviewMode: 'off' }
const engine = await localChat(runtime, weights, settings)
const key = randomUUID()
let server
async function run() {
  server = await localServer(engine, { key, port: 0 })
  writeFileSync(file, '', { flag: 'wx' })
  for (const [index, id] of ids.entries()) {
    for (const { arm, model, messages, body, promptTokens, input, request } of inputs(engine, index)) {
      settings.reviewMode = arm === 'sources' ? 'more-sources' : 'off'
      const start = performance.now()
      const response = await fetch(server.env.REREACT_BASE_URL + '/chat/completions', {
        method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body,
      })
      const data = await response.json()
      const ms = Math.round(performance.now() - start)
      if (response.ok && data.model !== model) throw Error('Model mismatch')
      const trace = data.rereact_trace
      const { leaves, calls } = trace ? verifyTrace(messages, trace) : { leaves: 0, calls: 0 }
      if (trace) writeFileSync(join(directory, traceFile(id, arm)), JSON.stringify(trace), { flag: 'wx' })
      const choice = data.choices?.[0]
      const entry = { id, arm, promptTokens, ms, leaves, merges: calls - leaves, input, request,
        trace: trace?.id, usage: data.usage, status: choice?.finish_reason ?? data.error?.message ?? 'error',
        response: choice?.message?.content ?? '' }
      appendFileSync(file, JSON.stringify(entry) + '\n', { flush: true })
      console.log(index + 1, arm, promptTokens, entry.status, leaves, ms)
    }
  }
}
try {
  if (audit) replay(engine)
  else await run()
} finally {
  await server?.close()
  await engine.close()
}
