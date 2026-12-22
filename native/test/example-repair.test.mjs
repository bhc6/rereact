import assert from 'node:assert/strict'
import { test } from 'node:test'
import { documentedCalls, refineExamples } from '../example-repair.mjs'
import { check, compare } from '../../examples/fix_compare.mjs'
import { replayComparison, usage } from '../../examples/fix_compare_score.mjs'
import { seed } from '../../examples/fix_docs.mjs'
import { refineCompletion, textRepair } from '../repair.mjs'
import { digest } from '../policy.mjs'
import { checkExamples, observeExamples, verifiedProposal } from '../example-check.mjs'
import { trial } from '../../examples/fix_feedback.mjs'
import { replayFeedback } from '../../examples/fix_feedback_score.mjs'

const signal = new AbortController().signal
const code = expression => 'const increment = (value) => {\n  return ' + expression + '\n}'
const source = '/* Add one.\n>>> increment(0)\n1\nincrement(1) == 2\nincrement(2) => 3\n*/\n' + code('value - 1')
const answer = expression => ({ content: '\x60\x60\x60js\n' + code(expression) + '\n\x60\x60\x60' })
const unexpected = () => assert.fail('Unexpected call')

test('a host can opt into text refinement without session or filesystem access', async () => {
  const request = { model: 'rereact', seed: 12, max_tokens: 200, messages: [
    { role: 'system', content: 'Host policy' },
    { role: 'user', content: 'Repair this function. Return a fenced code block.\n\x60\x60\x60js\n' + source + '\n\x60\x60\x60' },
  ] }
  const initial = answer('value - 1')
  const result = await refineCompletion(request, initial, async step => {
    assert.deepEqual(step.messages[0], request.messages[0])
    assert.equal(step.max_tokens, 200)
    assert.equal(step.seed, 13)
    assert.deepEqual(step.tools, [])
    return answer('value + 1')
  }, signal)
  assert.match(result.content, /value \+ 1/)
  for (const variant of [{ tools: [{}] }, { messages: [...request.messages, { role: 'user', content: 'continue' }] },
    { messages: [{ role: 'user', content: 'Explain ' + request.messages[1].content }] }])
    assert.equal(await refineCompletion({ ...request, ...variant }, initial, unexpected, signal), initial)
  const tool = { calls: [{}] }
  assert.equal(await refineCompletion(request, tool, unexpected, signal), tool)
})

test('the runtime evaluator has no Node APIs, persists no state and interrupts runaway calls', async () => {
  const examples = [{ args: [1], value: true }, { args: [2], value: true }]
  const isolated = 'const f = () => typeof process === "undefined" && typeof require === "undefined"'
    + ' && globalThis.n === undefined && (globalThis.n = true)'
  assert.deepEqual(await checkExamples('f', isolated, examples, signal), [true, true])
  assert.equal(await checkExamples('f', 'function f(){while(true){}}', examples, signal), undefined)
  assert.equal(await checkExamples('f', 'throw Error()', examples, signal), undefined)
  assert.equal(await checkExamples('f', 'const f = () => true', Array(17).fill(examples[0]), signal), undefined)
})

test('runtime candidates must retain baseline passes and can recover from a copied implementation', async () => {
  const fixed = code('value + 1')
  assert.equal(await verifiedProposal(source, fixed, unexpected, signal), fixed)
  assert.equal(await verifiedProposal(source, undefined, async () => answer('value + 1'), signal), fixed)
  const partial = source.replace('value - 1', '1')
  assert.equal(await verifiedProposal(partial, code('value === 0 ? 4 : value + 1'),
    async () => ({ content: 'invalid' }), signal), partial)
})

test('parse literal examples without evaluating expressions, duplicates or mismatched names', () => {
  assert.equal(documentedCalls(source).examples.length, 3)
  const extra = source.replace('Add one.', "increment(0) == 1\nincrement(['a']) -> ['b']\nother(3) == 1\nincrement(f()) == 0")
  assert.equal(documentedCalls(extra).examples.length, 4)
  assert.equal(documentedCalls(source.replace('Add one.', 'increment(1) == 3')), undefined)
  assert.equal(documentedCalls(code('value')), undefined)
})

test('a passing, unsupported or inconclusive verification never spends another model call', async () => {
  const fixed = code('value + 1')
  for (const [input, verify] of [[source, check], [source, () => undefined], [fixed, unexpected]]) {
    const result = await refineExamples(input, fixed, { signal, check: verify, infer: unexpected })
    assert.equal(result.selected, fixed)
  }
})

test('a failing example requests an independent implementation and stops immediately on success', async () => {
  const result = await refineExamples(source, source, { signal, check, infer: async (prompt, kind) => {
    assert.equal(kind, 'independent')
    assert.doesNotMatch(prompt, /value - 1/)
    return answer('value + 1')
  } })
  assert.equal(result.before, 0)
  assert.equal(result.after, 3)
  assert.equal(result.attempts.length, 1)
  assert.equal(result.selected, code('value + 1'))
})

