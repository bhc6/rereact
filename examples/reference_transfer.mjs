import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { digest } from '../native/policy.mjs'
import { localChat } from '../native/local.mjs'

const [runtime, weights, output] = process.argv.slice(2)
const freeze = () => ({
  model: digest(readFileSync(weights)), script: digest(readFileSync(new URL(import.meta.url))),
  sources: Object.fromEntries(readdirSync('native').filter(name => name.endsWith('.mjs')).sort()
    .map(name => [name, digest(readFileSync('native/' + name))])),
})
const protocol = freeze()
const models = ['rereact-local', 'rereact']
const fixtures = []
for (const [search, read, key] of [
  ['find_parcels', 'fetch_parcel', 'parcel_id'], ['search_sensors', 'getSensor', 'sensorId'],
]) {
  for (const label of ['amber', 'jade', 'pearl']) {
    const records = ['amber', 'jade', 'pearl'].map(name => ({
      name, [key]: randomBytes(4).toString('hex'), code: randomBytes(5).toString('hex'),
    }))
    fixtures.push({ search, read, key, label, records })
  }
}
const seal = digest(JSON.stringify(fixtures))
const tool = (name, description, key) => ({ type: 'function', function: {
  name, description, parameters: { type: 'object', additionalProperties: false,
    properties: { [key]: { type: 'string' } }, required: [key] },
} })
const engine = await localChat(runtime, weights, { zeroDomain: true })
async function run(model, { search, read, key, label, records }) {
  const tools = [tool(search, 'List the available records.', 'query'), tool(read, 'Read a code by ID.', key)]
  const messages = [
    { role: 'user', content: 'Search records, then read the one named ' + label + '. Return only its code.' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'list', type: 'function',
      function: { name: search, arguments: '{"query":"*"}' } }] },
    { role: 'tool', tool_call_id: 'list', content: JSON.stringify(records.map(record =>
      ({ name: record.name, [key]: record[key] }))) },
  ]
  const result = { tokens: 0, selections: 0, merges: 0, text: '' }
  for (let step = 0; step < 2; step++) {
    let response
    await engine.respond({ model, messages, tools, temperature: 0, max_tokens: 256, rereact_trace: true },
      { writeHead() {}, end(data) { response = JSON.parse(data) } }, AbortSignal.timeout(60000), { external: true })
    result.tokens += response.usage.total_tokens
    result.selections += Number(response.rereact_reasoning?.kind === 'reference')
    result.merges += response.rereact_reasoning?.nodes?.length ?? 0
    const { message, finish_reason: reason } = response.choices[0]
    result.reason = reason
    if (reason === 'stop') result.text = message.content?.trim() ?? ''
    if (step || message.tool_calls?.length !== 1) break
    const call = message.tool_calls[0]
    const args = JSON.parse(call.function.arguments)
    if (call.function.name !== read || Object.keys(args).length !== 1) break
    result.id = args[key]
    const record = records.find(item => item[key] === result.id)
    if (!record) break
    messages.push(message, { role: 'tool', tool_call_id: call.id, content: record.code })
  }
  return result
}
const rows = []
try {
  for (const [index, fixture] of fixtures.entries()) {
    const row = {}
    for (const model of index % 2 ? [...models].reverse() : models) row[model] = await run(model, fixture)
    rows.push(row)
  }
} finally {
  await engine.close()
}
assert.deepEqual(protocol, freeze())
assert.equal(seal, digest(JSON.stringify(fixtures)))
for (const model of models) {
  for (const [index, row] of rows.entries()) {
    const { key, records, label } = fixtures[index]
    const target = records.find(record => record.name === label)
    row[model].selected = row[model].id === target[key]
    row[model].exact = row[model].selected && row[model].text === target.code
  }
  console.log(model, rows.filter(row => row[model].selected).length, rows.filter(row => row[model].exact).length)
}
writeFileSync(output, JSON.stringify({ protocol, seal, fixtures, rows }, null, 2) + '\n', { flag: 'wx' })
