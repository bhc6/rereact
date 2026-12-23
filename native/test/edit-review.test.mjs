import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generalStep } from '../general.mjs'
import { reviewEdit, spanRequest } from '../edit-review.mjs'
import { currentTask } from '../scaling.mjs'
import { revisionState, sourcePolicy, sourceBlock } from '../revision.mjs'

const path = 'pkg/engine.rs'
const tool = (name, fields) => ({ function: { name, parameters: {
  properties: Object.fromEntries(fields.map(field => [field, {}])),
} } })
const pi = (oldText, newText) => ({ path, edits: [{ oldText, newText }] })
const dsh = (old_string, new_string) => ({ file_path: path, old_string, new_string, replace_all: false })
const proposal = params => ({ calls: [{ functionName: 'edit', params }] })
const source = 'alpha()\nalpha()\nreturn left + right'
const replacement = { oldText: 'left + right', newText: 'left - right' }
const revision = { content: JSON.stringify(replacement) }
function request(host = pi) {
  const field = host === pi ? 'path' : 'file_path'
  const params = { [field]: path, offset: 4, limit: 3 }
  const content = host === pi ? source + '\n\n[4 more lines in file. Use offset=7 to continue.]' :
    '<path>pkg/engine.rs</path>\n<type>file</type>\n<content>\n4: alpha()\n5: alpha()\n6: return left + right\n\n(End of file - total 6 lines)\n</content>'
  return { tools: [tool('read', [field]), tool('edit', Object.keys(host('', '')))],
    messages: [{ role: 'system', content: 'Preserve permissions.' }, { role: 'user', content: 'Edit the operation to subtract.' },
      { role: 'assistant', tool_calls: [{ id: 'one', function: { name: 'read', arguments: JSON.stringify(params) } }] },
      { role: 'tool', tool_call_id: 'one', content }] }
}
async function exercise(input, ...answers) {
  const steps = [], traces = []
  const result = await generalStep(input, async step => {
    if (steps.length) {
      assert.equal(step.messages[0], input.messages[0])
      assert.deepEqual(step.tools, [])
      assert.equal(step.tool_choice, 'none')
    }
    steps.push(step)
    assert.ok(answers.length)
    return answers.shift()
  }, new AbortController().signal, trace => traces.push(trace))
  assert.equal(answers.length, 0)
  return { result, steps, traces }
}

test('default read pagination still anchors both host formats, malformed bounds never do', async () => {
  for (const host of [pi, dsh]) {
    const input = request(host)
    const call = input.messages[2].tool_calls[0].function
    const field = host === pi ? 'path' : 'file_path'
    input.messages[3].content = host === pi ? source + '\n' :
      '<path>pkg/engine.rs</path>\n<type>file</type>\n<content>\n1: alpha()\n2: alpha()\n3: return left + right\n\n(End of file - total 3 lines)\n</content>'
    const answer = proposal(host(source, source))
    for (const bounds of [{}, { offset: 1 }, { limit: 5 }]) {
      call.arguments = JSON.stringify({ [field]: path, ...bounds })
      const { traces, result } = await exercise(input, answer, { content: 'NONE' })
      assert.equal(traces[0].attempts[0].reason, 'unchanged')
      assert.equal(result.calls, undefined)
    }
    for (const bounds of [{ offset: 0 }, { offset: null }, { limit: -1 }, { limit: 1 }]) {
      call.arguments = JSON.stringify({ [field]: path, ...bounds })
      const { traces, result } = await exercise(input, answer)
      assert.equal(traces.length, 0)
      assert.equal(result, answer)
    }
  }
})

