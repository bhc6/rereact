import assert from 'node:assert/strict'
import { test } from 'node:test'
import { functionInfo, outcome, repairFailures, suiteCommand, wholeSuite } from '../failures.mjs'

const summary = (failed, passed) => [
  ...failed.map(name => '    assert ' + name + '(1) == 2'),
  '======= short test summary info =======',
  ...passed.map(name => 'PASSED test_calc.py::' + name),
  ...failed.map(name => 'FAILED test_calc.py::' + name + ' - assertion'),
  [failed.length && failed.length + ' failed', passed.length && passed.length + ' passed'].filter(Boolean).join(', ') + ' in 0.11s',
].join('\n')
const check = (failed, passed) => ({ name: 'bash', input: { command: suiteCommand }, output: summary(failed, passed) })
const baseline = check(['first', 'second'], ['existing'])
const partial = check(['second'], ['existing', 'first'])
const search = { name: 'grep', output: 'matches' }
const read = name => ({ name: 'read', input: { file_path: name + '.py', offset: 1 } })
const edit = name => ({ name: 'edit', input: { file_path: name + '.py', old_string: name, new_string: name + '()' } })
const first = [baseline, search, read('first'), edit('first'), partial]
const both = [...first, search, read('second'), edit('second')]
const run = (history, state = 'active') => repairFailures(history, 'bash', code => code === state,
  (output, symbols) => symbols.map(name => ({ path: name + '.py', name, offset: 1 })), async () => undefined)

test('explicit suite repair requires complete pytest results with unique identities', () => {
  assert.ok(wholeSuite('Fix all failing tests.'))
  assert.ok(wholeSuite('修复所有失败的测试。'))
  assert.equal(wholeSuite('Fix a rendering problem.'), false)
  assert.equal(outcome(baseline.output).failed.size, 2)
  for (const bad of ['missing', baseline.output.replace('2 failed', '3 failed'),
    baseline.output.replace('::first', '::second'), baseline.output.replace('PASSED', 'SKIPPED')])
    assert.equal(outcome(bad), undefined)
})

test('one loop retains the first fix and searches for remaining failures only', async () => {
  assert.equal((await run([])).calls[0].params.command, suiteCommand)
  const next = await run(first, 'failed')
  assert.match(next.calls[0].params.pattern, /second/)
  assert.doesNotMatch(next.calls[0].params.pattern, /first/)
  assert.equal((await run([...first, search])).calls[0].params.file_path, 'second.py')
  const done = await run([...both, check([], ['existing', 'first', 'second'])], 'passed')
  assert.match(done.content, /first.py, second.py/)
  assert.match(done.content, /3 tests passed/)
})

test('a regression or coverage loss reverts only the latest patch, then checks restoration', async () => {
  for (const bad of [check(['existing'], ['first', 'second']), partial, check([], ['first'])]) {
    const history = [...both, bad]
    const undo = await run(history, bad.output.includes('FAILED') ? 'failed' : 'passed')
    assert.deepEqual(undo.calls[0].params, { file_path: 'second.py', old_string: 'second()', new_string: 'second' })
    history.push({ name: 'edit', input: undo.calls[0].params })
    assert.equal((await run(history)).calls[0].params.command, suiteCommand)
    assert.match((await run([...history, baseline], 'failed')).content, /restoration/)
    assert.equal((await run([...history, partial], 'failed')).calls[0].functionName, 'grep')
    const blocked = await run([...history, partial, search])
    assert.match(blocked.content, /Retained changes in first.py/)
    assert.match(blocked.content, /1 remaining/)
  }
})

test('mismatched command, unknown status and exit disagreement block edits', async () => {
  assert.match((await run([baseline], 'passed')).content, /disagree/)
  assert.match((await run([...both, partial], 'unknown')).content, /Missing host/)
  const modified = { ...baseline, input: { command: 'pytest other.py' } }
  assert.match((await run([modified], 'failed')).content, /Unexpected command/)
})

const combined = check(['result'], ['existing'])
combined.output = combined.output.replace('result(1)', '(first(1), second(1))')
const patch = name => ({ name: 'edit', input: { file_path: name + '.py',
  old_string: 'def ' + name + '(x):\n    return x', new_string: 'def ' + name + '(x):\n    return x + 1' } })
const stage = [combined, search, read('first'), patch('first'), combined]
const joint = [...stage, search, read('second'), patch('second')]
const undo = name => {
  const { file_path, old_string, new_string } = patch(name).input
  return { name: 'edit', input: { file_path, old_string: new_string, new_string: old_string } }
}

test('a shared assertion allows a second file with no intermediate regressions', async () => {
  const request = await run(stage, 'failed')
  assert.equal(request.calls[0].functionName, 'grep')
  assert.match(request.calls[0].params.pattern, /second/)
  assert.doesNotMatch(request.calls[0].params.pattern, /first/)
  assert.equal((await run([...stage, search])).calls[0].params.file_path, 'second.py')
  assert.equal((await run(joint)).calls[0].params.command, suiteCommand)
  const done = await run([...joint, check([], ['result', 'existing'])], 'passed')
  assert.match(done.content, /first.py, second.py/)
})

