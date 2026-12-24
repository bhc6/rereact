import assert from 'node:assert/strict'
import { test } from 'node:test'
import { choices, observe, report, sourceOf } from '../choices.mjs'
import { localServer, selectAction, serial } from '../local.mjs'
import { agentProfile } from '../run.mjs'

const user = content => ({ role: 'user', content })
const turn = [user('Fix the problem and run the tests.')]
const list = 'src/core.js\nnotes.md\ntests/api.js'
const text = code => '<path>/repo/file</path>\n<type>file</type>\n<content>\n1: ' + code
  + '\n\n(End of file - total 1 lines)\n</content>'
const tools = ['read', 'edit', 'glob', 'pwsh', 'rereact_split']
const menu = (messages, names = tools) => choices({ messages, tools: names.map(name => ({ function: { name } })) })
const pick = (choice, name, args = {}) => choice.select({ name, arguments: args })
function append(messages, name, args, content) {
  const id = 'call-' + messages.length
  return [...messages, { role: 'assistant', tool_calls: [{ id, function: { name, arguments: JSON.stringify(args) } }] },
    { role: 'tool', tool_call_id: id, content }]
}
const plan = pick(menu(turn), 'fix_and_test')
const planned = append(turn, plan.name, plan.arguments, 'Planned actions')
const discovered = append(planned, 'glob', { pattern: '**/*' }, list)
const inspected = append(append(append(discovered, 'read', { file_path: 'src/core.js' }, text('oldValue')),
  'read', { file_path: 'tests/api.js' }, text('assertions')), 'read', { file_path: 'notes.md' }, text('rules'))

test('local plans use declared tools and expand from observed paths', () => {
  assert.deepEqual(plan.arguments.steps.map(step => step.tool), ['glob', 'read', 'edit', 'pwsh'])
  const nested = pick(menu(discovered, ['read', 'rereact_split']), 'inspect_related_files')
  assert.deepEqual(nested.arguments.steps.map(step => step.tool), ['read', 'read', 'read'])
  const plain = menu(turn, ['glob', 'read'])
  assert.throws(() => pick(plain, 'fix_and_test'), /Unknown action/)
  assert.equal(pick(plain, 'glob').name, 'glob')
})

test('only observed relative paths and complete file results can enter edit choices', () => {
  const paths = ['../outside', '/etc', 'z:\\example', '.git/config', 'src/.env.local', 'src/good.mjs']
  const messages = append(turn, 'glob', { pattern: '**/*' }, paths.join('\n'))
  assert.deepEqual(observe(messages).unread, ['src/good.mjs'])
  assert.equal(sourceOf(text('hello')), 'hello')
  assert.equal(sourceOf(text('hello').replace('1: ', '2: ')), undefined)
  assert.equal(sourceOf(text('hello').replace('total 1', 'total 3')), undefined)
  assert.equal(observe(append(messages, 'read', { file_path: 'fake.js' }, text('no'))).files.size, 0)
  assert.equal(observe([...inspected, user('New question')]).files.size, 0)
})

