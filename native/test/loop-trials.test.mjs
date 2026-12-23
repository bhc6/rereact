import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cases, assess, prompt } from '../../examples/loop_cases.mjs'
import { extra } from '../../examples/loop_score.mjs'

test('loop fixtures fail initially and have disjoint acceptance inputs and passing controls', async () => {
  const implementations = [
    'quantity > 0 && stock >= quantity', 'items.slice(-2)',
    "left.replace(/[/]+$/, '') + '/' + right.replace(/^[/]+/, '')", 'record.count ?? 1',
  ]
  assert.equal(implementations.length, cases.length)
  for (const [index, task] of cases.entries()) {
    const signal = AbortSignal.timeout(5000)
    const visible = task.visible.map(([args]) => JSON.stringify(args))
    assert(extra[index].every(([args]) => !visible.includes(JSON.stringify(args))))
    assert.equal(prompt(task).includes(task.file), !task.locate)
    assert.equal((await assess(task, task.source, task.visible, signal)).status, 'fail')
    const code = task.source.replace(/return .+/, () => 'return ' + implementations[index])
    const checks = [...task.visible, ...extra[index]]
    assert.equal((await assess(task, code, checks, signal)).status, 'pass')
    const issues = []
    assert.equal((await assess(task, 'invalid {', checks, signal, reason => issues.push(reason))).status, 'unknown')
    assert.deepEqual(issues, ['SyntaxError'])
  }
})

test('only identified candidate errors can reopen a proposal, without exposing exception text', async () => {
  const task = cases[0]
  for (const [code, kind] of [['invalid {', 'SyntaxError'], ['missing()', 'ReferenceError'],
    ['null.foo()', 'TypeError'], ['throw Error("private")', null], ['throw null', null],
    ['throw { get name() { throw 1 } }', null], ['while(true) {}', null]]) {
    const verdict = await assess(task, code, task.visible, AbortSignal.timeout(3000), undefined, true)
    assert.equal(verdict.status, kind ? 'fail' : 'unknown')
    if (kind) assert(verdict.feedback.includes(kind))
    assert(!JSON.stringify(verdict).includes('private'))
  }
})
