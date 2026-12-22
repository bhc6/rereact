import { randomBytes } from 'node:crypto'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { digest } from '../native/policy.mjs'
import { reviewEdit } from '../native/edit-review.mjs'
import { localChat } from '../native/local.mjs'

const [runtime, weights, output] = process.argv.slice(2)
const hostCheck = process.argv[5] === '--verify'
const freeze = () => ({
  hostCheck,
  model: digest(readFileSync(weights)), script: digest(readFileSync(new URL(import.meta.url))),
  sources: Object.fromEntries(readdirSync('native').filter(name => name.endsWith('.mjs')).sort()
    .map(name => [name, digest(readFileSync('native/' + name))])),
})
const protocol = freeze()
const fixtures = []
for (const [first, second] of [['west', 'east'], ['start', 'end'], ['low', 'high']]) {
  for (const reverse of [false, true]) {
    const [left, right, value] = Array.from({ length: 3 }, () => randomBytes(3).toString('hex'))
    assert.equal(new Set([left, right, value]).size, 3)
    const lines = [first + '=' + left, second + '=' + right]
    const source = (reverse ? lines.reverse() : lines).join('\n')
    const goal = 'Edit settings.ini to set ' + first + ' to ' + value + '. Keep every other setting unchanged.'
    for (const [kind, oldText] of [['correct', left], ['wrong', right], ['absent', 'unknown']])
      fixtures.push({ goal, source, kind, oldText, value, target: source.replace(left, value) })
  }
}
const seal = digest(JSON.stringify(fixtures))
const engine = await localChat(runtime, weights)
const rows = []
try {
  for (const { goal, source, oldText, value } of fixtures) {
    const path = 'settings.ini'
    const history = [{ role: 'assistant', content: null, tool_calls: [{ id: 'read1', type: 'function',
      function: { name: 'read', arguments: JSON.stringify({ path, offset: 1, limit: 8 }) } }] },
    { role: 'tool', tool_call_id: 'read1', content: source }]
    const request = { model: 'rereact-local', temperature: 0, messages: [{ role: 'user', content: goal }, ...history],
      tools: [{ function: { name: 'edit', parameters: { properties: { path: {}, edits: {} } } } }] }
    const answer = { calls: [{ functionName: 'edit', params: { path, edits: [{ oldText, newText: value }] } }] }
    const row = { tokens: 0 }
    const reviewed = await reviewEdit({ goal, history }, request, answer, async input => {
      let response
      await engine.respond(input, { writeHead() {}, end(data) { response = JSON.parse(data) } },
        AbortSignal.timeout(60000), { external: true })
      row.tokens += response.usage.total_tokens
      const result = response.choices[0]
      return { content: result.message.content, truncated: result.finish_reason !== 'stop' }
    }, trace => { row.trace = trace }, hostCheck ? ({ candidate, complete }) => {
      if (!complete) return { status: 'unknown' }
      const lines = candidate.split('\n')
      const original = source.split('\n')
      if (lines.length !== original.length || lines.some((line, index) =>
        line.split('=')[0] !== original[index].split('=')[0] || line.split('=').length !== 2))
        return { status: 'fail', feedback: 'Preserve the original keys and line count.' }
      const changed = lines.filter((line, index) => line !== original[index])
      if (changed.length !== 1 || !goal.includes(' ' + changed[0].split('=')[0] + ' '))
        return { status: 'fail', feedback: 'Only the requested field may change.' }
      return changed[0].split('=')[1] === value ? { status: 'pass' } :
        { status: 'fail', feedback: 'Use the value supplied by the user.' }
    } : undefined)
    row.edit = reviewed.calls?.[0]?.params.edits[0]
    rows.push(row)
  }
} finally {
  await engine.close()
}
assert.deepEqual(protocol, freeze())
assert.equal(seal, digest(JSON.stringify(fixtures)))
for (const [index, row] of rows.entries()) {
  const { source, target, kind } = fixtures[index]
  row.kind = kind
  row.correct = Boolean(row.edit && source.replace(row.edit.oldText, () => row.edit.newText) === target)
  console.log(kind, row.trace?.accepted, row.correct)
}
writeFileSync(output, JSON.stringify({ protocol, seal, fixtures, rows }, null, 2) + '\n', { flag: 'wx' })