test('DSH line numbers map only to the observed source and verified replacement', async () => {
  const input = request(dsh)
  const old = '5: alpha()\n6: return left + right'
  const fixed = old.replace('+', '-')
  const traces = []
  const answer = await reviewEdit(currentTask(input.messages), input, proposal(dsh(old, fixed)),
    assert.fail, event => traces.push(event), ({ candidate, path: actual, offset }) => {
      assert.equal(actual, path)
      assert.equal(offset, 4)
      assert.equal(candidate, source.replace('+', '-'))
      return { status: 'pass' }
    }, new AbortController().signal)
  assert.deepEqual(answer, proposal(dsh('alpha()\nreturn left + right', 'alpha()\nreturn left - right')))
  assert.equal(traces[0].numbered, true)
  assert.equal(traces[0].verification, 'pass')
  for (const params of [dsh(old.replace('5:', '4:'), fixed), dsh(old, fixed.replace('6:', '7:')),
    dsh(old.replace('alpha', 'beta'), fixed), dsh('5: alpha()', '5: beta()'),
    { ...dsh(old, fixed), replace_all: true }]) {
    const result = await reviewEdit(currentTask(input.messages), input, proposal(params),
      async () => ({ content: 'NONE' }), undefined, assert.fail, new AbortController().signal)
    assert.equal(result.calls, undefined)
  }
})

test('mapped calls require independent verification and cannot introduce path changes', async () => {
  const input = request(dsh)
  const before = '5: alpha()\n6: return left + right'
  const attempt = proposal(dsh(before, before.replace('+', '-')))
  const result = await reviewEdit(currentTask(input.messages), input, attempt, assert.fail, undefined,
    () => ({ status: 'unknown' }), new AbortController().signal)
  assert.equal(result.calls, undefined)
  const noVerifier = await reviewEdit(currentTask(input.messages), input, attempt, async () => ({ content: 'NONE' }),
    undefined, undefined, new AbortController().signal)
  assert.equal(noVerifier.calls, undefined)
})

test('a focused retry changes only the original span and needs a passing check', async () => {
  for (const host of [pi, dsh]) for (const status of ['pass', 'fail', 'unknown']) {
    const input = request(host)
    const traces = [], checked = []
    const result = await reviewEdit(currentTask(input.messages), input,
      proposal(host('left + right', 'left + right')), async step => {
        if (!step[spanRequest]) return { content: 'NONE' }
        assert.deepEqual(step.tools, [])
        assert.equal(step.tool_choice, 'none')
        assert.equal(step.messages[0].content, 'Preserve permissions.')
        assert.match(step.messages.at(-1).content, /left \+ right/)
        return { content: '\x60\x60\x60rust\nleft - right\n\x60\x60\x60' }
      }, event => traces.push(event), ({ candidate }) => {
        checked.push(candidate)
        return { status }
      }, new AbortController().signal, undefined, { explore: true, spanRecovery: true })
    assert.deepEqual(checked, [source.replace('+', '-')])
    assert.equal(traces.length, 1)
    assert.equal(traces[0].span.accepted, status === 'pass')
    assert.equal(traces[0].verification, status)
    assert.doesNotMatch(JSON.stringify(traces), /alpha|engine|left/)
    if (status === 'pass') assert.deepEqual(result, proposal(host('left + right', 'left - right')))
    else assert.equal(result.calls, undefined)
  }
})

test('a focused retry skips ambiguous targets, tool replies, and incomplete blocks', async () => {
  for (const reply of [{ content: 'plain' }, { content: '\x60\x60\x60\nx\n\x60\x60\x60', truncated: true },
    proposal(pi('left', 'new'))]) {
    const input = request()
    for (const target of ['alpha()', 'left + right']) {
      const result = await reviewEdit(currentTask(input.messages), input, proposal(pi(target, target)),
        async step => {
          if (!step[spanRequest]) return { content: 'NONE' }
          assert.notEqual(target, 'alpha()')
          return reply
        }, undefined, assert.fail, new AbortController().signal, undefined, { explore: true, spanRecovery: true })
      assert.equal(result.calls, undefined)
    }
  }
})

