import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { localChat } from '../native/local.mjs'
import { digest } from '../native/policy.mjs'
import { verifyDelivery } from '../native/recovery.mjs'
import { matchesPairs } from './delivery_score.mjs'

const [runtime, weights, directory, report] = process.argv.slice(2)
const structured = process.argv[6] === '--structured'
assert(structured || process.argv[6] === undefined)
const hash = path => digest(readFileSync(path))
const sampling = { temperature: 0, max_tokens: Number(process.argv[7] ?? 128) }
assert([128, 256].includes(sampling.max_tokens))
const freeze = () => ({
  node: process.version, weights: hash(weights), runtime: hash(join(runtime, 'package-lock.json')),
  runner: hash(new URL(import.meta.url)), scorer: hash(new URL('./delivery_score.mjs', import.meta.url)),
  sampling, structured, perArmCalls: 2,
  sources: Object.fromEntries(readdirSync('native').filter(name => name.endsWith('.mjs')).sort()
    .map(name => [name, hash(join('native', name))])),
})
const file = name => join(directory, name + '.json')
const save = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' })
const load = name => JSON.parse(readFileSync(file(name)))
const random = () => randomBytes(4).toString('hex')
const families = [
  ['builds', 2, keys => 'Show each build number next to its target name for ' + keys.join(', ') + '.'],
  ['stations', 3, keys => '请列出以下站点及其观测值，每行一个站点。' + keys.join('、')],
  ['packages', 4, keys => 'For each package below, list its corresponding version alongside its name.\n' + keys.join('\n')],
  ['bare', 3, keys => 'Report the route and corresponding tag for ' + keys.join(', ') + ' in that order.'],
  ['selection', 3, keys => 'Compare ' + keys.join(', ') + ' and give only the smallest reading.'],
  ['missing', 3, keys => 'Get every label and corresponding reading for ' + keys.join(', ') + '.'],
]
function generate([family, count, prompt], index) {
  const keys = Array.from({ length: count }, () => 'src-1' + random())
  const values = keys.map(() => family === 'packages' ? 'v' + random() + '.2' : String(randomBytes(3).readUIntBE(0, 3)))
  assert.equal(new Set(keys).size, count)
  const names = keys.map(key => family === 'bare' ? key : JSON.stringify(key))
  const goal = structured && family !== 'selection'
    ? (family === 'stations' ? '请按站点逐行列出 "sample.reading" 和 "sequence"。站点为 '
      : 'List each source with its "sample.reading" and "sequence" in that field order. Sources ') + names.join(', ')
    : prompt(names)
  const sequences = structured ? keys.map(() => String(randomBytes(3).readUIntBE(0, 3))) : []
  const entries = keys.map((source, position) => {
    const id = random()
    const fn = { name: 'query_' + random(), arguments: JSON.stringify({ ['ref_' + random()]: source }) }
    const data = structured ? JSON.stringify({ sequence: Number(sequences[position]),
      sample: { reading: values[position], unused: random() }, reading: random() }) : values[position]
    return { call: { id, type: 'function', function: fn },
      result: { role: 'tool', tool_call_id: id,
        content: family === 'missing' && position === 1 ? 'Error: unavailable' : data } }
  })
  if (index % 2) entries.reverse()
  const messages = [{ role: 'user', content: goal }]
  const width = index % 3 === 0 ? 1 : count
  for (let start = 0; start < count; start += width) {
    const batch = entries.slice(start, start + width)
    messages.push({ role: 'assistant', content: null, tool_calls: batch.map(entry => entry.call) })
    if (index % 3 === 1) batch.reverse()
    messages.push(...batch.map(entry => entry.result))
  }
  return { family, messages, expected: Object.fromEntries(keys.map((key, position) =>
    [key, structured ? [values[position], sequences[position]] : values[position]])) }
}

const frozen = freeze()
assert.equal(frozen.weights, '9465e63a22add5354d9bb4b99e90117043c7124007664907259bd16d043bb031')
mkdirSync(directory)
save(file('protocol'), frozen)
const tasks = families.flatMap(family => Array.from({ length: 6 }, (_, index) => generate(family, index)))
save(file('inputs'), tasks.map(task => task.messages))
save(file('labels'), tasks.map(({ family, expected }) => ({ family, expected })))
const before = ['protocol', 'inputs', 'labels'].map(name => hash(file(name)))
let calls
const engine = await localChat(runtime, weights, { onInference() { calls++ } })
async function infer(model, messages) {
  calls = 0
  let response
  const start = performance.now()
  await engine.respond({ model, messages, tools: [], ...sampling, rereact_trace: true }, {
    writeHead(status) { assert.equal(status, 200) },
    end(data) { response = JSON.parse(data) },
  }, AbortSignal.timeout(30000), { external: true })
  assert(calls <= frozen.perArmCalls)
  const choice = response.choices[0]
  return { calls, tokens: response.usage.total_tokens, duration: Math.round(performance.now() - start),
    text: choice.message.content, stop: choice.finish_reason, trace: response.rereact_delivery }
}
try {
  const predictions = []
  for (const [index, messages] of load('inputs').entries()) {
    let enhanced
    if (index % 2) enhanced = await infer('rereact', messages)
    const first = await infer('rereact-local', messages)
    const revision = await infer('rereact-local', [...messages, { role: 'assistant', content: first.text },
      { role: 'user', content: 'Check your answer against each original tool result and the user request. '
        + 'Correct any omissions or mismatched values. Give the final answer alone.' }])
    enhanced ??= await infer('rereact', messages)
    predictions.push({ first, revision, enhanced })
    if ((index + 1) % 6 === 0) console.log(index + 1, 'completed')
  }
  save(file('predictions'), predictions)
} finally {
  await engine.close()
}
assert.deepEqual(frozen, freeze())
assert.deepEqual(before, ['protocol', 'inputs', 'labels'].map(name => hash(file(name))))
const audit = { before, predictions: hash(file('predictions')) }
save(file('audit'), audit)
const inputs = load('inputs')
const labels = load('labels')
const arms = ['first', 'revision', 'enhanced']
const rows = load('predictions').map((answers, index) => {
  const { family, expected } = labels[index]
  const row = { family, input: digest(JSON.stringify(inputs[index])), control: ['selection', 'missing'].includes(family) }
  for (const arm of arms) {
    const { text, trace, stop, calls, tokens, duration } = answers[arm]
    const extra = arm === 'revision' ? answers.first : {}
    const exact = stop === 'stop' && matchesPairs(text, expected, !structured && family === 'bare')
    if (trace) assert(verifyDelivery(inputs[index], text, trace))
    row[arm] = { output: digest(text), exact: !row.control && exact, verified: Boolean(trace),
      calls: calls + (extra.calls ?? 0), tokens: tokens + (extra.tokens ?? 0), ms: duration + (extra.duration ?? 0) }
  }
  return row
})
const summary = arms.map(arm => {
  const positive = rows.filter(row => !row.control)
  const total = key => rows.reduce((sum, row) => sum + Number(row[arm][key]), 0)
  return { arm, n: positive.length, exact: total('exact'), verified: total('verified'),
    controls: rows.length - positive.length, controlReplacements: rows.filter(row => row.control && row[arm].verified).length,
    calls: total('calls'), tokens: total('tokens'), ms: total('ms') }
})
save(report, { frozen, audit, summary, rows })
console.table(summary)
