import test from 'node:test'
import assert from 'node:assert/strict'
import { generalStep } from '../general.mjs'
import { currentTask } from '../scaling.mjs'
import { repositoryReferences } from '../references.mjs'
import { Continuations } from '../continuation.mjs'
import { proposalBudget } from '../revision.mjs'

const string = { type: 'string' }
const integer = { type: 'integer' }
const tool = (name, properties) => ({ type: 'function', function: { name,
  parameters: { type: 'object', properties, required: Object.keys(properties).filter(key => !['offset', 'limit'].includes(key)) } } })
const path = 'lib/logic.py'
function add(request, name, params, content, isError = false) {
  const id = String(request.messages.length)
  request.messages.push({ role: 'assistant', tool_calls: [{ id, function: { name, arguments: JSON.stringify(params) } }] },
    { role: 'tool', tool_call_id: id, content, isError })
}
function input(field) {
  const request = { tools: [tool('grep', { path: string, pattern: string }),
    tool('read', { [field]: string, offset: integer, limit: integer }),
    tool('edit', field === 'path' ? { path: string, edits: { type: 'array' } } :
      { file_path: string, old_string: string, new_string: string })],
    messages: [{ role: 'user', content: 'Search and read then edit under lib/.\n\nFix DeltaMeter.' }] }
  add(request, 'grep', { path: 'lib', pattern: 'DeltaMeter' }, field === 'path' ?
    'app.py:5: DeltaMeter()\nlogic.py:25: def DeltaMeter(x):\nid_rsa:5: def DeltaMeter(x):' :
    'lib\\app.py\nLine 5: DeltaMeter()\nlib\\logic.py\nLine 25: def DeltaMeter(x):')
  return request
}
const run = (request, infer, verify) => generalStep(request, infer, new AbortController().signal,
  undefined, verify, { sourceRoot: 'lib', continuations: new Continuations() })

for (const field of ['path', 'file_path']) test('range retries are grounded and stop at unknown verification ' + field, async () => {
  const request = input(field)
  const original = 'def DeltaMeter(x):\n    total = x\n    return total'
  add(request, 'read', { [field]: path, offset: 25, limit: 96 }, field === 'path' ? original :
    '<path>lib/logic.py</path>\n<type>file</type>\n<content>\n25: def DeltaMeter(x):\n26:     total = x\n27:     return total' +
    '\n\n(End of file - total 27 lines)\n</content>')
  const exercise = async (status, first) => {
    let proposals = 0, checks = 0
    const result = await generalStep(request, async step => {
      if (step.tools.length) return { truncated: true }
      if (!step.messages.at(-1).content.includes('contiguous section')) return { content: 'NONE' }
      assert.equal(step[proposalBudget], 192)
      assert.equal(step.tool_choice, 'none')
      proposals++
      if (proposals === 1 && first) return first
      return { content: '26-27\n\x60\x60\x60py\n    total = x + 1\n    return total\n\x60\x60\x60' }
    }, AbortSignal.timeout(5000), undefined, status && (item => {
      checks++
      assert.equal(item.path, path)
      assert.equal(item.source, original)
      assert.equal(item.candidate, original.replace('total = x', 'total = x + 1'))
      return { status }
    }), { sourceRoot: 'lib', blockRecovery: { rounds: 2, thoughtTokens: 192 }, continuations: new Continuations() })
    return { proposals, checks, edit: result.calls?.[0]?.functionName === 'edit' }
  }
  for (const invalid of [{ content: '24-26\n\x60\x60\x60py\n    bad\n\x60\x60\x60' },
    { content: '26-27\n\x60\x60\x60py\n    bad\n\x60\x60\x60', truncated: true },
    { content: '26-27\n\x60\x60\x60py\n    bad\n\x60\x60\x60', calls: [{}] }])
    assert.deepEqual(await exercise('pass', invalid), { proposals: 2, checks: 1, edit: true })
  assert.deepEqual(await exercise('unknown'), { proposals: 1, checks: 1, edit: false })
  assert.deepEqual(await exercise(undefined), { proposals: 0, checks: 0, edit: false })
})

for (const field of ['path', 'file_path']) {
  test('scoped search prioritizes declarations, retires missing paths and bounds reads ' + field, async () => {
    const request = input(field)
    const choice = (await run(request, assert.fail)).calls[0]
    assert.deepEqual(choice.params, { [field]: path, offset: 9, limit: 96 })
    const refs = repositoryReferences(currentTask(request.messages), request.tools, 'lib')
    const params = { [field]: path, limit: 1e18, offset: 0 }
    assert.deepEqual(refs.validate({ functionName: 'read', params }).calls[0], choice)
    for (const name of ['other.py', 'lib/.git/config', 'lib/id_rsa', 'lib/../logic.py'])
      assert.equal(refs.validate({ functionName: 'read', params: { [field]: name } }), undefined)
    add(request, 'read', choice.params, 'Error: File not found', true)
    assert.equal((await run(request, assert.fail)).calls[0].params[field], 'lib/app.py')
  })

  test('one exact source edit survives only after independent verification ' + field, async () => {
    const request = input(field)
    const before = '    return x', after = '    return x + 1'
    add(request, 'read', { [field]: path, offset: 25, limit: 96 }, field === 'path' ?
      'def DeltaMeter(x):\n' + before :
      '<path>lib/logic.py</path>\n<type>file</type>\n<content>\n25: def DeltaMeter(x):\n26: ' + before +
      '\n\n(End of file - total 26 lines)\n</content>')
    const params = field === 'path' ? { path, edits: [{ oldText: before, newText: after }] } :
      { file_path: path, old_string: before, new_string: after }
    const edit = { calls: [{ functionName: 'edit', params }] }
    let checked
    assert.equal(await run(request, async () => edit, item => {
      checked = item
      return { status: 'pass' }
    }), edit)
    assert.equal(checked.path, path)
    assert.equal(checked.offset, 25)
    assert.ok(checked.candidate.endsWith(after))
    const unverified = await run(request, async () => edit, () => ({ status: 'unknown' }))
    assert.notEqual(unverified.calls?.[0].functionName, 'edit')
    const batch = { calls: [edit.calls[0], edit.calls[0]] }
    assert.equal(await run(request, async () => batch), batch)
    params[field] = 'lib/made-up.py'
    assert.notEqual((await run(request, async () => edit, assert.fail)).calls?.[0].functionName, 'edit')
  })
}