test('feedback advances only on new passing checks and rejects regressions without disclosing data in traces', async () => {
  const input = request()
  const original = 'left + right'
  const complete = 'left - right'
  const validated = []
  const traces = []
  const verify = ({ candidate }) => {
    validated.push(candidate)
    if (candidate === source.replace(original, complete)) return { status: 'pass' }
    const statuses = candidate.includes('partial') ? ['pass', 'fail'] :
      candidate.includes('regression') ? ['fail', 'pass'] : ['fail', 'fail']
    return { status: 'fail', checks: statuses.map((status, index) => ({ status, feedback: 'check-' + index })) }
  }
  const targets = []
  const replies = ['partial', 'regression', complete]
  const result = await reviewEdit(currentTask(input.messages), input, proposal(pi(original, original)), async step => {
    const text = step.messages.at(-1).content
    if (!text.startsWith('Solve the original request.')) return { content: 'NONE' }
    assert.deepEqual(step.tools, [])
    const data = JSON.parse(text.split('\n').at(-1))
    targets.push(data.target)
    assert.equal(data.focus, targets.length === 1 ? 'check-0' : 'check-1')
    return { content: '\x60\x60\x60\n' + replies.shift() + '\n\x60\x60\x60' }
  }, event => traces.push(event), verify, new AbortController().signal, undefined,
  { explore: true, checkSearch: 'feedback' })
  assert.deepEqual(targets, [original, 'partial', 'partial'])
  assert.equal(validated.length, 4)
  assert.deepEqual(result, proposal(pi(original, complete)))
  assert.equal(traces[0].search.stop, 'pass')
  assert.deepEqual(traces[0].search.nodes.map(item => item.improved), [true, false, undefined])
  assert.doesNotMatch(JSON.stringify(traces), /partial|regression|check-|left|right/)
})

test('sampling receives no check details and stops immediately when verification becomes unavailable', async () => {
  const input = request()
  for (const mode of ['sample', 'feedback']) {
    const traces = []
    let calls = 0
    const result = await reviewEdit(currentTask(input.messages), input,
      proposal(pi('left + right', 'left + right')), async step => {
        const text = step.messages.at(-1).content
        if (!text.startsWith('Solve the original request.')) return { content: 'NONE' }
        calls++
        assert.equal(text.includes('fixture-detail'), mode === 'feedback')
        return { content: '\x60\x60\x60\npartial\n\x60\x60\x60' }
      }, event => traces.push(event), ({ candidate }) => candidate === source
        ? { status: 'fail', checks: [{ status: 'fail', feedback: 'fixture-detail' }] } : { status: 'unknown' },
      new AbortController().signal, undefined, { explore: true, checkSearch: mode })
    assert.equal(calls, 1)
    assert.equal(result.calls, undefined)
    assert.equal(traces[0].search.stop, 'unverified')
  }
})

test('diverse search tracks distinct verified observations without publishing rejected code', async () => {
  const input = request()
  const traces = [], seen = []
  const replies = ['attemptA', 'attemptB', 'attemptC']
  const checked = await reviewEdit(currentTask(input.messages), input, proposal(pi('left + right', 'left + right')),
    async step => {
      const message = step.messages.at(-1).content
      if (!message.startsWith('Solve the original request.')) return { content: 'NONE' }
      seen.push(JSON.parse(message.split('\n').at(-1)).avoid)
      return { content: '\x60\x60\x60\n' + replies.shift() + '\n\x60\x60\x60' }
    }, event => traces.push(event), ({ candidate }) => ({ status: 'fail', checks: [
      { status: 'fail', feedback: candidate === source ? 'baseline' : 'same-behavior' },
    ] }), new AbortController().signal, undefined, { explore: true, checkSearch: 'diverse' })
  assert.equal(checked.calls, undefined)
  assert.deepEqual(seen[2], ['left + right', 'attemptA'])
  assert.deepEqual(traces[0].search.nodes.map(node => node.newBehavior), [true, false, false])
  assert.doesNotMatch(JSON.stringify(traces), /attemptA|same-behavior/)
})

