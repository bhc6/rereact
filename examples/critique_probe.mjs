import { writeFileSync } from 'node:fs'
import { localChat } from '../native/local.mjs'
import { refineHypothesis } from '../native/investigation.mjs'
import { compileScalar } from '../native/semantic.mjs'

const [runtime, weights, output] = process.argv.slice(2)
const engine = await localChat(runtime, weights)
const rows = []
try {
  for (const [name, before, factor, bias] of [
    ['shift', 'x - 2', 1, 3], ['extend', 'x + 1', 2, 3], ['scale', 'x * 5', 3, -1],
    ['adjust', 'x * 4', -2, 7], ['offset', 'x - 1', 5, -8], ['reflect', 'x + 3', -1, 4],
  ]) {
    const expected = value => factor * value + bias
    const source = 'def ' + name + '(x):\n    return ' + before
    const unit = { source, head: ['', '', 'def', name] }
    const issue = 'Repair this linear function using the examples.\n' + [0, 2].map(value =>
      'assert ' + name + '(' + value + ') == ' + expected(value)).join('\n')
    const events = []
    let tokens = 0
    const code = await refineHypothesis(unit, issue, '', [], async (prompt, cap) => {
      let response
      await engine.respond({ model: 'rereact-local', messages: [{ role: 'user', content: prompt }],
        tools: [], temperature: 0, max_tokens: cap }, { writeHead() {}, end(data) { response = JSON.parse(data) } },
      AbortSignal.timeout(60000), { external: true })
      tokens += response.usage.total_tokens
      if (response.choices[0].finish_reason === 'stop') return { content: response.choices[0].message.content }
    }, event => events.push(event))
    const compiled = code && compileScalar(code)
    const passed = Boolean(compiled && [-7, 1, 11].every(value => compiled.evaluate([value]) === expected(value)))
    rows.push({ name, events, tokens, passed })
    console.log(name, events.map(item => item.outcome), passed)
  }
  writeFileSync(output, JSON.stringify(rows, null, 2) + '\n', { flag: 'wx' })
} finally {
  await engine.close()
}