test('failed joint edits are undone in reverse order, then verified', async () => {
  for (const failure of [combined, check(['existing'], ['result']), check([], ['result'])]) {
    const history = [...joint, failure]
    assert.deepEqual((await run(history, failure.output.includes('FAILED') ? 'failed' : 'passed')).calls[0].params, undo('second').input)
    assert.match((await run([...history, undo('first')])).content, /Unexpected restoration/)
    history.push(undo('second'))
    assert.deepEqual((await run(history)).calls[0].params, undo('first').input)
    assert.match((await run(history, 'unknown')).content, /Missing host/)
    history.push(undo('first'))
    assert.equal((await run(history)).calls[0].params.command, suiteCommand)
    assert.match((await run([...history, combined, search])).content, /No changes retained/)
  }
})

test('unrelated failures, failed proposals and regressions cannot retain a provisional change', async () => {
  const separate = [baseline, search, read('first'), patch('first'), baseline]
  assert.deepEqual((await run(separate, 'failed')).calls[0].params, undo('first').input)
  assert.deepEqual((await run([...stage, search, read('second')])).calls[0].params, undo('first').input)
  const regression = [...stage.slice(0, -1), check(['existing', 'result'], [])]
  assert.deepEqual((await run(regression, 'failed')).calls[0].params, undo('first').input)
  assert.match((await run(stage, 'unknown')).content, /Missing host/)
})

test('renamed, reordered and colocated functions can form a three-stage dependency chain', async () => {
  for (const sameFile of [true, false]) {
    const names = sameFile ? ['topView', 'adjust', 'z'] : ['q', 'decode_value', 'emit']
    const [entry, helper, leaf] = names
    const paths = sameFile ? ['mod.py', 'mod.py', 'mod.py'] : ['c.py', 'b.py', 'a.py']
    const offsets = [18, 8, 1]
    const locate = (output, symbols) => names.flatMap((name, index) => symbols.includes(name)
      ? [{ name, path: paths[index], offset: offsets[index] }] : []).reverse()
    const report = text => ({ ...combined, output: combined.output.replace('(first(1), second(1))', text) })
    const history = [report(entry + '(\n        2,\n    )')]
    const next = state => repairFailures(history, 'bash', code => state === code, locate, async () => undefined)
    const inverses = []
    for (const [index, name] of [entry, helper, leaf].entries()) {
      assert.ok((await next('failed')).calls[0].params.pattern.includes(name))
      history.push(search)
      const input = (await next('active')).calls[0].params
      assert.equal(input.offset, offsets[index])
      const body = names[index + 1] ? names[index + 1] + '(x)' : 'x'
      const original = 'def ' + name + '(x):\n    return ' + body + ' - 1'
      const modified = original.replace('- 1', '+ 1')
      history.push({ name: 'read', input }, { name: 'edit', input: { file_path: input.file_path,
        old_string: original, new_string: modified } })
      inverses.unshift({ name: 'edit', input: { file_path: input.file_path, old_string: modified, new_string: original } })
      assert.equal((await next('active')).calls[0].params.command, suiteCommand)
      history.push(report(entry + '(2)'))
    }
    history.pop()
    history.push(check([], ['existing', 'result']))
    assert.match((await next('passed')).content, /2 tests passed/)
    history.pop()
    history.push(report(entry + '(2)'))
    for (const inverse of inverses) {
      assert.deepEqual((await next(history.at(-1).name === 'bash' ? 'failed' : 'active')).calls[0].params, inverse.input)
      history.push(inverse)
    }
    assert.equal((await next('active')).calls[0].params.command, suiteCommand)
  }
})

test('syntax excludes strings, comments, nested scopes and malformed functions', () => {
  assert.deepEqual(functionInfo('def eval_cost(x):\n    def inner():\n        fake()\n    return obj.real("noise()") # fake()').calls, ['real'])
  assert.equal(functionInfo('def bad(x):\n    return (x +'), undefined)
  assert.equal(functionInfo('def bad(x):\n    return x\nother()'), undefined)
})

test('pytest short frames require a matching failed node and a grounded source read', async () => {
  const report = { ...combined, output: combined.output.replace('    assert (first(1), second(1)) == 2',
    'test_calc.py:42: in result\n    assert apply(\nE   AssertionError') }
  const run = steps => repairFailures(steps, 'bash', code => code === (steps.length === 1 ? 'failed' : 'active'),
    undefined, undefined, step => ({ lines: step.output }))
  const { params } = (await run([report])).calls[0]
  assert.deepEqual(params, { file_path: 'test_calc.py', offset: 42, limit: 32 })
  const read = { name: 'read', input: params, output: ['    assert apply(', '        scale(3)', '    ) == 4', '    unrelated()'] }
  const query = (await run([report, read])).calls[0]
  assert.match(query.params.pattern, /apply\|scale/)
  assert.doesNotMatch(query.params.pattern, /unrelated/)
  for (const path of ['../test_calc.py', 'other.py', 'src/mod.py']) {
    const next = await run([{ ...report, output: report.output.replace('test_calc.py', path) }])
    assert.notEqual(next.calls?.[0].functionName, 'read')
  }
  assert.match((await run([report, { ...read, output: ['    assert other()'] }])).content, /unverified/)
})

test('same count with new identities is a coverage loss and ambiguous definitions cannot be picked by filename', async () => {
  const swapped = check([], ['existing', 'first', 'new'])
  assert.equal((await run([...both, swapped], 'passed')).calls[0].functionName, 'edit')
  const sites = ['a.py', 'z.py'].map(path => ({ name: 'first', path, offset: 2 }))
  const result = await repairFailures([combined, search], 'bash', code => code === 'active', () => sites)
  assert.match(result.content, /unverified/)
  const parameter = baseline.output.replace('::first', '::first[a - b]')
  assert.ok(outcome(parameter).failed.has('test_calc.py::first[a - b]'))
})