test('source search derives an exact change for either host and requires verification of that change', async () => {
  for (const host of [pi, dsh]) for (const status of ['pass', 'unknown']) {
    const input = request(host)
    const field = host === pi ? 'path' : 'file_path'
    input.messages[2].tool_calls[0].function.arguments = JSON.stringify({ [field]: path })
    input.messages[3].content = host === pi ? source + '\n' :
      '<path>pkg/engine.rs</path>\n<type>file</type>\n<content>\n1: alpha()\n2: alpha()\n3: return left + right\n\n(End of file - total 3 lines)\n</content>'
    const traces = [], checked = []
    const answer = await reviewEdit(currentTask(input.messages), input, proposal(host('missing', 'new')),
      async step => {
        assert.equal(step.tool_choice, 'none')
        assert.equal(step.messages[0].content, 'Preserve permissions.')
        return { content: '\x60\x60\x60rust\n' + source.replace('+', '-') + '\n\x60\x60\x60' }
      }, event => traces.push(event), ({ candidate }) => {
        checked.push(candidate.trimEnd())
        return candidate.trimEnd() === source ? { status: 'fail', feedback: 'wrong direction' } : { status }
      }, new AbortController().signal, undefined, { explore: true, checkSearch: 'source' })
    assert.deepEqual(checked, [source, source.replace('+', '-')])
    assert.equal(traces[0].search.stop, status === 'pass' ? 'pass' : 'unverified')
    if (status === 'pass') assert.deepEqual(answer, proposal(host('return left + right', 'return left - right')))
    else assert.equal(answer.calls, undefined)
  }
})

test('source extraction only tolerates prose around a single complete fenced candidate when enabled', () => {
  const code = '\x60\x60\x60js\nreturn 1\n\x60\x60\x60'
  const content = 'Proposal\n' + code + '\nExplanation'
  assert.deepEqual(sourceBlock({ content }), {})
  assert.deepEqual(sourceBlock({ content }, true), { block: 'return 1', extracted: true })
  for (const reply of [{ content, truncated: true }, { content, calls: [{}] },
    { content: content + '\n' + code }, { content: 'raw source' }, { content: code.slice(0, -1) }])
    assert.deepEqual(sourceBlock(reply, true), {})
})

test('source budgets are explicit and only compatible non-regressing checks can advance a branch', () => {
  for (const rounds of [0, 1.5, 9, '8']) assert.throws(() => sourcePolicy({ mode: 'dialogue', rounds }))
  assert.equal(sourcePolicy('feedback'), undefined)
  assert.deepEqual(sourcePolicy('source'), { mode: 'source', rounds: 3 })
  const result = (...statuses) => ({ verifier: 'host', feedback: 'review',
    checks: statuses.map(status => ({ status, feedback: 'example' })) })
  const branch = revisionState('original', result('pass', 'fail', 'fail'))
  const better = result('pass', 'pass', 'fail')
  assert.equal(branch.remember('trade', 'counterexample', result('fail', 'pass', 'pass')).improved, false)
  assert.equal(branch.remember('incompatible', 'counterexample', { ...better, verifier: 'local' }).improved, false)
  assert.equal(branch.remember('different', 'counterexample', result('pass')).improved, false)
  assert.equal(branch.remember('partial', 'counterexample', better).improved, true)
  assert.equal(branch.remember('repeat', 'counterexample', better).repeated, true)
  assert.match(branch.next().content, /different solution/)
  assert.match(branch.next().content, /\n\npartial$/)
})