test('denial, malformed history or mismatched scope do not create a repository action', async () => {
  const request = input('path')
  const decision = { content: 'Permission denied.' }
  assert.equal(repositoryReferences(currentTask(request.messages), request.tools, 'src'), undefined)
  add(request, 'read', { path }, 'Permission denied', true)
  assert.equal(await run(request, async step => {
    assert.equal(step, request)
    return decision
  }), decision)
  request.messages.at(-1).tool_call_id = 'mismatch'
  assert.equal(repositoryReferences(currentTask(request.messages), request.tools, 'lib'), undefined)
})

test('a different definition in the same file is still eligible outside a prior read window', async () => {
  const request = input('path')
  add(request, 'read', { path, offset: 9, limit: 96 }, 'prior source')
  add(request, 'grep', { path: 'lib', pattern: 'render' },
    'logic.py:25: def DeltaMeter(x):\nlogic.py:227: def render(x):')
  const answer = await run(request, assert.fail)
  assert.deepEqual(answer.calls[0].params, { path, offset: 211, limit: 96 })
})

test('a grounded correction uses only the last observed line, with original whitespace and host checks', async () => {
  const request = input('path')
  add(request, 'read', { path, offset: 25, limit: 96 }, 'def DeltaMeter(x):\n    return x')
  for (const [content, status, expected] of [['26: return x + 1', 'pass', true], ['26: return x + 1', 'unknown', false],
    ['26: return x', 'pass', false], ['27: return x + 1', 'pass', false], ['NONE', 'pass', false]]) {
    const result = await run(request, async step => {
      if (step.tools.length) return { truncated: true }
      if (step.messages.at(-1).content.includes('Propose a local fix')) {
        assert.equal(step.tool_choice, 'none')
        assert.ok(step.messages.at(-1).content.includes('26:     return x'))
        return { content }
      }
      return { content: 'NONE' }
    }, () => ({ status }))
    assert.equal(result.calls?.[0].functionName === 'edit', expected)
    if (expected) assert.deepEqual(result.calls[0].params, { path,
      edits: [{ oldText: '    return x', newText: '    return x + 1' }] })
  }
})

test('definition search uses identifier tokens from the issue and the configured root', async () => {
  const request = input('path')
  request.messages.length = 1
  const result = await run(request, assert.fail)
  assert.equal(result.calls[0].functionName, 'grep')
  assert.equal(result.calls[0].params.path, 'lib')
  assert.match(result.calls[0].params.pattern, /deltameter/)
})

for (const field of ['path', 'file_path']) test('an isolated input check must pass host verification ' + field, async () => {
  const request = input(field)
  const original = 'def calculate(count):\n    return count * 2'
  request.messages[0].content = 'Search and read then edit under lib/.\n\nReject negative counts in calculate().'
  add(request, 'read', { [field]: path, offset: 25, limit: 96 }, field === 'path' ? original :
    '<path>lib/logic.py</path>\n<type>file</type>\n<content>\n25: def calculate(count):\n26:     return count * 2' +
    '\n\n(End of file - total 26 lines)\n</content>')
  const exercise = async (condition, status) => {
    let checks = 0
    const answer = await generalStep(request, async step => {
      if (step.tools.length) return { truncated: true }
      if (!step.messages.at(-1).content.includes('function input')) return { content: 'NONE' }
      assert.doesNotMatch(JSON.stringify(step.messages), /count \* 2/)
      return { content: 'if ' + condition + ':\n    raise ValueError("invalid")' }
    }, new AbortController().signal, undefined, item => {
      checks++
      assert.equal(item.source, original)
      assert.match(item.candidate, /    if count < 0:\n        raise ValueError\("invalid"\)\n    return count \* 2/)
      return { status }
    }, { sourceRoot: 'lib', blockRecovery: true, continuations: new Continuations() })
    return { checks, tool: answer.calls?.[0].functionName }
  }
  assert.deepEqual(await exercise('count < 0', 'pass'), { checks: 1, tool: 'edit' })
  assert.notEqual((await exercise('count < 0', 'unknown')).tool, 'edit')
  assert.equal((await exercise('unseen < 0', 'pass')).checks, 0)
})
