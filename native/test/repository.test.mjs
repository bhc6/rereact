import test from 'node:test'
import assert from 'node:assert/strict'
import { generalStep } from '../general.mjs'
import { currentTask } from '../scaling.mjs'
import { repositoryReferences } from '../references.mjs'
import { Continuations } from '../continuation.mjs'
import { proposalBudget } from '../revision.mjs'
import { dependencyPlan, positionalBounds, programSearch } from '../dependencies.mjs'
import { compileScalar } from '../semantic.mjs'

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

for (const field of ['path', 'file_path']) test('expression retries follow imports and stop at unknown verification ' + field, async () => {
  const original = 'from .maths import combine as pair\ndef DeltaMeter(x):\n    return pair(x, 0)'
  const exercise = async (status, first) => {
    const request = input(field)
    add(request, 'read', { [field]: path, offset: 1, limit: 96 }, field === 'path' ? original :
      '<path>lib/logic.py</path>\n<type>file</type>\n<content>\n1: from .maths import combine as pair\n2: def DeltaMeter(x):\n3:     return pair(x, 0)' +
      '\n\n(End of file - total 3 lines)\n</content>')
    let proposals = 0, checks = 0
    const step = () => generalStep(request, async input => {
      if (input.tools.length) return { truncated: true }
      const prompt = input.messages.at(-1).content
      if (!prompt.includes('__HOLE__')) return { content: 'NONE' }
      assert.equal(input[proposalBudget], 192)
      assert.equal(input.tool_choice, 'none')
      assert.match(prompt, /lib\/maths.py/)
      assert.doesNotMatch(prompt, /evil/)
      proposals++
      if (proposals === 1 && first) return first
      if (first?.content === 'pair(x)') assert.match(prompt, /Check pair against def combine/)
      return { content: 'return pair(x, 1)' }
    }, AbortSignal.timeout(5000), undefined, status && (item => {
      checks++
      assert.equal(item.path, path)
      assert.equal(item.source, original)
      assert.equal(item.candidate, original.replace('x, 0', 'x, 1'))
      return { status }
    }), { sourceRoot: 'lib', blockRecovery: { rounds: 2, thoughtTokens: 192 }, continuations: new Continuations() })
    let result = await step()
    if (status) {
      const lookup = result.calls[0]
      assert.equal(lookup.functionName, 'grep')
      assert.equal(lookup.params.path, 'lib')
      assert.match(lookup.params.pattern, /combine/)
      add(request, 'grep', lookup.params, field === 'path' ?
        'maths.py:7: def combine(left, right):\n../evil.py:1: combine(x)\nother.py:2: def combine(data):' :
        'lib\\maths.py\nLine 7: def combine(left, right):\nevil.py\nLine 1: combine(x)\nlib\\other.py\nLine 2: def combine(data):')
      result = await step()
    }
    return { proposals, checks, edit: result.calls?.[0]?.functionName === 'edit' }
  }
  for (const invalid of [{ content: 'pair(x)' }, { content: 'pair(x, ghost)' }, { content: 'None' },
    { content: 'x; bad()' }, { content: 'pair(x, 1)', truncated: true },
    { content: 'pair(x, 1)', calls: [{}] }, { content: '1-3\nbad' }])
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
    assert.match((await run(request, async () => batch, assert.fail)).content, /individual edit verification/)
    params[field] = 'lib/made-up.py'
    assert.notEqual((await run(request, async () => edit, assert.fail)).calls?.[0].functionName, 'edit')
  })
}

