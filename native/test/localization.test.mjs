import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { automatic } from '../local.mjs'
import { marker, repositoryIssue, Verification } from '../verification.mjs'
import { suiteCommand } from '../failures.mjs'

const goal = 'Repair this project. Edit the implementation and run pytest.\n\nLedger.calculate() returns an incorrect total.'
const path = 'src/ledger.py'
const source = '    def calculate(self, value):\n        return value - 2'
const change = source.replace('- 2', '+ 1')
const tools = ['rereact_split', 'grep', 'read', 'edit', 'bash'].map(name => ({ function: { name } }))
const user = content => ({ role: 'user', content })
const status = code => user(marker + 'repository-' + code + '</system-reminder>')
const envelope = (text, offset = 5) => {
  const lines = text.split('\n')
  return '<path>' + path + '</path>\n<type>file</type>\n<content>\n' +
    lines.map((line, index) => offset + index + ': ' + line).join('\n') +
    '\n\n(End of file - total ' + (lines.length + offset - 1) + ' lines)\n</content>'
}
const step = (name, input, content) => {
  const id = crypto.randomUUID()
  return [{ role: 'assistant', tool_calls: [{ id, function: { name, arguments: JSON.stringify(input) } }] },
    { role: 'tool', tool_call_id: id, content }]
}
const hits = step('grep', {}, 'Found 3 matches\n\ntests/test_ledger.py\nLine 1: def calculate():\n\n../unsafe.py\nLine 9: def calculate():\n\nsrc\\ledger.py\nLine 5:     def calculate(self, value):')
const read = { file_path: path, offset: 5, limit: 100 }
const reading = step('read', read, envelope(source))
const patch = { file_path: path, old_string: source, new_string: change }
const edited = step('edit', patch, 'OK')
const failed = step('bash', { command: 'python -m pytest -q -x' }, 'AssertionError: total 4 expected')
const baseline = step('bash', { command: 'python -m pytest -q -x' }, 'passed')
const verified = [hits, reading, baseline, reading]
const unexpected = () => assert.fail('Unexpected inference')
const request = (...history) => ({ model: 'rereact', tools, messages: [{ role: 'system', content: 'policy' },
  user(goal), ...history.flat(), status('active')] })
const run = (input, infer = unexpected, signal = new AbortController().signal, settings) =>
  automatic(input, infer, signal, text => text.length, settings)
const proposal = code => ({ content: '\x60\x60\x60python\n' + code + '\n\x60\x60\x60' })

test('repository repair accepts inline requests without inferring permission from an issue', () => {
  for (const instruction of ['Fix all failing tests in this project. Modify the code and run pytest.',
    '请修复所有失败的测试。修改项目代码，运行 pytest。']) {
    assert.equal(repositoryIssue(instruction), instruction)
    assert.ok(new Verification('.', instruction, true, true).repository)
    assert.ok(!new Verification('.', instruction, true, false).repository)
  }
  for (const text of ['Fix this project.\n\nEdit code and run pytest.', 'Repair this project. Edit code and run pytest?',
    'Fix this project. Never edit code. Run pytest.', '请修复项目。修改源码，不要运行 pytest。'])
    assert.equal(repositoryIssue(text), undefined)
})

test('function signature changes are declined and diagnostics contain no source', async () => {
  const events = []
  const response = await run(request(...verified), async () => proposal(change.replace('value):', 'value, more):')),
    undefined, { onCandidate: event => events.push(event) })
  assert.match(response.content, /unverified/)
  assert.deepEqual(events.slice(0, 2), [{ kind: 'function', accepted: false }, { kind: 'line', accepted: false }])
  assert.ok(!JSON.stringify(events).includes('value'))
})

test('a joint failure first requests a local correction without leaking observed values to that candidate', async () => {
  const report = step('bash', { command: suiteCommand }, [
    '    assert calculate(other(59281)) == 71235', '======= short test summary info =======',
    'FAILED test_sample.py::test_result - assertion failure', '1 failed in 0.11s'].join('\n'))
  const input = request(report, hits, reading)
  input.messages[1].content = 'Fix all failing tests in this project. Edit the implementation and run pytest.'
  let requests = 0
  const result = await run(input, async query => {
    requests++
    const prompt = query.messages.at(-1).content
    assert.doesNotMatch(prompt, /59281|71235/)
    if (requests === 1) {
      assert.match(prompt, /other/)
      return { content: 'Increment value by one.' }
    }
    assert.match(prompt, /Increment value by one/)
    assert.doesNotMatch(prompt, /other|failing tests/)
    return proposal(change)
  })
  assert.equal(requests, 2)
  assert.equal(result.calls[0].params.new_string, change)
})