test('a focused edit uses the read snapshot and excludes test and documentation paths', () => {
  const planning = menu(inspected, ['edit', 'rereact_split'])
  const algorithm = planning.program.select('Adapt the public API')
  assert.deepEqual(algorithm.arguments.steps, [{ tool: 'edit', goal: 'Adapt the public API' }])
  const edit = menu(append(inspected, algorithm.name, algorithm.arguments, 'Planned'), ['edit', 'rereact_split'])
  assert.ok(edit.program.prompt.includes('Adapt the public API'))
  assert.ok(edit.program.prompt.includes('rules'))
  const result = edit.program.select('```js\nnewValue\n```')
  assert.deepEqual(result, { name: 'edit', arguments: {
    file_path: 'src/core.js', old_string: 'oldValue', new_string: 'newValue',
  } })
  for (const output of ['incomplete', '```js\noldValue\n```', '```js\n2: test\n```'])
    assert.equal(edit.program.select(output).name, 'finish')
  for (const path of ['tests/api.js', 'notes.md', 'fake.js'])
    assert.throws(() => pick(menu(inspected), 'focus_edit', { file_path: path }), /Unknown file/)
  const changed = append(inspected, result.name, result.arguments, 'Updated.')
  assert.equal(observe(changed).files.has('src/core.js'), false)
  const failed = append(changed, 'pwsh', {}, '[exit code: 1]')
  const recovery = pick(menu(failed), 'review_failure')
  assert.deepEqual(recovery.arguments.steps.map(step => step.tool), ['read', 'edit', 'pwsh'])
  const retry = append(failed, recovery.name, recovery.arguments, 'Planned')
  assert.deepEqual(pick(menu(retry, ['read', 'rereact_split']), 'read', { file_path: 'src/core.js' }).arguments,
    { file_path: 'src/core.js' })
  const latest = append(retry, 'read', { file_path: 'src/core.js' }, text('afterEdit'))
  const revision = menu(latest, ['edit', 'rereact_split']).program
  assert.match(revision.prompt, /exit code: 1/)
  assert.match(revision.prompt, /afterEdit/)
  assert.doesNotMatch(revision.prompt, /oldValue/)
  assert.equal(revision.planning, false)
  const denied = append(inspected, result.name, result.arguments, 'Error: permission denied')
  assert.match(menu(denied).stop, /refused/)
})

test('guided mode can answer directly and never suggests editing an investigation', () => {
  for (const text of ['你好，你能做什么？', 'What is a loop?', '17 + 5?']) {
    const chat = menu([user(text)])
    assert.equal(chat.chat, true)
    assert.equal(selectAction(chat, 'Answer').arguments.text, 'Answer')
  }
  for (const text of ['Inspect this project', 'Do not change the files', '只读检查这个项目']) {
    const options = menu([user(text)])
    assert.throws(() => pick(options, 'modify'), /Unknown action/)
    assert.throws(() => pick(options, 'fix_and_test'), /Unknown action/)
  }
  for (const text of ['Do not edit this project', '无需修改，只说明入口']) {
    const options = menu([user(text)])
    if (options.chat) assert.equal(selectAction(options, 'Answer').arguments.text, 'Answer')
    else assert.throws(() => pick(options, 'modify'), /Unknown action/)
  }
  assert.equal(pick(menu(turn), 'finish', { text: 'Answer' }).arguments.text, 'Answer')
  const inquiry = pick(menu(turn), 'explore')
  const inquiryPlan = append(turn, inquiry.name, inquiry.arguments, 'Planned')
  const paths = append(inquiryPlan, 'glob', { pattern: '**/*' }, 'main.py')
  const loaded = append(paths, 'read', { file_path: 'main.py' }, text('import sys'))
  assert.equal(pick(menu(loaded), 'finish', { text: 'Entry point found' }).name, 'finish')
  const limited = menu([...turn, user('<system-reminder>\nCurrent DSH file policy: read-only')])
  assert.throws(() => pick(limited, 'modify'), /Unknown action/)
  assert.throws(() => pick(limited, 'fix_and_test'), /Unknown action/)
  const refused = [...inspected, user('A tool could not run. Respect permission decisions.')]
  assert.match(menu(refused).stop, /refused/)
  assert.match(report(refused, 'Updated'), /refused/)
})

test('multi-file selection binds the generated edit to one fresh snapshot', () => {
  const paths = append(inspected, 'glob', { pattern: '*.js' }, 'src/second.js')
  const readBoth = append(paths, 'read', { file_path: 'src/second.js' }, text('second'))
  const focus = pick(menu(readBoth, ['edit', 'rereact_split']), 'focus_edit', { file_path: 'src/second.js' })
  const focused = append(readBoth, focus.name, focus.arguments, 'Planned')
  const program = menu(focused, ['edit', 'rereact_split']).program
  assert.equal(program.planning, false)
  const patch = program.select('```js\nreplacement\n```')
  assert.deepEqual(patch.arguments, { file_path: 'src/second.js', old_string: 'second', new_string: 'replacement' })
  const after = append(focused, patch.name, patch.arguments, 'Updated')
  assert.equal(observe(after).files.has('src/second.js'), false)
  assert.equal(pick(menu(after), 'focus_edit', { file_path: 'src/core.js' }).name, 'rereact_split')
  assert.equal(sourceOf(text('hello... (line truncated to 5 chars)')), undefined)
})