test('dependency hints distinguish ambiguous definitions, repeated calls and incomplete reads', () => {
  const source = 'from .core import helper as transform\ndef DeltaMeter(value):\n    return transform(value)'
  const goal = 'Fix DeltaMeter(value)'
  const site = { path: 'lib/core.py', text: 'def helper(first, second):', line: 5 }
  const plan = (hits, eof = true) => dependencyPlan({ source, eof, offset: 1 }, path, goal,
    names => {
      assert.deepEqual(names, ['DeltaMeter', 'helper'])
      return { hits }
    })
  assert.equal(plan([site], false), undefined)
  assert.equal(plan([{ ...site, path: 'lib/other.py' }]), undefined)
  assert.equal(plan([site, { ...site, line: 22 }]), undefined)
  assert.equal(plan([{ ...site, text: 'def helper(*args):' }]), undefined)
  assert.equal(plan([site]).contracts.get('transform').minimum, 2)
  assert.deepEqual(positionalBounds('def render(key: str, default: object = None) -> str:'),
    { minimum: 1, maximum: 2 })
  assert.equal(positionalBounds('def render(key, *, default):'), undefined)
  assert.equal(plan([{ path: 'lib/other.py', line: 1, text: 'DeltaMeter(value)' }]), undefined)
  const recursive = 'def DeltaMeter(value):\n    return DeltaMeter(value - 1)'
  const lookup = names => {
    assert.deepEqual(names, ['DeltaMeter'])
    return { hits: [] }
  }
  assert.equal(dependencyPlan({ source: recursive, eof: true, offset: 15 }, path, goal, lookup), undefined)
})

test('dependency retries reuse the read, preserve host feedback and honor cancellation', async () => {
  const request = input('path')
  add(request, 'read', { path }, 'def DeltaMeter(value):\n    return value')
  const configuration = { sourceRoot: 'lib', blockRecovery: { rounds: 2 } }
  const controller = new AbortController()
  const step = (infer, verify) => generalStep(request, infer, controller.signal, undefined, verify, configuration)
  const lookup = (await step(() => ({ content: 'NONE' }), assert.fail)).calls[0]
  add(request, 'grep', lookup.params, 'caller.py:1: from .logic import DeltaMeter\ncaller.py:3: DeltaMeter(2)\ntests/test_logic.py:2: DeltaMeter(42)')
  let checks = 0
  const result = await step(input => {
    const prompt = input.messages.at(-1).content
    assert.match(prompt, /caller\.py/)
    assert.doesNotMatch(prompt, /test_logic/)
    if (checks) assert.match(prompt, /odd result/)
    return { content: checks ? 'value * 2' : 'value + 1' }
  }, () => ++checks === 1 ? { status: 'fail', feedback: 'odd result' } : { status: 'pass' })
  assert.equal(result.calls[0].params.edits[0].newText, '    return value * 2')
  assert.equal(checks, 2)
  await assert.rejects(step(() => {
    controller.abort()
    return { content: 'value * 2' }
  }, assert.fail), { name: 'AbortError' })
  request.messages.at(-1).content = 'Access denied'
  assert.equal(repositoryReferences(currentTask(request.messages), request.tools, 'lib'), undefined)
})

test('a direct import outside the read window supports only the corresponding module', () => {
  const source = 'def render(data):\n    return encode(data)'
  const view = { source, offset: 180, eof: true }
  const hits = [{ path, line: 7, text: 'from .codec import encode' },
    { path: 'lib/other.py', line: 1, text: 'def encode(data):' },
    { path: 'lib/codec.py', line: 5, text: 'def encode(data: str, flag: bool = True) -> bytes:' }]
  const lookup = names => {
    assert.deepEqual(names, ['render', 'encode'])
    return { hits }
  }
  const plan = dependencyPlan(view, path, 'Fix render()', lookup)
  assert.deepEqual(plan.sites, [hits[2], hits[0]])
  assert.equal(plan.contracts.get('encode').maximum, 2)
  hits.push({ path, line: 11, text: 'from .other import encode' })
  assert.equal(dependencyPlan(view, path, 'Fix render()', lookup), undefined)
})

