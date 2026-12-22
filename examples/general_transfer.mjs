import { randomBytes, randomInt } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { localChat } from '../native/local.mjs'
import { digest } from '../native/policy.mjs'
import assert from 'node:assert/strict'

const [runtime, weights, output] = process.argv.slice(2)
const freeze = () => ({
  model: digest(readFileSync(weights)), script: digest(readFileSync(new URL(import.meta.url))),
  sources: Object.fromEntries(readdirSync('native').filter(name => name.endsWith('.mjs')).sort()
    .map(name => [name, digest(readFileSync('native/' + name))])),
})
const protocol = freeze()
const inputs = []
const targets = []
function add(group, prompt, ...values) {
  inputs.push({ group, prompt })
  targets.push(values.map(String))
}
for (let round = 0; round < 4; round++) {
  const left = randomInt(45, 91), right = randomInt(11, 35)
  const first = randomBytes(4).toString('hex'), second = randomBytes(4).toString('hex')
  add('difference', 'Output only the result of subtracting ' + right + ' from ' + left + '.', left - right)
  add('ordered', 'Return only these two codes in reverse order separated by a comma and no spaces. ' +
    first + ' ' + second, second, first)
  add('lookup', '已知甲的编号为 ' + first + '，乙的编号为 ' + second + '。仅返回乙的编号。', second)
}
const seal = digest(JSON.stringify({ inputs, targets }))
const engine = await localChat(runtime, weights, { zeroDomain: true })
const rows = []
try {
  for (const [index, { group, prompt }] of inputs.entries()) {
    const row = { group, prompt }
    const arms = ['rereact-local', 'rereact']
    for (const model of index % 2 ? arms.reverse() : arms) {
      let response
      await engine.respond({ model, messages: [{ role: 'user', content: prompt }],
        tools: [], temperature: 0, max_tokens: 256, rereact_trace: true },
      { writeHead() {}, end(data) { response = JSON.parse(data) } },
      AbortSignal.timeout(60000), { external: true })
      const result = response.choices[0]
      row[model] = { text: result.message.content.trim(), reason: result.finish_reason,
        tokens: response.usage.total_tokens, merges: response.rereact_reasoning?.nodes.length ?? 0 }
    }
    rows.push(row)
  }
} finally {
  await engine.close()
}
assert.deepEqual(protocol, freeze())
assert.equal(seal, digest(JSON.stringify({ inputs, targets })))
for (const [index, row] of rows.entries()) {
  row.targets = targets[index]
  for (const model of ['rereact-local', 'rereact']) {
    const item = row[model]
    item.exact = item.reason === 'stop' && item.text === row.targets.join(',')
    item.containsAll = row.targets.every(value => item.text.includes(value))
  }
}
for (const model of ['rereact-local', 'rereact']) console.log(model,
  rows.filter(row => row[model].exact).length, rows.filter(row => row[model].containsAll).length)
writeFileSync(output, JSON.stringify({ protocol, seal, rows }, null, 2) + '\n', { flag: 'wx' })
