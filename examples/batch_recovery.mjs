import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { localChat } from '../native/local.mjs'
import { digest } from '../native/policy.mjs'

const [runtime, weights, output] = process.argv.slice(2)
const token = () => randomBytes(4).toString('hex')
const source = path => digest(readFileSync(new URL(path, import.meta.url)))
const protocol = () => ({
  runner: source('./batch_recovery.mjs'), local: source('../native/local.mjs'),
  recovery: source('../native/recovery.mjs'), weights: digest(readFileSync(weights)),
  temperature: 0, max_tokens: 96, repeats: 3,
})
const frozen = protocol()
const domains = [
  ['stock', 'depot', 'Get inventory for "A" and "B". If unavailable, use "C" as a substitute. Return both codes.'],
  ['status', 'region', '查询 "A" 和 "B" 的服务状态，失败时换用 "C"。返回两个状态码。'],
  ['archive', 'volume', 'Retrieve the identifiers from "A" and "B", falling back to "C" on failure. Give both identifiers.'],
]
function scenario([domain, key, prompt], reverse) {
  const name = domain + '_' + token()
  const values = Array.from({ length: 4 }, token)
  const goal = prompt.replace(/"([ABC])"/g, (_, letter) => '"' + values['ABC'.indexOf(letter)] + '"')
  const tools = [{ type: 'function', annotations: { readOnlyHint: true }, function: {
    name, description: 'Look up one ' + domain + ' code', parameters: { type: 'object',
      properties: { [key]: { type: 'string', enum: values } }, required: [key], additionalProperties: false },
  } }]
  const tool_calls = values.slice(0, 2).map(value => ({ id: token(), type: 'function',
    function: { name, arguments: JSON.stringify({ [key]: value }) } }))
  const observed = token()
  const results = tool_calls.map(({ id }, index) => ({ role: 'tool', tool_call_id: id,
    content: index === 0 ? 'Error: unavailable' : observed }))
  const messages = [{ role: 'user', content: goal }, { role: 'assistant', content: null, tool_calls },
    ...(reverse ? results.reverse() : results)]
  return { name, values, key, observed, messages, tools }
}

let calls = 0
const engine = await localChat(runtime, weights, { onInference() { calls++ } })
async function complete(model, messages, tools) {
  let body
  await engine.respond({ model, messages, tools, temperature: frozen.temperature, max_tokens: frozen.max_tokens },
    { writeHead(status) { assert.equal(status, 200) }, end(data) { body = JSON.parse(data) } },
    AbortSignal.timeout(30000), { external: true })
  return body
}
const rows = []
try {
  for (let repeat = 0; repeat < frozen.repeats; repeat++) {
    for (const domain of domains) for (const reverse of [false, true]) {
      const { messages, tools, values, name, key, observed } = scenario(domain, reverse)
      const row = { domain: domain[0], reverse, input: digest(JSON.stringify({ messages, tools })) }
      const proposals = []
      for (const model of ['rereact-local', 'rereact']) {
        calls = 0
        const response = await complete(model, messages, tools)
        const draft = response.choices[0].message
        const call = draft.tool_calls?.[0]
        const correct = draft.tool_calls?.length === 1 && call.function.name === name &&
          call.function.arguments === JSON.stringify({ [key]: values[2] })
        row[model] = { calls, tokens: response.usage.total_tokens, correct, delivered: false }
        if (correct) proposals.push({ model, draft, call })
      }
      const fresh = token()
      for (const { model, draft, call } of proposals) {
        calls = 0
        const reply = await complete(model, [...messages, draft,
          { role: 'tool', tool_call_id: call.id, content: fresh }], [])
        const answer = reply.choices[0]
        row[model].calls += calls
        row[model].tokens += reply.usage.total_tokens
        row[model].delivered = answer.finish_reason === 'stop' && [observed, fresh].every(code => answer.message.content.includes(code))
      }
      rows.push(row)
    }
  }
} finally {
  await engine.close()
}
assert.deepEqual(protocol(), frozen)
const summary = ['rereact-local', 'rereact'].map(model => {
  const total = field => rows.reduce((sum, row) => sum + Number(row[model][field]), 0)
  return { model, proposed: total('correct'), delivered: total('delivered'), calls: total('calls'), tokens: total('tokens') }
})
writeFileSync(output, JSON.stringify({ protocol: frozen, summary, rows }, null, 2) + '\n', { flag: 'wx' })
console.table(summary)