test('observed dispatch matches the exact definition and stays inside the approved source root', () => {
  const view = { source: '    def render(self, data):\n        return self.encode(data)', eof: true, offset: 180 }
  const incoming = ['lib/ui.py', 8, path, 180, 'render', 'WebRenderer', 'Renderer']
  const outgoing = [path, 181, 'lib/format.py', 42, 'encode', 'WebRenderer', 'Formatter']
  const invalid = [['other/ui.py', 8, path, 180, 'render', 'Bad', 'Bad'],
    ['lib/tests/ui.py', 8, path, 180, 'render', 'Bad', 'Bad'],
    ['lib/../ui.py', 8, path, 180, 'render', 'Bad', 'Bad'],
    ['lib/ui.py', 8, path, 122, 'render', 'Bad', 'Bad'],
    ['lib/ui.py', 8, path, 180, 'another', 'Bad', 'Bad'],
    ['lib/ui.py', 8, path, 180, 'render', 'not an identifier', 'Bad']]
  const plan = dependencyPlan(view, path, 'Fix render()', assert.fail, [...invalid, incoming, outgoing], 'lib')
  assert.equal(plan.observed, 2)
  assert.match(plan.sites[0].text, /Renderer.render on WebRenderer/)
  assert.match(plan.sites[1].text, /Formatter.encode on WebRenderer/)
  assert.equal(dependencyPlan(view, path, 'Fix render()', () => ({ hits: [] }), invalid, 'lib'), undefined)
})

for (const field of ['path', 'file_path']) test('a verified function revision preserves its docs and connects a requested argument ' + field, async () => {
  const original = 'class Buffer:\n    def encode(self, data: str) -> bytes:\n        """Original docs."""\n        return data.encode()'
  const request = input(field)
  request.messages[0].content = 'Search, read then edit under lib/.\n\nSupport encode(data, errors="ignore").'
  const numbered = original.split('\n').map((line, index) => index + 1 + ': ' + line).join('\n')
  add(request, 'read', { [field]: path }, field === 'path' ? original :
    '<path>lib/logic.py</path>\n<type>file</type>\n<content>\n' + numbered + '\n\n(End of file - total 4 lines)\n</content>')
  const good = 'def encode(self, data: str, errors="strict") -> bytes:\n    return data.encode(errors=errors)'
  const runWhole = async (first, status) => {
    let proposals = 0, checks = 0
    const result = await generalStep(request, input => {
      const prompt = input.messages.at(-1).content
      if (!prompt?.includes('Repair the Python function below')) return { content: 'NONE' }
      assert.doesNotMatch(prompt, /Original docs/)
      assert.equal(input.tool_choice, 'none')
      proposals++
      return proposals === 1 ? first : { content: good }
    }, AbortSignal.timeout(5000), undefined, input => {
      checks++
      assert.equal(input.candidate, original.replace('data: str)', 'data: str, errors="strict")')
        .replace('data.encode()', 'data.encode(errors=errors)'))
      return { status }
    }, { sourceRoot: 'lib', blockRecovery: { whole: true, rounds: 2 } })
    return [proposals, checks, result.calls?.[0]?.functionName === 'edit']
  }
  for (const invalid of [{ content: good.replaceAll('errors', 'other') }, { content: good, truncated: true },
    { content: good.replace('data: str', 'value: str') }, { content: good + '\nother()' },
    { content: good.replace('errors=errors', 'errors=missing') },
    { content: 'def encode(self, data: str) -> bytes:\n\n    return data.encode()' }])
    assert.deepEqual(await runWhole(invalid, 'pass'), [2, 1, true])
  assert.deepEqual(await runWhole({ content: good }, 'unknown'), [1, 1, false])
  const rejected = good.replace('"strict"', '"ignore"')
  let attempts = 0, checks = 0
  const answer = await generalStep(request, input => {
    const prompt = input.messages.at(-1).content
    if (!prompt?.includes('Repair the Python function below')) return { content: 'NONE' }
    if (attempts++ === 0) return { content: rejected }
    assert.ok(prompt.includes(JSON.stringify(rejected)))
    assert.ok(prompt.includes('Default changed'))
    assert.doesNotMatch(prompt, /Original docs/)
    return { content: good }
  }, AbortSignal.timeout(5000), undefined, () => ++checks === 1
    ? { status: 'fail', feedback: 'Default changed' } : { status: 'pass' },
  { sourceRoot: 'lib', blockRecovery: { whole: true, rounds: 2 } })
  assert.equal(checks, 2)
  assert.equal(answer.calls[0].functionName, 'edit')
  assert.doesNotMatch(JSON.stringify(answer), /rejectedFunction|Default changed/)
})

