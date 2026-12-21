import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Plan } from '../agent.mjs'
import { agentProfile } from '../run.mjs'

const step = tool => ({ goal: 'Use ' + tool, tool })

test('Web records only the accepted plan, preserves nested order and closes parents with children', () => {
  const events = []
  const plan = new Plan(changes => events.push(changes))
  assert.throws(() => plan.validate([step('invalid')], new Set(['edit'])))
  assert.equal(events.length, 0)
  plan.expand([step('edit'), step('bash')])
  plan.expand([step('read'), step('edit')])
  assert.deepEqual(events[1], [
    { id: 1, phase: 'branch' },
    { ...step('read'), id: 3, phase: 'focused', parent: 1 },
    { ...step('edit'), id: 4, phase: 'waiting', parent: 1 },
  ])
  plan.running()
  assert.deepEqual(events.at(-1), [{ id: 3, phase: 'running' }])
  assert.deepEqual(plan.current, step('read'))
  plan.advance()
  plan.advance()
  assert.deepEqual(events.at(-1), [
    { id: 4, phase: 'completed' }, { id: 1, phase: 'completed' }, { id: 2, phase: 'focused' },
  ])
  plan.advance()
  assert.equal(plan.current, undefined)
  assert.deepEqual(events.at(-1), [{ id: 2, phase: 'completed' }])
})

test('failure closes only active branches as failed and skips the other actions', () => {
  const events = []
  const plan = new Plan(changes => events.push(changes))
  plan.expand([step('edit'), step('bash')])
  plan.expand([step('read'), step('edit')])
  plan.clear('failed')
  assert.deepEqual(events.at(-1), [
    { id: 1, phase: 'failed' }, { id: 2, phase: 'skipped' },
    { id: 3, phase: 'failed' }, { id: 4, phase: 'skipped' },
  ])
  plan.expand([step('read')])
  assert.deepEqual(events.at(-1), [{ ...step('read'), id: 5, parent: null, phase: 'focused' }])
  plan.expand([])
  assert.deepEqual(events.at(-1), [{ id: 5, phase: 'skipped' }])
})

test('only the extended Web loop enables the session tree', () => {
  const config = values => agentProfile(values, {}).find(row => row.insert)?.insert[0].config
  assert.equal(config({ web: true }).trace, true)
  assert.equal(config({ web: true, strategy: 'native' }), undefined)
  assert.equal(config({ agent: true }).trace, undefined)
})
