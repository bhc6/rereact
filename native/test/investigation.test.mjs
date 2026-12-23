import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { denial } from '../../examples/repo_guard.mjs'
import { automatic } from '../local.mjs'
import { investigate, refineHypothesis } from '../investigation.mjs'
import { currentTask } from '../scaling.mjs'

const goal = 'Fix this project. Search and edit under lib/.\n\nReject invalid quantity in Parcel.'
const schema = (name, properties) => ({ function: { name, parameters: { properties } } })
function fixture(pi, content = goal) {
  const file = pi ? 'path' : 'file_path'
  const tools = [schema('grep', { pattern: {}, path: {} }),
    schema('read', { [file]: {}, offset: {}, limit: {} }),
    schema('edit', pi ? { path: {}, edits: { items: { properties: { oldText: {}, newText: {} } } } }
      : { file_path: {}, old_string: {}, new_string: {} })]
  const messages = [{ role: 'user', content }]
  const request = { messages, tools }
  const controller = new AbortController()
  const run = (infer = assert.fail) => investigate(request, currentTask(messages), infer, controller.signal)
  const push = (step, result) => {
    const id = String(messages.length)
    const [{ functionName, params }] = step.calls
    messages.push({ role: 'assistant', tool_calls: [{ id, function: { name: functionName, arguments: JSON.stringify(params) } }] },
      { role: 'tool', tool_call_id: id, content: result })
  }
  return { run, request, push, file, messages, controller }
}
const path = 'lib/ship.py'
const text = (pi, offset, code) => pi ? code : '<path>' + path + '</path>\n<type>file</type>\n<content>\n' +
  code.split('\n').map((line, index) => (offset + index) + ': ' + line).join('\n') +
  '\n\n(End of file - total ' + (offset + code.split('\n').length - 1) + ' lines)\n</content>'
for (const pi of [true, false]) {
  test('search, descend through class, edit exact observed method and read back ' + (pi ? 'Pi' : 'DSH'), async () => {
    const { run, push, file } = fixture(pi)
    const search = await run()
    assert.equal(search.calls[0].params.path, 'lib')
    push(search, pi ? 'ship.py:3: class Parcel:\nship.py:9:     function quantity is invalid' :
      'Found 2 matches\n\nlib\\ship.py\nLine 3: class Parcel:\nLine 9:     function quantity is invalid')
    const read = await run()
    assert.equal(read.calls[0].params[file], path)
    const code = '    def __init__(self, quantity):\n        self.quantity = quantity'
    push(read, text(pi, 3, 'class Parcel:\n' + code))
    const child = await run()
    assert.equal(child.calls[0].params.offset, 4)
    push(child, text(pi, 4, code))
    const edit = await run(async request => ({ content: request.max_tokens === 96 ? 'PASS'
      : 'if quantity < 0:\n    raise ValueError("negative")' }))
    const params = edit.calls[0].params
    assert.equal(params[file], path)
    assert.equal(pi ? params.edits[0].oldText : params.old_string, code)
    const changed = pi ? params.edits[0].newText : params.new_string
    assert.match(changed, /if quantity < 0:/)
    push(edit, 'OK')
    const check = await run()
    assert.deepEqual(check, child)
    push(check, text(pi, 4, changed))
    assert.match((await run()).content, /Read back.*unverified/)
  })
}

test('Chinese request and renamed JavaScript function preserve source and model policy', async () => {
  const { run, messages, push } = fixture(true, '请修复项目，搜索并修改 core/ 下的逻辑。\n\n修复 adjustPrice() 的计算错误。')
  messages.unshift({ role: 'developer', content: 'Preserve API.' })
  push(await run(), 'tax.js:2: function adjustPrice(amount) {')
  const code = 'function adjustPrice(amount) {\n  return amount - 2\n}'
  push(await run(), code)
  const changed = code.replace('- 2', '+ 2')
  const replies = ['Add two.', '\x60\x60\x60js\n' + changed + '\n\x60\x60\x60', 'PASS']
  const edit = await run(async request => {
    assert.equal(request.messages[0].role, 'developer')
    return { content: replies.shift() }
  })
  assert.deepEqual(edit.calls[0].params, { path: 'core/tax.js', edits: [{ oldText: code, newText: changed }] })
})

test('ignore traversal, tests and unconfirmed lines, stop after bounded search', async () => {
  const { run, push } = fixture(true)
  push(await run(), '../evil.py:1: class Parcel:\ntests/ship.py:1: class Parcel:\nship.py:1: class Parcel:')
  const step = await run()
  assert.equal(step.calls[0].params.path, path)
  push(step, 'class Different:')
  const retry = await run()
  assert.equal(retry.calls[0].functionName, 'grep')
  push(retry, 'No matches found')
  assert.match((await run()).content, /unresolved/)
})