test('whole function proposals can introduce locals only after a direct assignment', async () => {
  const request = input('path')
  request.messages[0].content += ' Strip whitespace in DeltaMeter(text).'
  add(request, 'read', { path }, 'def DeltaMeter(text):\n    return text')
  const exercise = async (body, status = 'pass') => {
    let checks = 0
    const result = await generalStep(request, input => input.messages.at(-1).content?.includes('Repair the Python function below')
      ? { content: 'def DeltaMeter(text):\n    ' + body } : { content: 'NONE' },
    AbortSignal.timeout(5000), undefined, () => { checks++; return { status } },
    { sourceRoot: 'lib', blockRecovery: { whole: true, rounds: 1 } })
    return [checks, result.calls?.[0]?.functionName === 'edit']
  }
  const valid = 'trimmed = text.strip()\n    result = trimmed\n    return result'
  assert.deepEqual(await exercise(valid), [1, true])
  assert.deepEqual(await exercise(valid, 'unknown'), [1, false])
  for (const invalid of ['return result', 'result = result.strip()\n    return result',
    'return result\n    result = text.strip()', 'if text:\n        result = text.strip()\n    return result',
    'result = missing.strip()\n    return result', 'global result\n    result = text.strip()\n    return result',
    'result = text.strip()\n    del result\n    return result'])
    assert.deepEqual(await exercise(invalid), [0, false], invalid)
})

test('a failed function can be repaired as a child call and must pass a fresh host check', async () => {
  const request = input('path')
  request.messages[0].content += ' Support DeltaMeter(text, trim=True).'
  add(request, 'read', { path }, 'def DeltaMeter(text):\n    return text.strip()')
  const rejected = 'def DeltaMeter(text, trim=False):\n    return text.strip(trim)'
  const fixed = 'text.strip() if trim else text'
  const fenced = 'Suggestion\n\x60\x60\x60python  \n' + fixed + '\n\x60\x60\x60  \nExplanation'
  for (const status of ['pass', 'unknown']) {
    const captures = [], reviews = [], verified = []
    const answer = await generalStep(request, input => {
      const prompt = input.messages.at(-1).content
      if (prompt?.includes('Repair the Python function below')) return { content: rejected }
      if (!prompt?.includes('__HOLE__')) return { content: 'NONE' }
      assert.match(prompt, /TypeError/)
      assert.match(prompt, /return __HOLE__/)
      assert.equal(input.tool_choice, 'none')
      return { content: fenced }
    }, AbortSignal.timeout(5000), event => reviews.push(event), input => {
      verified.push(input.candidate)
      return verified.length === 1 ? { status: 'fail', feedback: 'TypeError' } : { status }
    }, { sourceRoot: 'lib', blockRecovery: { whole: true, branches: true, rounds: 2,
      capture: value => captures.push(value) } })
    assert.deepEqual(verified, [rejected, rejected.replace('text.strip(trim)', fixed)])
    assert.deepEqual(captures.map(value => value.raw), [rejected, fenced])
    const [parent, child] = reviews.filter(value => value.kind === 'function-proposal')
    assert.equal(child.parent, parent.candidate)
    assert.equal(child.branch, 'call')
    assert.equal(answer.calls?.[0]?.functionName === 'edit', status === 'pass')
  }
})