test('dialogue returns actual evidence to an isolated child and checks against the original before delivery', async () => {
  for (const mode of ['dialogue', 'source']) for (const status of ['pass', 'unknown']) {
    const input = request()
    input.messages[2].tool_calls[0].function.arguments = JSON.stringify({ path })
    input.messages[3].content = source
    const traces = [], prompts = [], checked = []
    const answer = await reviewEdit(currentTask(input.messages), input, proposal(pi('missing', 'new')),
      async step => {
        assert.deepEqual(step.tools, [])
        assert.equal(step.tool_choice, 'none')
        assert.equal(step.messages[0], input.messages[0])
        prompts.push(step.messages.at(-1).content)
        return { content: '\x60\x60\x60rust\n' + source.replace('+', prompts.length === 1 ? '*' : '-') + '\n\x60\x60\x60' }
      }, event => traces.push(event), ({ candidate }) => {
        checked.push(candidate)
        if (candidate.includes('-')) return { status }
        const improved = candidate.includes('*')
        return { status: 'fail', feedback: 'wrong direction', checks: [
          { status: improved ? 'pass' : 'fail', feedback: 'first result' },
          { status: 'fail', feedback: 'second result' },
        ] }
      }, new AbortController().signal, undefined, { explore: true, checkSearch: { mode, rounds: 8 } })
    assert.equal(prompts.length, 2)
    assert.equal(prompts[1].includes('left * right'), mode === 'dialogue')
    assert.equal(prompts[1].includes('second result'), mode === 'dialogue')
    assert.deepEqual(checked, [source, source.replace('+', '*'), source.replace('+', '-')])
    const { nodes, stop } = traces[0].search
    assert.equal(stop, status === 'pass' ? 'pass' : 'unverified')
    assert.equal(nodes[0].candidate === nodes[1].parent, mode === 'dialogue')
    assert.equal(nodes[0].candidate === nodes[1].previous, mode === 'dialogue')
    if (status === 'pass') assert.deepEqual(answer, proposal(pi('return left + right', 'return left - right')))
    else assert.equal(answer.calls, undefined)
    assert(!JSON.stringify(traces).includes('second result'))
  }
})

test('independent samples see identical prompts and no previous proposal or counterexample', async () => {
  const input = request()
  input.messages[2].tool_calls[0].function.arguments = JSON.stringify({ path })
  input.messages[3].content = source
  const prompts = []
  await reviewEdit(currentTask(input.messages), input, proposal(pi('missing', 'new')),
    async step => {
      prompts.push(step.messages)
      return { content: '\x60\x60\x60rust\n' + source.replace('+', '*') + '\n\x60\x60\x60' }
    }, undefined, ({ candidate }) => ({ status: 'fail', feedback: candidate === source ? 'initial failure' : 'new observation' }),
    new AbortController().signal, undefined, { explore: true, checkSearch: { mode: 'independent', rounds: 3 } })
  assert.equal(prompts.length, 3)
  assert.deepEqual(prompts, Array(3).fill(prompts[0]))
  assert(!JSON.stringify(prompts).includes('new observation'))
  assert(!JSON.stringify(prompts).includes('left * right'))
})

test('contract retries preserve policy and goal while withholding the rejected implementation', async () => {
  const input = request()
  input.messages[2].tool_calls[0].function.arguments = JSON.stringify({ path })
  input.messages[3].content = source
  const steps = [], events = []
  const result = await reviewEdit(currentTask(input.messages), input, proposal(pi('missing', 'new')),
    async step => {
      steps.push(step)
      return { content: '\x60\x60\x60rust\n' + source.replace('+', steps.length === 1 ? '*' : '-') + '\n\x60\x60\x60' }
    }, event => events.push(event), ({ candidate }) => candidate.includes('-')
      ? { status: 'pass' } : { status: 'fail', feedback: 'failure details' },
    new AbortController().signal, undefined, { explore: true, checkSearch: { mode: 'contract', rounds: 3 } })
  assert.equal(steps.length, 2)
  assert.deepEqual(steps[1].messages.slice(0, 2), input.messages.slice(0, 2))
  assert.deepEqual(steps[1].tools, [])
  assert(!/failure details|left \+ right|left \* right/.test(JSON.stringify(steps[1].messages)))
  assert.equal(events[0].search.nodes[1].fresh, true)
  assert.deepEqual(result, proposal(pi('return left + right', 'return left - right')))
})