test('leave explicit restrictions, unknown tools, batches, failed approvals and cancellation alone', async () => {
  for (const instruction of ['Do not edit.', 'Read-only.', '不要修改。', 'Ask first.'])
    assert.equal(await fixture(false, goal + '\n' + instruction).run(), undefined)
  const { run, push, request, messages, controller } = fixture(true)
  request.tool_choice = 'none'
  assert.equal(await run(), undefined)
  delete request.tool_choice
  push(await run(), 'Permission denied')
  assert.equal(await run(), undefined)
  messages.at(-1).content = 'parcel.py:2: class Parcel:\nshipping.py:3: class Parcel:'
  controller.abort()
  await assert.rejects(run(), { name: 'AbortError' })
  messages.at(-2).tool_calls.push(messages.at(-2).tool_calls[0])
  assert.equal(await run(), undefined)
  messages.splice(1)
  request.tools[1].function.parameters.required = ['another']
  assert.equal(await run(), undefined)
})

test('runtime preserves direct generation when disabled', async () => {
  const { request, controller } = fixture(true)
  const result = await automatic(request, async () => ({ content: 'direct' }), controller.signal, text => text.length, { repair: 'off' })
  assert.equal(result.content, 'direct')
})

test('prefer a named type over a property followed by a parenthetical example', async () => {
  const { run, push } = fixture(true, 'Repair the project. Locate and modify pkg/.\n\nReject an invalid weight (negative) in Cargo.')
  push(await run(), 'labels.py:3: def weight(self):\nfreight.py:20: class Cargo:')
  assert.equal((await run()).calls[0].params.path, 'pkg/freight.py')
})

test('reject a docstring-only proposal and avoid moving to an unrelated method', async () => {
  const { run, push } = fixture(true, 'Update this project. Inspect and edit lib/.\n\nMake convert() use factor.')
  push(await run(), 'units.py:3: def convert(size):\nvalues.py:4: def factor():')
  const code = 'def convert(size):\n    """Units."""\n    return size'
  push(await run(), code)
  const answers = ['Multiply size.', '\x60\x60\x60python\n' + code.replace('Units', 'Changed') + '\n\x60\x60\x60']
  const retry = await run(async () => ({ content: answers.shift() }))
  assert.equal(retry.calls[0].functionName, 'grep')
  push(retry, 'values.py:4: def factor():')
  assert.match((await run()).content, /unresolved/)
})

test('trial guard distinguishes missing file and out-of-scope access without allowing either', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'repo-guard-'))
  try {
    mkdirSync(join(cwd, 'src'))
    writeFileSync(join(cwd, 'file'), 'data')
    assert.equal(denial('read', { path: 'src/absent' }, cwd), 'File not found')
    assert.equal(denial('read', { path: 'src/absent/deep/file' }, cwd), 'File not found')
    assert.equal(denial('read', { path: '../absent/deep/file' }, cwd), 'Outside trial scope')
    assert.equal(denial('read', { path: '.git/absent/file' }, cwd), 'Outside trial scope')
    assert.equal(denial('edit', { path: 'src/tests/absent/file' }, cwd), 'Outside trial scope')
    assert.equal(denial('read', { path: '../absent' }, cwd), 'Outside trial scope')
    assert.equal(denial('edit', { path: 'file' }, cwd), 'Outside trial scope')
    assert.equal(denial('read', { path: 'file' }, cwd), undefined)
  } finally { rmSync(cwd, { recursive: true, force: true }) }
})

const unit = { source: 'def normalize(x):\n    return x - 1', head: ['', '', 'def', 'normalize'] }
const answer = delta => '\x60\x60\x60python\n' + unit.source.replace('- 1', delta) + '\n\x60\x60\x60'
test('a failing supplied example reopens the proposal and every example is replayed', async () => {
  const replies = ['Offset.', answer('+ 3'), 'Smaller offset.', answer('+ 2')]
  const events = []
  const issue = 'Change normalize.\nassert normalize(1) == 3\nassert normalize(-2) == 0'
  const result = await refineHypothesis(unit, issue, '', [], async prompt => {
    if (replies.length <= 2) assert.match(prompt, /"observed":4/)
    return { content: replies.shift() }
  }, event => events.push(event))
  assert.match(result, /return x \+ 2/)
  assert.deepEqual(events.map(item => item.outcome), ['counterexample', 'assertions'])
  assert.equal(events[1].retry, true)
  assert.equal(events[1].source, events[0].source)
  assert.notEqual(events[1].candidate, events[0].candidate)
})

test('model critique is isolated, duplicate rejection ends the branch, malformed verdicts cannot approve', async () => {
  const replies = ['One.', answer('+ 1'), 'FAIL negative numbers', 'Two.', answer('+ 1')]
  const events = []
  const result = await refineHypothesis(unit, 'Change normalize.', '', [], async prompt => {
    if (replies.length === 3) assert.doesNotMatch(prompt, /One\./)
    if (replies.length === 2) assert.match(prompt, /negative numbers/)
    return { content: replies.shift() }
  }, event => events.push(event))
  assert.equal(result, undefined)
  assert.deepEqual(events.map(item => item.outcome), ['model-fail', 'duplicate'])
  const malformed = ['One.', answer('+ 1'), 'PASS but uncertain', 'Two.', answer('+ 2'), 'UNKNOWN']
  assert.equal(await refineHypothesis(unit, 'Change normalize.', '', [],
    async () => ({ content: malformed.shift() })), undefined)
  assert.equal(malformed.length, 0)
})