for (const field of ['path', 'file_path']) test('program search composes two rejected edits with source and counterexamples ' + field, async () => {
  const request = input(field)
  request.messages[0].content += ' Fix DeltaMeter(text) to strip then uppercase.'
  const original = 'def DeltaMeter(text):\n    """Normalize text."""\n    value = text\n    return value'
  const numbered = original.split('\n').map((line, index) => index + 1 + ': ' + line).join('\n')
  add(request, 'read', { [field]: path }, field === 'path' ? original :
    '<path>lib/logic.py</path>\n<type>file</type>\n<content>\n' + numbered + '\n\n(End of file - total 4 lines)\n</content>')
  const first = original.replace('= text', '= text.strip()')
  const second = original.replace('return value', 'return value.upper()')
  const fixed = first.replace('return value', 'return value.upper()')
  const exercise = async (programs, verdict) => {
    const checked = [], trace = [], prompts = []
    const result = await generalStep(request, input => {
      if (!input.messages.at(-1).content?.includes('Repair the Python function below')) return { content: 'NONE' }
      const prompt = JSON.stringify(input.messages)
      assert.match(prompt, /Normalize text/)
      assert.match(prompt, /lib\/logic.py/)
      assert.match(prompt, /strip then uppercase/)
      if (prompts.length) assert.match(prompt, /Still lowercase/)
      assert.equal(input.tool_choice, 'none')
      prompts.push(prompt)
      return { content: (prompts.length === 1 ? first : second).replace('Normalize text.', 'Model documentation.') }
    }, AbortSignal.timeout(5000), event => trace.push(event), input => {
      checked.push(input.candidate)
      const program = compileScalar(input.candidate.replace('    """Normalize text."""\n', ''))
      assert.ok(program)
      for (const [text, expected] of [['  ab  ', 'AB'], [' xY', 'XY'], ['  ', '']]) {
        const actual = program.evaluate([text])
        if (actual !== expected) return { status: 'fail', feedback:
          (actual.trim() === expected ? 'Whitespace left' : 'Still lowercase') + JSON.stringify({ text, expected, actual }) }
      }
      return { status: verdict }
    }, { sourceRoot: 'lib', blockRecovery: { whole: true, rounds: 2, programs } })
    return { checked, trace, result }
  }
  const approved = await exercise(3, 'pass')
  assert.deepEqual(approved.checked, [first, second, fixed])
  assert.equal(approved.result.calls[0].functionName, 'edit')
  assert.equal(approved.trace.filter(event => event.kind === 'program-candidate').at(-1).parents.length, 2)
  assert.equal((await exercise(3, 'unknown')).result.calls, undefined)
  assert.deepEqual((await exercise(1, 'pass')).checked, [first])
})

test('program search skips trivia before spending host checks', () => {
  const view = { source: 'def clean(text):\n    return text', offset: 1, eof: true }
  const plan = dependencyPlan(view, path, 'Fix clean(text)', assert.fail, undefined, 'lib', true)
  const search = programSearch(plan, () => ({ hits: [] }), 2)
  const first = 'def clean(text):\n    return text.strip()'
  assert.equal([...search.expand(first)].length, 1)
  assert.equal([...search.expand(first + '  # comment')].length, 0)
  assert.equal([...search.expand(first.replace('strip', 'upper'))].length, 1)
  assert.equal(search.exhausted, true)
})

test('only an exhausted source search opens a fresh investigation with a real observation', async () => {
  const request = input('path')
  const source = 'def DeltaMeter(text):\n    return text'
  const options = { liveNodes: { calls: 8 }, sourceRoot: 'lib', continuations: new Continuations() }
  const events = []
  const infer = async input => {
    const prompt = JSON.stringify(input.messages)
    if (prompt.includes('Search stopped without a verified edit') && input.tools.some(tool =>
      tool.function.name === 'rereact_consult') && !input.tools.some(tool => tool.function.name === 'edit')) {
      assert.match(prompt, /return text/)
      return { content: 'Dependency still missing.' }
    }
    return { content: 'NONE' }
  }
  const step = () => generalStep(request, infer, AbortSignal.timeout(5000),
    event => events.push(event), assert.fail, options)
  assert.equal((await step()).calls[0].functionName, 'read')
  assert.equal(events.some(event => event.event === 'reopen'), false)
  for (const file of ['lib/a.py', 'lib/b.py', 'lib/c.py', path])
    add(request, 'read', { path: file }, source)
  const final = await step()
  assert.equal(final.calls, undefined)
  assert.deepEqual(events.filter(event => event.kind === 'dialogue').map(event => event.event),
    ['reopen', 'open', 'reply'])
})

test('the explicit target beats a different call in a usage example', () => {
  const source = 'def render(data):\n    return clean(data)\n\ndef clean(data):\n    return data.strip()'
  const view = { source, offset: 20, eof: true }
  const goal = 'Edit under lib/.\n\nSupport render(data, trim=True)\nExample uses clean(data)'
  const selected = dependencyPlan(view, path, goal, assert.fail, undefined, 'lib', true)
  assert.equal(selected.unit.name, 'render')
  assert.deepEqual([...selected.requested], ['trim'])
  assert.equal(dependencyPlan({ ...view, source: source.slice(source.indexOf('def clean')) }, path,
    goal, assert.fail, undefined, 'lib', true), undefined)
})

