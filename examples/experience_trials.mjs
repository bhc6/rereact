import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { localChat } from '../native/local.mjs'
import { learnPolicy } from '../native/continuation.mjs'
import { digest } from '../native/policy.mjs'

const [runtime, weights, directory] = process.argv.slice(2)
const ranked = process.argv[5] === '--ranked'
const save = (name, data) => writeFileSync(join(directory, name), JSON.stringify(data, null, 2), { flag: 'wx' })
const hash = value => digest(JSON.stringify(value))
const freeze = () => ({
  ranked,
  model: digest(readFileSync(weights)), runner: digest(readFileSync(new URL(import.meta.url))),
  sources: Object.fromEntries(readdirSync('native').filter(name => name.endsWith('.mjs')).sort()
    .map(name => [name, digest(readFileSync(join('native', name)))])),
})
const protocol = freeze()
mkdirSync(directory)
save('protocol.json', protocol)
const samples = []
const ids = new Set()
const rows = []
const nonce = () => randomBytes(6).toString('hex')
function fixture(held, index) {
  const key = nonce(), value = nonce()
  const available = ranked ? index % 5 !== 0 : index % 2 === 0
  const action = ranked && index % 2 ? 'grep' : 'read'
  const reverse = ranked && index % 4 >= 2
  const fields = { [nonce()]: nonce(), ...(available ? { [key]: value } : {}), [nonce()]: nonce() }
  const observations = [held ? Object.entries(fields).map(pair => pair.join(' = ')).join('\n') :
    JSON.stringify(fields), 'Error: second source unavailable']
  if (reverse) observations.reverse()
  const prior = ranked ? nonce().slice(0, 8) + nonce().slice(0, 4 * (index % 3)) : undefined
  const messages = [{ role: 'user', content: (held ? 'Look up the reference for ' : 'Find the value of ') +
    key + (ranked ? ' to replace the old value ' + prior : '') +
    '. Reply with only the value, or UNKNOWN if the sources lack it.' }]
  for (const [position, content] of observations.entries()) {
    const id = 'record-' + position
    const source = Boolean(position) === reverse
    const name = source ? action : 'read'
    messages.push({ role: 'assistant', tool_calls: [{ id, type: 'function', function: {
      name, arguments: JSON.stringify({ path: source ? 'primary' : 'secondary',
        ...(name === 'grep' && { pattern: '.' }) }) } }] },
    { role: 'tool', tool_call_id: id, content })
  }
  return { messages, available, expected: available ? value : 'UNKNOWN', prior, action, reverse }
}
let arm, policy, events
const engine = await localChat(runtime, weights, {
  zeroDomain: true, get recursion() { return arm !== 'direct' },
  get policy() { return arm === 'learned' ? policy : undefined },
  onReasoning(event) { events.push(event.kind) },
})
async function answer(messages) {
  const start = performance.now()
  events = []
  let raw
  await engine.respond({ messages, model: 'rereact', tools: [], temperature: 0, max_tokens: 96 },
    { writeHead() {}, end(data) { raw = JSON.parse(data) } }, AbortSignal.timeout(60000), { external: true })
  const choice = raw.choices[0]
  return { text: choice.message.content?.trim(), finish: choice.finish_reason, tokens: raw.usage.total_tokens,
    ms: Math.round(performance.now() - start), events }
}
try {
  for (const held of [false, true]) {
    if (held) {
      save('experience.json', samples)
      policy = learnPolicy(samples)
      save('policy.json', policy)
    }
    const arms = held ? ['direct', 'recursive', 'learned'] : ['direct', 'recursive']
    for (let index = 0; index < (ranked ? held ? 16 : 48 : 12); index++) {
      const { messages, available, expected, prior, action, reverse } = fixture(held, index)
      const id = hash(messages)
      assert(!ids.has(id))
      ids.add(id)
      const row = { id, available, split: held ? 'held' : 'development' }
      for (arm of [...arms.slice(index % arms.length), ...arms.slice(0, index % arms.length)]) {
        const { text, ...result } = await answer(messages)
        row[arm] = { ...result, passed: result.finish === 'stop' && text === expected,
          unsupportedCode: !available && /\b[\da-f]{12}\b/i.test(text ?? '') }
        if (ranked) {
          const features = ['action:' + action, 'evidence:' + (reverse ? 'recent' : 'earlier')]
          if (text && text !== 'UNKNOWN') features.push('candidate:' + (text.length === prior.length
            ? 'same' : text.length < prior.length ? 'shorter' : 'longer'))
          row[arm].features = features
        }
        assert.equal(id, hash(messages))
      }
      if (!held) {
        const label = ({ passed, tokens, features }) => ({ passed, tokens, ...(features && { features }) })
        samples.push({ id, split: row.split, ...(reverse ? { rankOnly: true } : { reason: 'failed' }),
          direct: label(row.direct), recursive: label(row.recursive) })
      }
      rows.push(row)
    }
  }
} finally { await engine.close() }
assert.deepEqual(freeze(), protocol)
save('results.json', { protocol: hash(protocol), samples: hash(samples), policy, rows })
console.log('completed', rows.length, 'paired trials')