test('repository assistance requires an affirmative instruction, host marker, tool access and a live writable session', async () => {
  for (const text of [goal.replace('Edit', 'Never edit'), goal.replace('run', 'ask before you run'),
    goal.replace('pytest.', 'pytest tests/some.py.'), goal + '\nDo not edit anything.', goal + '\n不要运行命令。'])
    assert.equal(repositoryIssue(text), undefined)
  const fallback = async () => ({ content: 'normal loop' })
  for (const changed of [{ messages: [user(goal)] }, { tool_choice: 'none' }])
    assert.equal((await run({ ...request(), ...changed }, fallback)).content, 'normal loop')
  assert.equal((await run(request(), fallback, undefined, { repair: 'off' })).content, 'normal loop')
  for (const input of [request(user('<system-reminder>Current DSH file policy: read-only</system-reminder>')),
    request(step('grep', {}, 'Error: permission denied')), { ...request(), tools: [] }])
    assert.match((await run(input)).content, /unverified/)
  const blocked = request(hits, reading, edited, failed)
  blocked.messages.push(status('unknown'))
  assert.match((await run(blocked)).content, /unverified/)
})

test('failed isolated checks cause a fresh proposal without access to the probe answers', async () => {
  const report = step('bash', { command: suiteCommand }, [
    '    assert calculate(other(531)) == 772', '======= short test summary info =======',
    'FAILED test_sample.py::test_result - assertion failure', '1 failed in 0.11s'].join('\n'))
  const input = request(report, hits, step('read', read, envelope('def calculate(value):\n    return value - 1')))
  input.messages[1].content = 'Fix all failing tests in this project. Edit the implementation and run pytest.'
  const events = []
  const result = await run(input, async query => {
    const prompt = query.messages.at(-1).content
    assert.doesNotMatch(prompt, /531|772|4938/)
    if (query.max_tokens === 256) {
      assert.doesNotMatch(prompt, /return value/)
      return { content: '[[[4937],4938],[[0],1]]' }
    }
    if (query.max_tokens === 96) return { content: 'Increment the argument.' }
    return proposal('def calculate(value):\n    return value + ' + (query.max_tokens === 768 ? '2' : '1'))
  }, undefined, { onCandidate: event => events.push(event) })
  assert.match(result.calls[0].params.new_string, /value \+ 1/)
  assert.deepEqual(events.filter(item => item.kind === 'semantic').map(item => item.accepted), [false, true])
})

test('no retry can override an explicit scalar example and both arms can rebuild', async () => {
  const report = step('bash', { command: suiteCommand }, [
    '    assert calculate(other(9)) == 3', '======= short test summary info =======',
    'FAILED test_sample.py::test_result - assertion failure', '1 failed in 0.11s'].join('\n'))
  const input = request(report, hits, step('read', read, envelope('def calculate(value):\n    return value - 1')))
  input.messages[1].content = 'Fix all failing tests in this project. Edit the implementation and run pytest.\n\nassert calculate(1) == 2'
  for (const semanticChecks of [true, false]) {
    const events = []
    let count = 0
    const result = await run(input, async () => ++count <= 2 ? { content: 'NONE' }
      : proposal('def calculate(value):\n    return value + 2'),
    undefined, { semanticChecks, onCandidate: event => events.push(event) })
    assert.ok(events.some(event => event.kind === 'rebuild' && event.accepted))
    if (semanticChecks) assert.match(result.content, /unverified/)
    else assert.equal(result.calls[0].functionName, 'edit')
  }
})

test('search definitions then follow actual class and method offsets, excluding tests and traversal', async () => {
  const first = (await run(request())).calls[0]
  assert.equal(first.functionName, 'grep')
  assert.match(first.params.pattern, /calculate/)
  assert.deepEqual((await run(request(hits))).calls[0].params, read)
  const classes = step('grep', {}, 'Found 1 match\n\nsrc/ledger.py\nLine 3: class Ledger:')
  const body = 'class Ledger:\n    """Ledger"""\n' + source
  const lookup = step('read', { ...read, offset: 3 }, envelope(body, 3))
  assert.deepEqual((await run(request(classes, lookup))).calls[0].params, read)
  const partial = step('read', read, envelope(source).replace('End of file - total 6 lines', 'Showing lines 5-6 of 72. Use offset=7 to continue.'))
  assert.equal((await run(request(hits, partial))).calls[0].params.limit, 300)
  const malformed = step('read', read, envelope(source, 4))
  assert.match((await run(request(hits, malformed))).content, /unverified/)
})

test('proposals are tool-free, locally grounded, and checked by the host before reporting results', async () => {
  const action = await run(request(...verified), async input => {
    assert.equal(input.tools, undefined)
    assert.equal(input.messages[0].content, 'policy')
    const prompt = input.messages.at(-1).content
    assert.ok(prompt.includes(input.max_tokens === 160 ? '2:         return value - 2' : source))
    return proposal(change)
  })
  assert.deepEqual(action.calls, [{ functionName: 'edit', params: patch }])
  const verification = await run(request(hits, reading, edited))
  assert.equal(verification.calls[0].params.command, 'python -m pytest -q -x')
  const checked = request(hits, reading, edited, failed)
  assert.match((await run(checked)).content, /unverified/)
  checked.messages.push(status('failed'))
  assert.deepEqual((await run(checked)).calls[0].params, read)
  const retry = request(hits, reading, edited, failed, step('read', read, envelope(change)))
  const correction = await run(retry, async input => {
    assert.match(input.messages.at(-1).content, /total 4 expected/)
    return proposal(change.replace('+ 1', '+ 2'))
  })
  assert.equal(correction.calls[0].params.old_string, change)
  const revert = await run(retry, async () => proposal(source))
  assert.deepEqual(revert.calls[0].params, { file_path: path, old_string: change, new_string: source })
  const passed = request(hits, reading, edited, step('bash', { command: 'python -m pytest -q -x' }, 'OK'))
  passed.messages.push(status('passed'))
  assert.match((await run(passed)).content, /existing suite only/)
})