test('a scoped verified expression can be delivered without a model-generated tool envelope', async () => {
  const request = input('path')
  request.messages[0].content += '\nassert DeltaMeter(2) == 4\nassert DeltaMeter(5) == 10\nassert DeltaMeter(9) == 18'
  add(request, 'read', { path }, 'def DeltaMeter(value):\n    return value')
  const runSearch = status => generalStep(request, assert.fail, AbortSignal.timeout(5000), undefined,
    () => ({ status }), { sourceRoot: 'lib', checkSearch: 'synthesis' })
  assert.equal((await runSearch('pass')).calls[0].params.path, path)
  assert.equal((await runSearch('unknown')).calls, undefined)
  assert.equal((await runSearch('fail')).calls, undefined)
  request.messages[0].content += '\nDo not edit.'
  const decision = { content: 'No change.' }
  assert.equal(await generalStep(request, () => decision, AbortSignal.timeout(5000), undefined,
    assert.fail, { sourceRoot: 'lib', checkSearch: 'synthesis', recursion: false }), decision)
})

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

for (const field of ['file_path', 'path']) test('honor validated continuation and distinguish invalid data from refusal ' + field, async () => {
  const request = input(field)
  request.messages.at(-1).content = request.messages.at(-1).content.replace('25', '39')
  add(request, 'read', { [field]: path, offset: 9, limit: 2 }, field === 'path' ?
    'one\ntwo\n\n[30 more lines in file. Use offset=11 to continue.]' :
    '<path>lib/logic.py</path>\n<type>file</type>\n<content>\n9: one\n10: two\n\n(Showing lines 9-10 of 40. Use offset=11 to continue.)\n</content>')
  const repo = repositoryReferences(currentTask(request.messages), request.tools, 'lib')
  const action = { functionName: 'read', params: { [field]: path, offset: 11, limit: 96 } }
  assert.deepEqual(repo.validate(action).calls[0], action)
  for (const content of ['Permission denied.', 'I am not allowed to edit this.', 'Not allowed.', 'Action cancelled.']) {
    const answer = { content }
    assert.equal(await run(request, () => answer), answer)
  }
  assert.ok((await run(request, () => ({ content: 'The input contains a space, which is not allowed.' }))).calls)
  request.messages.at(-1).content = request.messages.at(-1).content.replace('offset=11', 'offset=91')
  const broken = repositoryReferences(currentTask(request.messages), request.tools, 'lib')
  assert.notEqual(broken.validate(action)?.calls[0].params.offset, 11)
})

test('guided search localizes the command, not the setup example', () => {
  const request = input('path')
  const goal = 'Search and read then edit under lib/.\n\nList labels in the export command\nsetup(item)\n$ tool export'
  request.messages[0].content = goal
  request.messages.at(-1).content = 'setup.py:40: def setup(item):\nview.py:70: def export_table(items):'
  const repo = repositoryReferences(currentTask(request.messages), request.tools, 'lib', true)
  assert.equal(repo.next().calls[0].params.path, 'lib/view.py')
  const first = repositoryReferences(currentTask(request.messages.slice(0, 1)), request.tools, 'lib', true)
  assert.match('def export_table(items):', new RegExp(first.next().calls[0].params.pattern.slice(4), 'i'))
  const view = { offset: 70, eof: true, source: 'def export_table(items):\n    return items' }
  assert.equal(dependencyPlan(view, path, goal, assert.fail, [], 'lib', true, true).unit.name, 'export_table')
  assert.equal(dependencyPlan({ ...view, source: 'def setup(item):\n    return item' }, path, goal,
    assert.fail, [], 'lib', true, true), undefined)
})