test('a short continuation retains the request but starts without stale edit snapshots', () => {
  const continued = [...inspected, user('继续')]
  assert.equal(observe(continued).files.size, 0)
  assert.equal(pick(menu(continued), 'fix_and_test').name, 'rereact_split')
  assert.match(menu([...inspected, user('A tool could not run.'), user('continue')]).stop, /refused/)
})

test('guided mode ignores replayed requests saved by older versions after compaction', () => {
  const summary = user('This is an automatically generated checkpoint condensing the session.\n<compacted-summary>Fix file</compacted-summary>')
  const restore = user('Active request after compaction (do not replay actions):\nFix the issue and run tests.')
  const earlier = [...inspected, summary]
  assert.equal(observe(earlier).task, '')
  assert.equal(observe([...earlier, restore]).files.size, 0)
  assert.equal(observe([...earlier, restore]).task, '')
  assert.equal(observe([...earlier, restore, user('Only explain')]).task, 'Only explain')
  assert.match(menu([...earlier, user('A tool could not run.'), restore]).stop, /refused/)
})

test('the guided editor preserves a single exported function and binds it to a fresh read', () => {
  const original = 'module.exports = word => word'
  const input = append(inspected, 'read', { file_path: 'src/core.js' }, text(original))
  const focus = append(input, 'rereact_split', { steps: [{ tool: 'edit', goal: 'Consider an edge case' }] }, 'Planned')
  const program = menu(focus, ['edit', 'rereact_split']).program
  assert.match(program.prompt, /module.exports = word => \{/)
  assert.equal(program.select('```js\nexports.other = word => word.trim()\n```').name, 'finish')
  assert.equal(program.select('```js\nmodule.exports = word => word.trim()\n```').arguments.old_string, original)
})

test('test selection can cite a known script without treating arbitrary project text as a command', () => {
  const hinted = append(inspected, 'read', { file_path: 'notes.md' },
    text('Use node tests/api.js. Never run node invented.js.'))
  const edited = append(hinted, 'edit', { file_path: 'src/core.js' }, 'Updated')
  const check = menu(edited, ['pwsh', 'rereact_split'])
  assert.equal(pick(check, 'run_project_check', { command: 'node tests/api.js' }).arguments.command, 'node tests/api.js')
  assert.throws(() => pick(check, 'run_project_check', { command: 'node invented.js' }), /Unknown command/)
  assert.equal(pick(check, 'blocked', { text: 'Unclear' }).name, 'finish')
})

test('the full tool picker follows the current DSH declarations and keeps permission boundaries', () => {
  const offered = [...tools, 'write', 'grep', 'project_lookup']
  const lookup = menu([user('Use project_lookup to inspect the project')], offered)
  assert.equal(pick(lookup, 'project_lookup', { query: 'entry' }).name, 'project_lookup')
  const create = menu([user('Create docs.md')], offered)
  assert.equal(pick(create, 'write', { file_path: 'docs.md', content: 'example' }).name, 'write')
  const inspect = pick(menu([user('Read-only review of this project')], offered), 'other_tool')
  assert.equal(pick(inspect, 'grep').name, 'grep')
  for (const tool of ['write', 'pwsh', 'edit', 'fake']) assert.throws(() => pick(inspect, tool), /Unknown/)
  assert.throws(() => pick(menu([user('Use grep to inspect the project')], ['grep']), 'write'), /Unknown/)
})

test('successful commands can lead to further calls and a third edit uses a fresh read', () => {
  const path = 'src/core.js'
  let messages = inspected
  for (let index = 0; index < 3; index++) {
    messages = append(messages, 'edit', { file_path: path }, 'Updated')
    messages = append(messages, 'pwsh', { command: 'node check.js' }, 'done')
    const next = pick(menu(messages), 'other_tool')
    assert.equal(pick(next, 'read', { file_path: path }).name, 'read')
    messages = append(messages, 'read', { file_path: path }, text('revision' + index))
  }
  const correction = menu(messages, ['edit', 'rereact_split']).program
  assert.match(correction.prompt, /revision2/)
  assert.doesNotMatch(correction.prompt, /revision0/)
})

test('inference queue serializes work, honors cancellation and recovers after a failure', async () => {
  const pending = Promise.withResolvers()
  const calls = []
  const queue = serial(async number => {
    calls.push(number)
    if (number === 1) await pending.promise
    if (number === 3) throw Error('fixture')
  })
  const running = new AbortController()
  const canceled = new AbortController()
  const first = queue.run(1, null, running.signal)
  const second = assert.rejects(queue.run(2, null, canceled.signal), { name: 'AbortError' })
  const third = assert.rejects(queue.run(3, null, running.signal), /fixture/)
  const last = queue.run(4, null, running.signal)
  canceled.abort()
  await second
  assert.deepEqual(calls, [1])
  pending.resolve()
  await Promise.all([first, second, third, last, queue.drain()])
  assert.deepEqual(calls, [1, 3, 4])
})

test('draining a canceled inference waits for final usage before changing trial owners', async () => {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const controller = new AbortController()
  const charges = []
  let owner = 'first'
  const queue = serial(async () => {
    started.resolve()
    await release.promise
    charges.push(owner)
  })
  const running = queue.run({}, null, controller.signal)
  await started.promise
  controller.abort()
  await assert.rejects(running, { name: 'AbortError' })
  const drained = queue.drain().then(() => { owner = 'second' })
  await Promise.resolve()
  assert.equal(owner, 'first')
  release.resolve()
  await drained
  assert.deepEqual(charges, ['first'])
  assert.equal(owner, 'second')
})

test('canceled queued work still occupies the queue until it is drained', async () => {
  const gate = Promise.withResolvers()
  const calls = []
  const queue = serial(async number => {
    calls.push(number)
    if (number === 1) await gate.promise
  })
  const running = new AbortController()
  const first = queue.run(1, null, running.signal)
  const canceled = []
  for (let number = 2; number <= 8; number++) {
    const controller = new AbortController()
    const result = assert.rejects(queue.run(number, null, controller.signal), { name: 'AbortError' })
    controller.abort()
    canceled.push(result)
  }
  await Promise.all(canceled)
  await assert.rejects(queue.run(10, null, running.signal), /Local inference queue full/)
  gate.resolve()
  await Promise.all([first, queue.drain()])
  assert.deepEqual(calls, [1])
  await queue.run(11, null, running.signal)
  assert.deepEqual(calls, [1, 11])
})

test('a failed check keeps reference material for diagnosis and still needs a new read before editing', () => {
  const docs = append(inspected, 'read', { file_path: 'notes.md' }, text('requirements. Run node tests/api.js'))
  const changed = append(docs, 'edit', { file_path: 'src/core.js' }, 'Updated')
  const failed = append(changed, 'pwsh', { command: 'node tests/api.js' }, '[exit code: 1]')
  const state = observe(failed)
  assert.equal(state.files.size, 0)
  assert.equal(state.previousCommand, 'node tests/api.js')
  const fresh = append(failed, 'read', { file_path: 'src/core.js' }, text('latest'))
  const program = menu(fresh, ['edit', 'rereact_split']).program
  assert.match(program.prompt, /requirements/)
  assert.match(program.prompt, /latest/)
  assert.doesNotMatch(program.prompt, /oldValue/)
})

test('repeating the same cycle stops local work, a new user turn resets it and distinct steps keep running', () => {
  let messages = turn
  for (let index = 0; index < 55; index++)
    messages = append(messages, 'read', { file_path: index + '.js' }, text('new ' + index))
  assert.equal(menu(messages).stop, undefined)
  for (let index = 0; index < 3; index++) {
    messages = append(messages, 'glob', { pattern: '**/*' }, list)
    messages = append(messages, 'read', { file_path: 'src/core.js' }, text('oldValue'))
  }
  assert.match(menu(messages).stop, /repeated/)
  assert.match(report(messages, 'Complete'), /incomplete/)
  assert.equal(menu([...messages, user('Inspect this project')]).stop, undefined)
})

test('manual native tool selection survives large schemas, validates arguments and preserves answers to inquiries', () => {
  const lookup = choices({ messages: [user('Use lookup to inspect the project')], tools: [
    { function: { name: 'lookup', description: 'x'.repeat(60000),
      parameters: { required: ['query'], properties: { query: { type: 'string', description: 'x'.repeat(60000) } } } } },
  ] }).compact()
  assert.ok(JSON.stringify(lookup).length < 1000)
  assert.throws(() => pick(lookup, 'lookup'), /Missing/)
  assert.equal(pick(lookup, 'lookup', { query: 'source' }).name, 'lookup')
  assert.match(selectAction(lookup, '{"name":"lookup","arguments":{}}').arguments.text, /Incomplete/)
  const inquiry = append([user('Explain the project')], 'read', { file_path: 'src/core.js' }, text('x'))
  assert.equal(report(inquiry, 'It exports x.'), 'It exports x.')
})

test('local completion reports follow observations through edits, failed tests and new turns', () => {
  assert.match(report(inspected, 'The program was corrected'), /No edit or verification/)
  assert.match(report(inspected, '测试通过'), /No edit or verification/)
  assert.match(report(inspected, 'The results match the expected values'), /src\/core.js\n    oldValue/)
  assert.equal(report(turn, 'What should I inspect?'), 'What should I inspect?')
  const edited = append(inspected, 'edit', { file_path: 'src/core.js' }, 'Updated')
  const check = menu(edited, ['pwsh', 'rereact_split'])
  assert.equal(selectAction(check, '{"name":"pwsh","arguments":{"command":"').name, 'finish')
  assert.equal(pick(check, 'pwsh', { command: 'two\nlines' }).name, 'finish')
  assert.equal(pick(check, 'pwsh', { command: 'some check' }).arguments.command, 'some check')
  assert.match(report(edited, 'Tests passed'), /No subsequent verification/)
  assert.match(report(append(edited, 'pwsh', {}, '[exit code: 1]'), 'Tests passed'), /failure/)
  assert.match(report(append(edited, 'pwsh', {}, ''), 'Tests passed'), /without a reported error/)
  assert.equal(report([...edited, user('New task')], 'New answer'), 'New answer')
})

test('local endpoint requires the generated key and keeps it out of the DSH overlay', async context => {
  let called = 0
  const server = await localServer({ async respond(request, response) { called++; response.end('ok') } })
  context.after(() => server.close())
  const url = server.env.REREACT_BASE_URL + '/chat/completions'
  const post = { method: 'POST', body: JSON.stringify({ tools: [] }) }
  assert.equal((await fetch(url, post)).status, 403)
  assert.equal(called, 0)
  const headers = { Authorization: 'Bearer ' + server.env.REREACT_API_KEY }
  assert.equal((await fetch(url, { ...post, headers })).status, 200)
  assert.equal(called, 1)
  const profile = agentProfile({ model: 'fixture', gguf: 'fixture' }, server.env)
  assert.ok(!JSON.stringify(profile).includes(server.env.REREACT_API_KEY))
  assert.equal(profile[0].config.providers['rereact-gateway'].models[0].contextWindow, 32768)
  assert.deepEqual(profile.find(row => row.id === 'compaction-basic').config.modelPolicies, [
    { provider: 'rereact-gateway', model: 'fixture', headroomTokens: 4096, maxTokens: 768 },
    { provider: 'rereact-gateway', model: 'rereact', headroomTokens: 4096, maxTokens: 3072 },
  ])
})