test('feedback uses actual observed results and cannot displace a passing example', async () => {
  for (const improves of [false, true]) {
    const initial = code('1')
    const modes = []
    const result = await refineExamples(source, initial, { signal, check: checkExamples,
      observe: observeExamples, infer: async (prompt, mode) => {
        modes.push(mode)
        if (mode === 'diagnose') {
          assert.match(prompt, /"expected":3,"observed":1,"passed":false/)
          return { content: 'The current return value is constant.' }
        }
        if (mode !== 'feedback') return { content: 'NONE' }
        assert.match(prompt, /return value is constant/)
        return answer(improves ? 'value + 1' : 'value === 0 ? 9 : value + 1')
      } })
    assert.deepEqual(modes, ['independent', 'correct', 'diagnose', 'feedback'])
    assert.equal(result.previous.selected, initial)
    assert.equal(result.selected, improves ? code('value + 1') : initial)
  }
})

test('mismatched verification engines and cancelled diagnostics cannot launch a correction', async () => {
  const controller = new AbortController()
  const result = await refineExamples(source, source, { signal, check, observe: () => Array(3).fill({ passed: true }),
    infer: async (_, mode) => {
      assert.notEqual(mode, 'diagnose')
      return { content: '' }
    } })
  assert.equal(result.selected, source)
  await assert.rejects(refineExamples(source, source, { signal: controller.signal, check: checkExamples, observe: observeExamples,
    infer: async (_, mode) => {
      if (mode === 'diagnose') controller.abort()
      assert.notEqual(mode, 'feedback')
      return { content: 'invalid' }
    } }), { name: 'AbortError' })
})

test('replay verifies feedback order and rejects a substituted prompt', async () => {
  const event = { index: 4, turns: [] }
  event.result = await trial(4, source, async (mode, prompt, seed) => {
    const response = mode === 'diagnose' ? { content: 'Off by two.' } : answer(mode === 'feedback' ? 'value + 1' : 'value - 1')
    event.turns.push({ mode, prompt: digest(prompt), seed, answer: response,
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })
    return response
  }, signal)
  assert.equal(event.result.feedback, code('value + 1'))
  await replayFeedback(source, event, 4)
  event.turns.at(-1).prompt = 'changed'
  await assert.rejects(replayFeedback(source, event, 4))
})

test('a higher count cannot trade away a previous pass, and a rejected edit is never propagated', async () => {
  const initial = code('1')
  const result = await refineExamples(source, initial, { signal, check, infer: async (prompt, kind) => {
    if (kind === 'independent') return answer('value === 0 ? 9 : value + 1')
    assert.match(prompt, /return 1/)
    assert.doesNotMatch(prompt, /return value ===/)
    return answer('value + 1')
  } })
  assert.deepEqual(result.attempts.map(item => item.accepted), [false, true])
  assert.equal(result.after, 3)
})

test('invalid answers, cancellation and failed verification cannot certify a repair', async () => {
  const initial = code('0')
  const replies = [answer('value +'), { ...answer('value + 1'), truncated: true }]
  const result = await refineExamples(source, initial, { signal, check, infer: async () => replies.shift() })
  assert.equal(result.selected, initial)
  assert.equal(result.attempts.length, 2)
  const controller = new AbortController()
  await assert.rejects(refineExamples(source, initial, { signal: controller.signal, check,
    infer: async () => { controller.abort(); return answer('value + 1') } }), { name: 'AbortError' })
})

test('matched resampling reuses the original prompt, seed and cap, and replay rejects a swapped turn', async () => {
  const index = 10
  const previous = { turns: [] }
  const stats = { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 }
  previous.result = await textRepair(source, async prompt => {
    const reply = answer(previous.turns.length ? 'value + 1' : 'value - 1')
    previous.turns.push({ answer: reply, seed: seed(index) + previous.turns.length,
      prompt: digest(prompt), usage: stats, ms: 3 })
    return reply
  }, signal)
  const task = { previous, source, index, complete: true, nativeAnswer: answer('value - 1'),
    nativeTokens: 32, nativeMs: 10 }
  const event = { index, turns: [], ms: 8 }
  event.result = await compare(task, async (mode, prompt, seed) => {
    const reply = answer('value + 1')
    event.turns.push({ mode, prompt: digest(prompt), seed, usage: stats, ms: 3, answer: reply })
    return reply
  }, signal)
  assert.deepEqual(event.turns.map(turn => turn.mode), ['resample', 'host'])
  assert.equal(event.turns[0].prompt, previous.turns[0].prompt)
  assert.equal(event.turns[0].seed, previous.turns[1].seed)
  assert.equal(event.turns[1].prompt, previous.turns[1].prompt)
  const costs = usage(task, event)
  assert.equal(costs.host.tokens, 46)
  assert.equal(costs.independent.calls, costs.resample.calls)
  await replayComparison(task, event)
  event.turns.reverse()
  await assert.rejects(replayComparison(task, event))
})