test('propose a local conversion from public call examples and retain distinct counterexamples', () => {
  const view = { offset: 1, eof: true, source: 'def render(data):\n    return encode(data)' }
  const goal = 'Fix render(data)\nrender(data, fmt="short")\nencode(data, "compact")'
  const plan = dependencyPlan(view, path, goal, assert.fail, [], 'lib', true, true)
  const search = programSearch(plan, () => ({ hits: [] }), 5)
  const code = 'def render(data, fmt="plain"):\n    return encode(data, fmt)'
  const notes = []
  const edits = [...search.expand(code, event => notes.push(event))]
  assert.equal(edits.length, 2)
  assert.match(edits[1].after, /"compact" if fmt == "short" else fmt/)
  assert.equal(notes[1].examples.length, 2)
  search.reject(code, 'invalid conversion', true)
  search.reject(code, 'failed ["lib/code.py",30]', true)
  search.reject(code, 'failed ["lib/code.py",31]', true)
  search.reject(code, 'duplicate')
  assert.equal(search.behaviors, 2)
  assert.match(search.context(), /invalid conversion/)
  assert.doesNotMatch(search.context(), /,31\]/)
  const other = dependencyPlan(view, path, goal.replace('encode(', 'other('), assert.fail, [], 'lib', true, true)
  assert.equal([...programSearch(other, () => ({ hits: [] }), 5).expand(code)].length, 1)
})

test('connect an unused parameter only to a missing argument supported by a public call', () => {
  const view = { offset: 1, eof: true, source: 'def convert(data):\n    return encode(data)' }
  const goal = 'Fix convert(data)\nconvert(data, style="tiny")\nencode(data, "compact")'
  const create = issue => programSearch(dependencyPlan(view, path, issue, assert.fail, [], 'lib', true, true),
    () => ({ hits: [] }), 3)
  const unused = 'def convert(data, style="plain"):\n    return encode(data)'
  const variants = [...create(goal).expand(unused)]
  assert.equal(variants.length, 1)
  assert.match(variants[0].after, /style=None/)
  assert.match(variants[0].after, /encode\(data\) if style is None else/)
  assert.match(variants[0].after, /encode\(data, "compact" if style == "tiny" else style\)/)
  const changed = [...create(goal).expand(unused.replace('return encode(data)', 'return encode(data) + data'))]
  assert.ok(changed.every(item => !item.after.includes('compact')))
  assert.equal([...create(goal.replace('encode(data,', 'encode(data, other,')).expand(unused)].length, 0)
  assert.equal([...create(goal.replace('encode(data,', 'decode(data,')).expand(unused)].length, 0)
  assert.equal([...create(goal.replace('encode(data, "compact")', 'encode(data, other())')).expand(unused)].length, 0)
})

test('a host-reported guard conflict retains the rejection without submitting any edit', async () => {
  const request = input('path')
  request.messages[0].content += ' Reject blank values.'
  add(request, 'read', { path, offset: 25, limit: 96 }, 'def DeltaMeter(value):\n    return value')
  const records = []
  const result = await generalStep(request, input => input.tools.length ? { content: 'Blank input is not allowed.' } :
    { content: 'if not value:\n    raise ValueError("empty")' }, AbortSignal.timeout(5000),
  item => records.push(item), () => ({ status: 'fail', conflict: true, feedback: 'legacy input' }),
  { sourceRoot: 'lib', blockRecovery: { rounds: 2 } })
  assert.equal(result.calls, undefined)
  assert.match(result.content, /Existing host checks/)
  assert.equal(records.at(-1).kind, 'contract-conflict')
})

test('stagnation redirects search to a new title term within the same tool scope', async () => {
  const request = input('path')
  request.messages[0].content += ' Fix DeltaMeter(value).'
  add(request, 'read', { path, offset: 25, limit: 96 }, 'def DeltaMeter(value):\n    return value')
  const records = []
  const result = await generalStep(request, () => ({ content: 'NONE' }), AbortSignal.timeout(5000),
    item => records.push(item), assert.fail, { sourceRoot: 'lib', blockRecovery: { rounds: 4, whole: true, guided: true, programs: 6 } })
  assert.equal(result.calls[0].functionName, 'grep')
  assert.equal(result.calls[0].params.path, 'lib')
  assert.equal(records.filter(item => item.kind === 'program-context').length, 2)
  assert.equal(records.at(-1).reason, 'refocus')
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