test('review questions use independent calls, cannot authorize edits and stop on cancellation', async () => {
  for (const failure of ['cancel', 'invalid', 'unsupported']) {
    const input = request()
    input.messages[2].tool_calls[0].function.arguments = JSON.stringify({ path })
    input.messages[3].content = source
    const controller = new AbortController()
    const steps = [], traces = []
    const reviewed = reviewEdit(currentTask(input.messages), input, proposal(pi('missing', 'new')),
      async step => {
        assert.deepEqual(step.tools, [])
        assert.equal(step.tool_choice, 'none')
        steps.push(step)
        if (steps.length === 2) {
          assert.equal(step.max_completion_tokens, 160)
          assert.match(step.messages.at(-1).content, /left \* right/)
          if (failure === 'cancel') controller.abort()
          if (failure === 'invalid') return proposal(pi('left', 'unsafe'))
          return { content: 'PASS even without evidence' }
        }
        return { content: '\x60\x60\x60rust\n' + source.replace('+', steps.length === 1 ? '*' : '-') + '\n\x60\x60\x60' }
      }, event => traces.push(event), () => ({ status: 'fail', feedback: 'counterexample' }),
      controller.signal, undefined, { explore: true, checkSearch: { mode: 'mentor', rounds: 2 } })
    if (failure === 'cancel') {
      await assert.rejects(reviewed, { name: 'AbortError' })
      assert.equal(steps.length, 2)
      continue
    }
    assert.equal((await reviewed).calls, undefined)
    assert.equal(steps.length, 3)
    assert.equal(steps[2].messages.at(-1).content.includes('PASS even without evidence'), failure === 'unsupported')
    assert.equal(traces[0].search.stop, 'budget')
    assert.equal(Boolean(traces[0].search.nodes[1].question), failure === 'unsupported')
    assert(!JSON.stringify(traces).includes('PASS even without evidence'))
  }
})

test('same-source revision is rechecked before returning either host format', async () => {
  for (const host of [pi, dsh]) {
    const input = request(host)
    const { result, traces } = await exercise(input, proposal(host('6: return left + right', 'bad')),
      revision, { content: 'return left + right' }, { content: 'PASS' })
    assert.deepEqual(result, proposal(host(replacement.oldText, replacement.newText)))
    assert.equal(traces[0].accepted, true)
    assert.equal(traces[0].attempts[0].reason, 'absent')
    assert.doesNotMatch(JSON.stringify(traces), /alpha|right|engine/)
    assert.equal(input.messages.length, 4)
  }
})

test('one critique passes its objection to one revision and a second rejection stops', async () => {
  const { steps, traces, result } = await exercise(request(), proposal(pi('left + right', 'right - left')),
    { content: 'return left + right' }, { content: 'wrong argument order' }, revision, { content: 'PASS with reservations' })
  assert.match(steps[3].messages.at(-1).content, /wrong argument order/)
  assert.equal(traces[0].attempts.length, 2)
  assert.equal(traces[0].accepted, false)
  assert.match(result.content, /unresolved/)
})

test('multiple matches, no-op, unknown arguments and attempted path changes are never authorized as revisions', async () => {
  for (const [before, after, reason] of [['alpha()', 'beta()', 'ambiguous'], ['right', 'right', 'unchanged'],
    ['alpha()\nalpha()', 'alpha()\nalpha(unit=4)', 'unconfirmed-argument']]) {
    const { result, traces } = await exercise(request(), proposal(pi(before, after)),
      { content: JSON.stringify({ ...replacement, path: '../other' }) })
    assert.ok(!result.calls)
    assert.equal(traces[0].attempts[0].reason, reason)
  }
})

test('an unchanged retry, tool call or truncated verdict cannot approve an edit', async () => {
  const original = proposal(pi(replacement.oldText, replacement.newText))
  for (const rejected of [proposal(pi('left', 'right')), { content: 'PASS', truncated: true }]) {
    const { result } = await exercise(request(), original, { content: 'NONE' }, rejected, revision)
    assert.ok(!result.calls)
  }
  assert.equal((await exercise(request(), original, { content: 'NONE' }, { content: 'PASS' })).result, original)
})