test('decline ungrounded, truncated, duplicated and cancelled changes', async () => {
  for (const response of [proposal(source), proposal(change.replace('calculate', 'run')),
    proposal(source.replace('\n', '\n\n')), proposal(change + '\nprint(123)'), { ...proposal(change), truncated: true }])
    assert.match((await run(request(...verified), async () => response)).content, /unverified/)
  const cancel = new AbortController()
  await assert.rejects(run(request(...verified), async () => {
    cancel.abort()
    return proposal(change)
  }, cancel.signal), { name: 'AbortError' })
})

test('a symbol used in a body leads to the enclosing function before any edits', async () => {
  const lookup = (...history) => {
    const input = request(...history)
    input.messages[1].content += ' The option fee_rate is ignored.'
    return run(input)
  }
  const query = (await lookup(hits)).calls[0]
  assert.match(query.params.pattern, /fee_rate/)
  const usages = step('grep', query.params, 'Found 1 match\n\nsrc/accounts.py\nLine 4:     return fee_rate')
  const context = (await lookup(hits, usages)).calls[0]
  assert.equal(context.params.file_path, 'src/accounts.py')
  const body = 'class Account:\n    def calculate(self):\n        fee_rate = 0\n        return fee_rate'
  const observation = step('read', context.params, envelope(body, 1).replace(path, context.params.file_path))
  const action = (await lookup(hits, usages, observation)).calls[0]
  assert.deepEqual(action.params, { ...context.params, offset: 2 })
})

test('independent edit sees no first answer, and disagreement requires an explicit verdict', async () => {
  for (const verdict of ['A', 'B', 'NONE', 'invalid']) {
    const result = await run(request(...verified), async input => {
      const prompt = input.messages.at(-1).content
      assert.equal(input.tools, undefined)
      if (input.max_tokens === 160) {
        assert.ok(!prompt.includes('return value + 1'))
        return { content: '2: return value + 3' }
      }
      if (input.max_tokens === 12) {
        assert.match(prompt, /return value \+ 3/)
        return { content: verdict }
      }
      return proposal(change)
    })
    if (verdict === 'A' || verdict === 'B') {
      assert.equal(result.calls[0].params.new_string, verdict === 'A' ? change : change.replace('+ 1', '+ 3'))
    } else assert.match(result.content, /unverified/)
  }
})

test('isolate the proposed precondition and retain every original executable line', async () => {
  const input = request(...verified)
  input.messages[1].content += ' Raise a ValueError for a negative value.'
  const answer = 'if value < 0:\n    raise ValueError("negative value")'
  const action = await run(input, async () => proposal(answer))
  assert.equal(action.calls[0].params.new_string,
    source.replace('\n', '\n        if value < 0:\n            raise ValueError("negative value")\n'))
  for (const bad of ['other', 'self', 'run()', 'value; run()']) {
    const result = await run(input, async () => proposal(answer.replace('value', bad)))
    assert.match(result.content, /unverified/)
  }
})

test('run the same discovered module test before editing and after a change, and stop on a broken baseline', async () => {
  const input = request(hits, reading)
  input.tools = [...tools, { function: { name: 'glob' } }]
  const discovery = (await run(input)).calls[0]
  assert.equal(discovery.params.pattern, '**/test_ledger.py')
  const glob = step('glob', discovery.params, '../test_ledger.py\ntests/test_ledger.py; extra\ntests/test_ledger.py')
  const check = (await run(request(hits, reading, glob))).calls[0]
  assert.equal(check.params.command, 'python -m pytest -q -x tests/test_ledger.py')
  const before = step('bash', check.params, 'verified')
  const tried = request(hits, reading, glob, before)
  tried.messages.push(status('failed'))
  assert.match((await run(tried)).content, /before editing/)
  tried.messages.push(status('passed'))
  assert.deepEqual((await run(tried)).calls[0].params, read)
  assert.deepEqual((await run(request(hits, reading, glob, before, reading, edited))).calls[0], check)
})

test('a change outside the host read invalidates the repository verification', () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'rr-source-')))
  try {
    assert.equal(new Verification(root, goal, true).note(), undefined)
    const watch = new Verification(root, goal, true, true)
    writeFileSync(join(root, 'ledger.py'), source)
    watch.observe({ name: 'read', arguments: { file_path: 'ledger.py' }, signal: new AbortController().signal }, {}, true)
    assert.equal(watch.note(), status('active').content)
    writeFileSync(join(root, 'ledger.py'), change)
    assert.equal(watch.note(), status('unknown').content)
  } finally { rmSync(root, { recursive: true }) }
})
