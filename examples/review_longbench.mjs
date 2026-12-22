import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { localChat, localServer } from '../native/local.mjs'
import { digest } from '../native/policy.mjs'
import { deepenTrace, reviewTrace, verifyTrace } from '../native/recursive.mjs'

const [source, directory, runtime, weights] = process.argv.slice(2)
const depth = process.argv.includes('--depth')
const modes = depth ? ['off', 'deeper'] : process.argv.includes('--sources')
  ? ['off', 'sources', 'more-sources'] : ['off', 'auto', 'more']
const read = file => readFileSync(join(source, file), 'utf8')
const manifest = read('manifest.json')
if (digest(manifest) !== '624efb79e305a303a91845e2d4ea708141d9963bc32890361e9c3260af441252')
  throw Error('Unexpected manifest')
const trees = []
const tasks = []
for (const id of JSON.parse(manifest).ids) {
  if (!existsSync(join(source, id + '.trace.json'))) continue
  const content = read(id + '.txt')
  if (digest(content) !== id) throw Error('Prompt mismatch')
  const messages = [{ role: 'user', content }]
  const raw = read(id + '.trace.json')
  const trace = JSON.parse(raw)
  trees.push(digest(raw))
  verifyTrace(messages, trace)
  tasks.push({ id, messages, trace })
}
if (tasks.length !== 63 || digest(trees.join('')) !== 'c5d9180654d543c40a1e8e8dad854d39486239540fda01a0fb9281e8c970138f')
  throw Error('Source traces changed')

const file = join(directory, 'events.jsonl')
const audit = process.argv.includes('--audit')
const raw = audit ? readFileSync(file, 'utf8') : ''
const events = audit ? raw.trim().split('\n').map(line => JSON.parse(line)) : []
let server, engine
const key = randomUUID()
let cursor = 0
try {
  if (!audit || depth) {
    if (!weights || digest(readFileSync(weights)) !== '9465e63a22add5354d9bb4b99e90117043c7124007664907259bd16d043bb031')
      throw Error('Unexpected GGUF')
    engine = await localChat(runtime, weights)
  }
  if (!audit) {
    mkdirSync(directory)
    server = await localServer(engine, { key, port: 0 })
    writeFileSync(file, '', { flag: 'wx' })
  }
  for (const [index, { id, messages, trace }] of tasks.entries()) {
    const offset = index % modes.length
    for (const mode of [...modes.slice(offset), ...modes.slice(0, offset)]) {
      const expected = events[cursor++]
      const calls = []
      async function infer(input, final = false) {
        const body = JSON.stringify({ model: 'rereact-local', messages: input,
          ...(final ? { temperature: 0.1, seed: 42, max_tokens: 128 } : { temperature: 0, max_tokens: depth ? 192 : 16 }) })
        const request = digest(body)
        let record = expected?.calls[calls.length]
        if (!audit) {
          const start = performance.now()
          const response = await fetch(server.env.REREACT_BASE_URL + '/chat/completions', {
            method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body,
          })
          const result = await response.json()
          const choice = result.choices?.[0]
          if (!response.ok || result.model !== 'rereact-local' || !choice) throw Error('Invalid local completion')
          record = { request, status: choice.finish_reason, text: choice.message.content, usage: result.usage,
            ms: Math.round(performance.now() - start) }
        }
        if (record?.request !== request || !['length', 'stop'].includes(record.status) ||
            record.usage.total_tokens !== record.usage.prompt_tokens + record.usage.completion_tokens)
          throw Error('Call mismatch')
        calls.push(record)
        return final || record.status === 'stop' ? record.text : ''
      }
      const processTrace = mode === 'deeper' ? deepenTrace : reviewTrace
      const result = await processTrace(messages, trace, {
        reviewMode: mode, count: text => depth ? engine.tokenize(text).length : Buffer.byteLength(text), window: 32768, reserve: 1024,
        infer: prompt => infer([{ role: 'user', content: prompt }]),
      })
      const verified = verifyTrace(messages, result.trace)
      const reviews = depth ? calls.length : verified.reviews ?? 0
      if (reviews !== calls.length) throw Error('Unaccounted reviews')
      function quotes(node) {
        return node.children.length ? node.children.reduce((sum, child) => sum + quotes(child), 0) : Number(!!node.quote)
      }
      await infer(result.messages, true)
      const row = { id, mode, tree: result.trace.id, reviews,
        ...(depth && { leaves: verified.leaves, quotes: quotes(result.trace.sources[0].root) }),
        passages: result.trace.review?.attempts.filter(attempt => attempt.selected).length ?? 0, calls }
      if (audit) {
        if (JSON.stringify(row) !== JSON.stringify(expected)) throw Error('Replay mismatch')
      } else appendFileSync(file, JSON.stringify(row) + '\n', { flush: true })
    }
    if (!audit && (index + 1) % 4 === 0) console.log(index + 1, 'tasks')
  }
  if (audit) {
    if (cursor !== events.length) throw Error('Extra events')
    const report = { events: digest(raw), source: digest(trees.join('')), verified: cursor }
    writeFileSync(join(directory, 'audit.json'), JSON.stringify(report))
    console.log(report)
  }
} finally {
  await server?.close()
  await engine?.close()
}