test('the location check cannot see a proposed replacement and detects a wrong unique target', async () => {
  const input = request()
  input.messages.at(-1).content = input.messages.at(-1).content.replace('alpha()', 'beta()')
  const { result, steps, traces } = await exercise(input, proposal(pi('beta()', 'unseen_candidate')),
    { content: 'return left + right' }, revision, { content: 'PASS' })
  assert.ok(!JSON.stringify(steps[1]).includes('unseen_candidate'))
  assert.equal(traces[0].attempts[0].reason, 'location-conflict')
  assert.equal(result.calls[0].params.edits[0].newText, replacement.newText)
})

test('unsupported batches and missing observation pairs do not initiate a rewrite', async () => {
  const action = proposal(pi('left', 'right'))
  const batch = { calls: [...action.calls, ...action.calls] }
  assert.equal((await exercise(request(), batch)).result, batch)
  const malformed = request()
  malformed.messages.at(-1).tool_call_id = 'wrong'
  assert.equal((await exercise(malformed, action)).result, action)
  const blocked = request()
  blocked.messages.at(-1).content = 'Permission denied'
  assert.equal((await exercise(blocked, action)).result, action)
})

test('cancellation prevents a proposal from reaching the host during review', async () => {
  const controller = new AbortController()
  await assert.rejects(generalStep(request(), async input => {
    if (input.tool_choice === 'none') controller.abort()
    return proposal(pi('left', 'right'))
  }, controller.signal), { name: 'AbortError' })
})

test('an invalid proposal can re-open another observed location without executing an edit', async () => {
  const input = request()
  input.messages[1].content = 'Search and read then edit under pkg/.'
  input.messages.splice(2, 0,
    { role: 'assistant', tool_calls: [{ id: 'grep1', function: { name: 'grep', arguments: '{"path":"pkg","pattern":"alpha"}' } }] },
    { role: 'tool', tool_call_id: 'grep1', content: 'engine.rs:4: alpha()\nother.rs:25: alpha()' })
  input.tools.push(tool('grep', ['path', 'pattern']))
  input.tools[0].function.parameters.properties = { path: { type: 'string' }, offset: { type: 'integer' }, limit: { type: 'integer' } }
  const replies = [proposal(pi('missing', 'incorrect')), { content: 'NONE' },
    { calls: [{ functionName: 'rereact_select_reference', params: { reference: 'pkg/other.rs:25' } }] }]
  const result = await generalStep(input, async () => replies.shift(), new AbortController().signal)
  assert.deepEqual(result.calls, [{ functionName: 'read', params: { path: 'pkg/other.rs', offset: 9, limit: 96 } }])
})

test('a unique task reference constrains a revision and prevents expansion to neighboring lines', async () => {
  const input = request()
  input.messages[1].content = 'Fix the left operand.'
  const { result, traces } = await exercise(input, proposal(pi('alpha()\nalpha()', 'noop')),
    { content: 'NO' }, { content: 'NONE' })
  assert.ok(!result.calls)
  assert.equal(traces[0].attempts[0].reason, 'unsupported')
  const expanded = { content: JSON.stringify({ oldText: source, newText: 'return 1' }) }
  const blocked = await exercise(input, proposal(pi('unknown', 'one')), expanded)
  assert.equal(blocked.traces[0].attempts[1].reason, 'expanded-scope')
  input.messages[1].content = 'Fix the left operand using Delta.'
  const lost = await exercise(input, proposal(pi('unknown', 'Delta')), revision)
  assert.equal(lost.traces[0].attempts[1].reason, 'lost-literal')
})

test('revising an explicit scalar preserves the text surrounding its replacement', async () => {
  const input = request()
  input.messages[1].content = 'Edit the northern label to Indigo.'
  input.messages.at(-1).content = 'northern: bronze\nsouthern: silver'
  for (const newText of ['Indigo', 'southern: Indigo', 'northern: Indigo']) {
    const change = { oldText: 'northern: bronze', newText }
    const valid = newText === 'northern: Indigo'
    const { traces } = await exercise(input, proposal(pi('silver', 'Indigo')),
      { content: JSON.stringify(change) }, ...valid ? [{ content: 'PASS' }] : [])
    assert.equal(traces[0].accepted, valid)
  }
})
