import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { digest } from '../native/policy.mjs'
import { localChat } from '../native/local.mjs'
import { compileScalar } from '../native/semantic.mjs'

const [runtime, weights, output] = process.argv.slice(2)
const freeze = () => ({
  model: digest(readFileSync(weights)), script: digest(readFileSync(new URL(import.meta.url))),
  sources: Object.fromEntries(readdirSync('native').filter(file => file.endsWith('.mjs')).sort()
    .map(file => [file, digest(readFileSync('native/' + file))])),
})
const protocol = freeze()
const tasks = [], withheld = []
function add(group, name, before, examples, tests, expected) {
  const source = 'def ' + name + '(x):\n    return ' + before
  const goal = 'Fix this ' + group + ' function in unit.py using edit. Keep the signature unchanged.\n' +
    examples.map(value => 'assert ' + name + '(' + JSON.stringify(value) + ') == ' + JSON.stringify(expected(value))).join('\n')
  tasks.push({ name, group, source, goal })
  withheld.push(tests.map(value => [value, expected(value)]))
}
for (const [name, before, factor, bias] of [
  ['shift', 'x - 2', 1, 3], ['extend', 'x + 1', 2, 3], ['scale', 'x * 5', 3, -1],
  ['adjust', 'x * 4', -2, 7], ['offset', 'x - 1', 5, -8], ['reflect', 'x + 3', -1, 4],
]) add('linear', name, before, [0, 2], [-7, 1, 11], value => factor * value + bias)
for (const [name, before, expected] of [
  ['clean', 'x.upper()', value => value.trim()],
  ['canonical', 'x.strip()', value => value.trim().toLowerCase()],
  ['label', 'x.lower()', value => value.toUpperCase()],
  ['align', 'x.strip()', value => value.trimStart()],
  ['suffix', 'x.strip()', value => value.trimEnd()],
  ['enclose', 'x', value => '[' + value + ']'],
]) add('string', name, before, [' aB ', 'Zx '], ['  Q', 'dE  ', ''], expected)
const seal = digest(JSON.stringify([tasks, withheld]))
const string = { type: 'string' }
const tools = [{ type: 'function', function: { name: 'edit', description: 'Replace one exact substring in the file.',
  parameters: { type: 'object', additionalProperties: false, required: ['file_path', 'old_string', 'new_string'],
    properties: { file_path: string, old_string: string, new_string: string } } } }]
const ablate = process.argv[5] === '--ablate'
const arms = ablate ? ['rereact-local', 'single', 'rereact'] : ['rereact-local', 'rereact']
const rows = []
const options = { zeroDomain: true }
let reviews
const engine = await localChat(runtime, weights, { zeroDomain: true,
  get recursion() { return options.recursion },
  onReasoning(event) { reviews.push(event) } })
try {
  for (const [index, task] of tasks.entries()) {
    const read = { file_path: 'unit.py', offset: 1, limit: 100 }
    const messages = [{ role: 'user', content: task.goal },
      { role: 'assistant', content: null, tool_calls: [{ id: 'read1', type: 'function',
        function: { name: 'read', arguments: JSON.stringify(read) } }] },
      { role: 'tool', tool_call_id: 'read1', content: '<path>unit.py</path>\n<type>file</type>\n<content>\n' +
        task.source.split('\n').map((line, number) => (number + 1) + ': ' + line).join('\n') +
        '\n\n(End of file - total 2 lines)\n</content>' }]
    const row = { ...task }
    for (const arm of index % 2 ? [...arms].reverse() : arms) {
      const model = arm === 'single' ? 'rereact' : arm
      options.recursion = arm !== 'single'
      reviews = []
      let response
      const start = performance.now()
      await engine.respond({ model, messages, tools, temperature: 0, max_tokens: 512, rereact_trace: true },
        { writeHead() {}, end(data) { response = JSON.parse(data) } }, AbortSignal.timeout(60000), { external: true })
      const { message, finish_reason: reason } = response.choices[0]
      const calls = message.tool_calls ?? []
      const result = { ms: Math.round(performance.now() - start), tokens: response.usage.total_tokens,
        reason, trace: response.rereact_reasoning }
      if (calls.length === 1 && calls[0].function.name === 'edit') {
        const args = JSON.parse(calls[0].function.arguments)
        result.proposal = args
        const { file_path: path, old_string: before, new_string: after } = args
        if (path === read.file_path && before && before !== after && task.source.includes(before) &&
            task.source.indexOf(before) === task.source.lastIndexOf(before))
          result.candidate = task.source.replace(before, () => after)
      }
      row[arm] = { ...result, reviews }
    }
    rows.push(row)
  }
} finally { await engine.close() }
assert.deepEqual(protocol, freeze())
assert.equal(seal, digest(JSON.stringify([tasks, withheld])))
for (const [index, row] of rows.entries()) {
  row.tests = withheld[index]
  for (const model of arms) {
    const item = row[model], compiled = compileScalar(item.candidate)
    item.passed = Boolean(compiled && compiled.signature === compileScalar(row.source).signature &&
      row.tests.every(([input, expected]) => compiled.evaluate([input]) === expected))
  }
  console.log(row.name, ...arms.map(model => row[model].passed), row.rereact.trace?.attempts?.map(item => item.execution ?? item.reason))
}
writeFileSync(output, JSON.stringify({ protocol, arms, seal, rows }, null, 2) + '\n', { flag: 'wx' })
