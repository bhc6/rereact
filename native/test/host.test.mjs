import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { stop } from '../run.mjs'
import { checkpoint, summaryRequest } from '../window.mjs'

const cli = process.env.REREACT_TEST_CLI ?? fileURLToPath(new URL('../cli.mjs', import.meta.url))
const call = (name, args) => ({ name, arguments: JSON.stringify(args) })
const read = call('read', { file_path: 'answer.cjs' })
const source = 'module.exports = 41\n'

async function fixture(context, respond) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'rereact-')))
  const cwd = join(dir, 'repo')
  const home = join(dir, 'state')
  mkdirSync(cwd)
  const path = join(cwd, 'answer.cjs')
  writeFileSync(path, source)
  writeFileSync(join(cwd, 'check.cjs'), 'process.exit(require("./answer.cjs") === 42 ? 0 : 1)\n')
  execFileSync('git', ['init', '--quiet'], { cwd })
  execFileSync('git', ['-c', 'core.autocrlf=false', 'add', '.'], { cwd })
  const requests = []
  const server = createServer(async (req, res) => {
    let data = ''
    for await (const chunk of req) data += chunk
    const body = JSON.parse(data)
    const index = body.tools || summaryRequest(body.messages) ? requests.push(body) : 0
    const result = index ? await respond(body.messages, index, body) : 'Fixture session'
    const tool = typeof result !== 'string'
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = choice => res.write('data: ' + JSON.stringify({
      id: 'chatcmpl-' + index, model: 'fixture', object: 'chat.completion.chunk',
      created: 1, choices: [{ index: 0, ...choice }],
    }) + '\n\n')
    send({ delta: { role: 'assistant', ...(tool ? { tool_calls: [result].flat().map((item, offset) => ({
      index: offset, id: 'tool-' + index + '-' + offset, type: 'function', function: item,
    })) } : { content: result }) }, finish_reason: null })
    send({ delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' })
    res.end('data: [DONE]\n\n')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  context.after(() => {
    server.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  async function run(...args) {
    const action = ['--apply', '--undo'].includes(args[0])
    const task = typeof args.at(-1) === 'object' ? args.pop().task : 'solve this fixture'
    const modelArgs = args.includes('--gguf') || args.includes('--model') ? [] : ['--model', 'fixture']
    const options = action ? args : [...modelArgs, '--json', ...args, task]
    const child = spawn(process.execPath, [cli, ...options], {
      cwd, windowsHide: true, timeout: 90000,
      env: { ...process.env, REREACT_HOME: home, REREACT_API_KEY: 'offline', REREACT_MODEL: 'fixture',
        REREACT_BASE_URL: 'http://127.0.0.1:' + server.address().port + '/v1' },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', data => { stdout += data })
    child.stderr.on('data', data => { stderr += data })
    const code = await new Promise(resolve => child.once('close', resolve))
    const id = /ReReAct run ([a-f0-9-]+)/.exec(stderr)?.[1]
    const report = id ? JSON.parse(readFileSync(join(home, id, 'report.json'), 'utf8')) : undefined
    if (args.includes('--agent')) {
      const events = stdout.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
      return { code, stderr, events, result: events.find(event => event.type === 'final') }
    }
    return { code, stderr, report, result: !code && !action ? JSON.parse(stdout) : undefined }
  }
  return { requests, run, path, cwd, home, url: 'http://127.0.0.1:' + server.address().port + '/v1' }
}

const shell = process.platform === 'win32' ? 'pwsh' : 'bash'
const check = call(shell, { command: 'node check.cjs', description: 'Check the answer' })
const edit = call('edit', { file_path: 'answer.cjs', old_string: '41', new_string: '42' })
const split = (...tools) => call('rereact_split', { steps: tools.map(tool => ({ goal: 'Use ' + tool, tool })) })
const names = request => request.tools.map(tool => tool.function.name).sort()

test('a failed command after an explicit fix and verify request reopens the DSH loop exactly once', async context => {
  const script = [check, 'All tests passed.', read, edit, check, 'checked after repair']
  const { run, requests, path } = await fixture(context, (_, index) => script[index - 1] ?? 'unexpected')
  const result = await run('--agent', '--model', 'rereact', { task: 'Fix the failing check and verify the repair.' })
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.result.text, 'checked after repair', JSON.stringify(requests.map(item =>
    [item.tools.length, JSON.stringify(item.messages.at(-1).content).slice(0, 125)])))
  assert.equal(requests.length, 6)
  assert.match(JSON.stringify(requests[2].messages), /no matching successful rerun/)
  assert.equal(readFileSync(path, 'utf8'), source.replace('41', '42'))
})

test('a different failed revision reopens the host loop and a verified revision releases it', async context => {
  const first = call('edit', { file_path: 'answer.cjs', old_string: '41', new_string: '43' })
  const fix = call('edit', { file_path: 'answer.cjs', old_string: '43', new_string: '42' })
  const script = [check, 'fixed', read, first, check, 'fixed', read, fix, check, 'verified']
  const { run, requests, path } = await fixture(context, (_, index) => script[index - 1] ?? 'unexpected')
  const result = await run('--agent', '--model', 'rereact', { task: 'Repair the code and verify the tests.' })
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.result.text, 'verified')
  assert.equal(requests.length, script.length)
  assert.equal(readFileSync(path, 'utf8'), source.replace('41', '42'))
  for (const index of [2, 6])
    assert.match(JSON.stringify(requests[index].messages.at(-1)), /no matching successful rerun/)
})

test('repeating the same failed check without any new code consumes no further reminders', async context => {
  const script = [check, 'first attempt', check, 'still blocked']
  const { run, requests } = await fixture(context, (_, index) => script[index - 1] ?? 'unexpected')
  const result = await run('--agent', '--model', 'rereact', { task: 'Fix the failure and run tests.' })
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.result.text, 'still blocked')
  assert.equal(requests.length, script.length)
})

test('a new edit reopens a requested check once and an explicit no-retry constraint wins', async context => {
  const script = [read, edit, 'complete', 'verification blocked', check, 'reported']
  const { run, requests } = await fixture(context, (_, index) => script[index - 1] ?? 'unexpected')
  const args = ['--agent', '--model', 'rereact']
  const first = await run(...args, { task: 'Update the code and verify the tests.' })
  assert.equal(first.code, 0, first.stderr)
  assert.equal(first.result.text, 'verification blocked')
  assert.match(JSON.stringify(requests[3].messages), /no subsequent recognized check/)
  const second = await run(...args, { task: 'Fix the tests but do not retry.' })
  assert.equal(second.result.text, 'reported')
  assert.equal(requests.length, 6)
})

test('rereact resolves a real adapter and preserves native tool results and ordinary chat', async context => {
  const { requests, run } = await fixture(context, (_, index) => index === 1 ? read : 'confirmed')
  const first = await run('--agent', '--model', 'rereact')
  assert.equal(first.code, 0, first.stderr)
  assert.equal(first.result.text, 'confirmed')
  assert.deepEqual(requests.map(item => item.model), ['fixture', 'fixture'])
  assert.ok(names(requests[0]).includes('rereact_split'))
  assert.match(requests[1].messages.at(-1).content, /module.exports/)
})

test('rereact reopens a failed read through DSH and returns to the original tool loop', async context => {
  const script = [call('read', { file_path: 'moved.cjs' }), 'I cannot find it.', call('glob', { pattern: '*.cjs' }),
    read, 'verified value 41']
  const { run, requests } = await fixture(context, (_, index) => script[index - 1] ?? 'unexpected')
  const runResult = await run('--agent', '--model', 'rereact', '--permission-mode', 'read-only',
    { task: 'Inspect the project and find the exported value.' })
  assert.equal(runResult.code, 0, runResult.stderr)
  assert.equal(runResult.result.text, 'verified value 41')
  assert.equal(requests.length, 5)
  assert.deepEqual(names(requests[2]), ['glob', 'grep'])
  assert.deepEqual(names(requests[3]), names(requests[0]))
  assert.match(requests[3].messages.at(-1).content, /answer.cjs/)
  assert.match(requests[4].messages.at(-1).content, /module.exports = 41/)
  assert.doesNotMatch(JSON.stringify(requests[4].messages), /I cannot find it|different read-only/)
  assert.equal(runResult.events.filter(event => event.type === 'tool_result').length, 3)
})

test('rereact matches native long reads unless the launcher explicitly enables excerpts', async context => {
  const { requests, run, path } = await fixture(context, (_, index) => index % 2 ? read : 'done')
  const task = 'What is the inventory identifier for the Belgian warehouse?'
  const answer = 'Antwerp code QX-7731-ZLP'
  writeFileSync(path, Array.from({ length: 620 }, (_, index) =>
    index === 307 ? answer : 'Belgian warehouse inventory identifier pending').join('\n'))
  const outputs = []
  for (const args of [['--strategy', 'native'], ['--model', 'rereact'], ['--model', 'rereact', '--select-evidence']]) {
    const result = await run('--agent', ...args, { task })
    assert.equal(result.code, 0, result.stderr)
    outputs.push(requests.at(-1).messages.findLast(message => message.role === 'tool').content)
  }
  const [baseline, ordinary, excerpts] = outputs
  assert.ok(baseline.length > 24000 && baseline.includes(answer))
  assert.equal(ordinary, baseline)
  assert.match(excerpts, /Partial tool evidence.*excerpt gap/s)
  assert.ok(excerpts.length < baseline.length)
})

test('rereact assesses identical observations without overwriting the durable DSH transcript', async context => {
  const { requests, run } = await fixture(context, (_, index) => index <= 3 ? read : 'done')
  const args = ['--agent', '--model', 'rereact']
  const first = await run(...args)
  assert.equal(first.code, 0, first.stderr)
  assert.equal(first.events.filter(row => row.type === 'tool_result').length, 3)
  assert.equal(requests.length, 4)
  assert.deepEqual(names(requests[3]), ['glob', 'grep'])
  const resumed = await run(...args, '--resume', first.result.sessionId, { task: 'New request. Explain only.' })
  assert.equal(resumed.code, 0, resumed.stderr)
  assert.equal(requests.at(-1).messages.filter(item => item.role === 'tool').length, 3)
  assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /Repeated tool calls made no progress/)
})

test('standard loop subdivides a step, returns to its siblings and restores native tools', async context => {
  const script = [split('edit', shell), split('read', 'edit'), read, edit, check]
  const { requests, run, path } = await fixture(context, (_, index) => script[index - 1] ?? 'finished')
  const result = await run('--agent')
  assert.doesNotMatch(result.stderr, /did not activate/)
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.result.text, 'finished')
  assert.equal(requests.length, 6)
  for (const [index, tool] of ['edit', 'read', 'edit', shell].entries())
    assert.deepEqual(names(requests[index + 1]), ['rereact_split', tool].sort())
  assert.deepEqual(names(requests.at(-1)), names(requests[0]))
  assert.match(requests[2].messages.findLast(item => item.role === 'tool').content, /Next proposed action.*Use read/)
  assert.doesNotMatch(JSON.stringify(requests[2].messages), /depth [0-9]/)
  for (const request of requests.slice(1)) {
    assert.doesNotMatch(JSON.stringify(request.messages), /Focused step at depth|Plan actions exhausted|After a change,/)
    assert.match(JSON.stringify(request.messages), /solve this fixture/)
  }
  assert.equal(readFileSync(path, 'utf8'), source.replace('41', '42'))
})

test('DSH can keep planning after 48 completed actions and return to ordinary tools', async context => {
  const { requests, run } = await fixture(context, (_, index) => {
    if (index > 63) return 'long-turn-complete'
    if (index % 9 === 1) return split(...Array(8).fill('read'))
    return call('read', { file_path: index % 2 ? 'answer.cjs' : 'check.cjs' })
  })
  const result = await run('--agent', '--strategy', 'auto')
  assert.equal(result.code, 0, result.stderr)
  assert.equal(requests.length, 64)
  assert.deepEqual(names(requests[62]), ['read', 'rereact_split'])
  assert.deepEqual(names(requests[63]), names(requests[0]))
  assert.equal(result.events.filter(event => event.type === 'tool_result' && event.status === 'completed').length, 63)
  assert.equal(result.result.text, 'long-turn-complete')
})

test('DSH automatically checkpoints a long tool history and continues the same turn', async context => {
  let steps = 0
  let summaries = 0
  let planned = -1
  const { requests, run, path } = await fixture(context, messages => {
    if (summaryRequest(messages)) {
      summaries++
      return 'Continue the fixture and keep the original requirement.'
    }
    if (messages.some(checkpoint)) return messages.some(message => message.role === 'tool' &&
      message.content.includes('process.exit')) ? 'continued' : call('read', { file_path: 'check.cjs' })
    if (steps % 8 === 0 && planned !== steps) {
      planned = steps
      return split(...Array(8).fill('read'))
    }
    if (++steps > 60) return 'no checkpoint'
    return call('read', { file_path: 'answer.cjs', offset: steps, limit: 150 })
  })
  writeFileSync(path, Array.from({ length: 210 }, (_, index) => index + ' 0+1'.repeat(10)).join('\n'))
  const result = await run('--agent')
  assert.equal(result.code, 0, result.stderr)
  assert.ok(summaries > 0, JSON.stringify({ steps, stderr: result.stderr,
    size: JSON.stringify(requests.at(-1)).length, last: JSON.stringify(requests.at(-1).messages.at(-1)).slice(0, 200) }))
  assert.equal(result.result.text, 'continued')
  assert.ok(requests.at(-1).messages.some(checkpoint))
  assert.ok(requests.at(-1).messages.some(item => checkpoint(item) && JSON.stringify(item).includes('original requirement')))
  for (const request of requests)
    assert.doesNotMatch(JSON.stringify(request.messages), /Active request after compaction|Focused step at depth/)
})

test('standard loop keeps ordinary multi-tool requests, native omits planning, atomic blocks extra writes', async context => {
  const { run, requests, path } = await fixture(context, (_, index) => {
    if (index === 1 || index === 3) return [read, call('read', { file_path: 'check.cjs' })]
    if (index === 5) return [read, edit]
    return 'done'
  })
  for (const strategy of ['native', 'auto', 'atomic']) {
    const result = await run('--agent', '--strategy', strategy)
    assert.equal(result.code, 0, result.stderr)
  }
  assert.deepEqual(names(requests[0]), names(requests[2]).filter(tool => tool !== 'rereact_split'))
  for (const index of [1, 3]) {
    const output = requests[index].messages.filter(message => message.role === 'tool')
    assert.equal(output.length, 2)
    assert.match(output[0].content, /module.exports/)
    assert.match(output[1].content, /process.exit/)
  }
  assert.match(JSON.stringify(requests[5].messages), /This extra call did not run/)
  assert.equal(readFileSync(path, 'utf8'), source)
})

test('atomic loop recovers after failed tests without running dependent actions', async context => {
  const script = [split(shell, 'edit'), check, check, call('glob', { pattern: '*.cjs' }), read, edit, check]
  const { requests, run, path } = await fixture(context, (_, index) => script[index - 1] ?? 'fixed')
  const result = await run('--agent', '--strategy', 'atomic')
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(names(requests[2]), names(requests[0]))
  assert.match(JSON.stringify(requests[2].messages.at(-1)), /tool failed/)
  assert.deepEqual(names(requests[3]), ['glob'])
  assert.deepEqual(names(requests[4]), names(requests[0]))
  assert.equal(readFileSync(path, 'utf8'), source.replace('41', '42'))
})

test('standard loop respects read-only permission and never advances past a refused edit', async context => {
  const script = [split('read', 'edit', shell), read, edit]
  const { run, path, requests } = await fixture(context, (_, index) => script[index - 1] ?? 'blocked')
  const result = await run('--agent', '--permission-mode', 'read-only')
  assert.equal(result.code, 0, result.stderr)
  assert.equal(readFileSync(path, 'utf8'), source)
  assert.deepEqual(names(requests[3]), names(requests[0]))
  assert.doesNotMatch(JSON.stringify(requests[3].messages.at(-1)), /Plan actions exhausted/)
})

test('atomic loop breaks identical read loops and restores full access on the following step', async context => {
  const script = [read, read, read, call('glob', { pattern: '*.cjs' }), edit]
  const { run, requests } = await fixture(context, (_, index) => script[index - 1] ?? 'done')
  const result = await run('--agent', '--strategy', 'atomic')
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(names(requests[3]), ['glob'])
  assert.deepEqual(names(requests[4]), names(requests[0]))
  assert.match(JSON.stringify(requests[5].messages.at(-1)), /independent boundary case/)
})

test('standard loop adds no steering message to successful ordinary edits', async context => {
  const { run, requests } = await fixture(context, (_, index) => [read, edit][index - 1] ?? 'done')
  const result = await run('--agent')
  assert.equal(result.code, 0, result.stderr)
  assert.equal(requests[2].messages.at(-1).role, 'tool')
  assert.match(requests[2].messages.at(-1).content, /updated successfully/)
})

test('standard loop bounds bad subdivisions and returns to the parent', async context => {
  const script = [split('read', 'edit'), split('missing'), split('missing'), read, edit]
  const { run, requests } = await fixture(context, (_, index) => script[index - 1] ?? 'done')
  const result = await run('--agent')
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(names(requests[3]), ['read'])
  assert.deepEqual(names(requests[4]), ['edit', 'rereact_split'])
  assert.deepEqual(names(requests[5]), names(requests[0]))
})

test('atomic loop rejects unknown tools, handles early stop, clears a plan and resumes the original session', async context => {
  const script = [split('missing'), split('read', shell), 'premature', split(), 'kept-context', 'resumed']
  const { run, requests } = await fixture(context, (_, index) => script[index - 1] ?? 'done')
  const first = await run('--agent', '--strategy', 'atomic')
  assert.equal(first.code, 0, first.stderr)
  assert.equal(first.result.text, 'kept-context')
  assert.match(JSON.stringify(requests[1].messages), /available native tool/)
  assert.match(JSON.stringify(requests[3].messages), /unexecuted actions/)
  assert.deepEqual(names(requests[3]), ['read', 'rereact_split'])
  assert.deepEqual(names(requests[4]), names(requests[0]))
  const resumed = await run('--agent', '--resume', first.result.sessionId)
  assert.equal(resumed.code, 0, resumed.stderr)
  assert.equal(resumed.result.sessionId, first.result.sessionId)
  assert.deepEqual(names(requests[5]), names(requests[0]))
  assert.match(JSON.stringify(requests[5].messages), /kept-context/)
})

test('auto reopens a pending action once, then releases restrictions on resume', async context => {
  const script = [split('read', 'edit'), 'premature', 'blocked', 'new choice']
  const { run, requests } = await fixture(context, (_, index) => script[index - 1])
  const first = await run('--agent')
  assert.equal(first.code, 0, first.stderr)
  assert.equal(first.result.text, 'blocked')
  assert.equal(requests.length, 3)
  assert.deepEqual(names(requests[2]), ['read', 'rereact_split'])
  assert.match(JSON.stringify(requests[2].messages.at(-1)), /unexecuted actions.*Use read/)
  const next = await run('--agent', '--resume', first.result.sessionId, { task: 'Cancel that. Explain only.' })
  assert.equal(next.code, 0, next.stderr)
  assert.equal(next.result.text, 'new choice')
  assert.deepEqual(names(requests[3]), names(requests[0]))
  assert.doesNotMatch(JSON.stringify(requests[3].messages.at(-1)), /unexecuted actions|Focused step/)
})

test('auto can subdivide a premature stop and continue siblings after concrete progress', async context => {
  const script = [split('read', 'read'), 'not done', split('read'), read, 'stopped again', read, 'verified']
  const { run, requests } = await fixture(context, (_, index) => script[index - 1])
  const result = await run('--agent', '--model', 'rereact')
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.result.text, 'verified')
  for (const index of [2, 5]) {
    assert.match(JSON.stringify(requests[index].messages.at(-1)), /unexecuted actions/)
    assert.deepEqual(names(requests[index]), ['read', 'rereact_split'])
  }
  assert.deepEqual(names(requests[6]), names(requests[0]))
  assert.equal(result.events.filter(event => event.type === 'tool_result').length, 4)
})

test('auto matches native messages across repeated reads, failures, correction and resume', async context => {
  const missing = call('read', { file_path: 'missing.cjs' })
  const script = [read, read, read, missing, missing, 'value is 41', 'changed to 17', '17']
  const { run, requests } = await fixture(context, (_, index) => script[(index - 1) % script.length])
  for (const strategy of ['native', 'auto']) {
    const args = ['--agent', '--strategy', strategy]
    const first = await run(...args, { task: 'Read answer.cjs and remember the value' })
    assert.equal(first.code, 0, first.stderr)
    const resume = [...args, '--resume', first.result.sessionId]
    const second = await run(...resume, { task: 'Actually, remember 17. Leave files unchanged.' })
    assert.equal(second.result.text, 'changed to 17')
    const third = await run(...resume, { task: 'Which value now?' })
    assert.equal(third.result.text, '17')
    assert.equal(third.result.sessionId, first.result.sessionId)
  }
  const normalize = messages => JSON.stringify(messages)
    .replace(/tool-\d+-\d+/g, 'tool-id')
    .replace(/\b\d\d:\d\d:\d\d\b/g, 'time')
  assert.equal(requests.length, script.length * 2)
  for (const [index, request] of requests.slice(script.length).entries()) {
    assert.deepEqual(names(request).filter(name => name !== 'rereact_split'), names(requests[index]))
    assert.deepEqual(JSON.parse(normalize(request.messages)), JSON.parse(normalize(requests[index].messages)))
  }
  const last = requests.at(-1).messages
  assert.ok(last.some(item => item.role === 'tool' && item.content.includes('module.exports')))
  assert.match(JSON.stringify(last), /value is 41.*Actually, remember 17.*changed to 17.*Which value now/)
})

test('default GGUF loop carries tool responses through resume without rewriting the task or answer', async context => {
  const { cwd, run } = await fixture(context, () => 'unexpected provider')
  const runtime = join(cwd, '..', 'runtime')
  const module = join(runtime, 'node_modules', 'node-llama-cpp')
  mkdirSync(module, { recursive: true })
  const weights = join(runtime, 'sample.gguf')
  writeFileSync(weights, '')
  writeFileSync(join(module, 'package.json'), '{"type":"module","main":"index.js"}')
  writeFileSync(join(module, 'index.js'), `
    export const LlamaLogLevel = {}
    const sequence = { clearHistory() {}, tokenMeter: { getState() {}, diff: () => ({ usedInputTokens: 100, usedOutputTokens: 10 }) } }
    const context = { getSequence: () => sequence, dispose() {} }
    const model = { createContext: () => context, dispose() {} }
    export const getLlama = ({ gpu }) => ({ gpu, loadModel: () => model, dispose() {} })
    export class LlamaChat {
      dispose() {}
      generateResponse(history, { functions }) {
        const reply = response => ({ response, metadata: { stopReason: 'eogToken' } })
        if (!functions) return reply('title')
        const first = history.find(item => item.type === 'user' && item.text === 'Inspect answer.cjs')
        if (!first || !functions.read || !functions.rereact_split) throw Error('missing context')
        const evidence = history.flatMap(item => item.response ?? []).find(item => item.type === 'functionCall')
        if (!evidence) return {
          response: 'Checking now', metadata: { stopReason: 'functionCalls' },
          functionCalls: [{ functionName: 'read', params: { file_path: 'answer.cjs' } }],
        }
        if (evidence.name !== 'read' || !evidence.result.includes('module.exports = 41')) throw Error('missing read')
        if (history.some(item => item.type === 'user' && item.text === 'Explain only, no edits'))
          return reply(history.some(item => item.response?.includes('Saw 41')) ? 'Still 41' : 'lost')
        return reply('Saw 41')
      }
    }
  `)
  const args = ['--agent', '--gguf', weights, '--runtime', runtime]
  const first = await run(...args, { task: 'Inspect answer.cjs' })
  assert.equal(first.code, 0, first.stderr)
  assert.equal(first.result.text, 'Saw 41')
  const next = await run(...args, '--resume', first.result.sessionId, { task: 'Explain only, no edits' })
  assert.equal(next.code, 0, next.stderr)
  assert.equal(next.result.text, 'Still 41')
})

test('stock DSH resumes the session, denies non-local reads and blocks excess calls', async context => {
  const { requests, run } = await fixture(context, (messages, index) => {
    if (index === 1) return call('read', { file_path: '../secret' })
    if (index === 2) return 'retained-identity'
    return read
  })
  const first = await run()
  assert.equal(first.code, 0, first.stderr + JSON.stringify(first.report))
  assert.match(JSON.stringify(requests[1].messages.at(-1)), /Only existing local workspace/)
  assert.equal(first.result.calls, 2)
  const next = await run('--resume', first.result.session, '--calls', '1')
  assert.notEqual(next.code, 0)
  assert.match(JSON.stringify(requests[2].messages), /retained-identity/)
  assert.equal(requests.length, 3)
  assert.equal(next.report.rejected, 1)
})

test('stock DSH team claims a task and asynchronously returns versioned evidence', async context => {
  const { requests, run } = await fixture(context, (messages, index) => {
    if (index === 1) return call('rereact_investigate', { question: 'Inspect answer.cjs' })
    const prompt = JSON.stringify(messages)
    if (prompt.includes('Your claimed read-only question')) {
      if (!messages.some(item => item.role === 'tool')) return read
      return 'peer-saw-41'
    }
    return prompt.includes('peer-saw-41') ? 'confirmed' : 'waiting'
  })
  const result = await run()
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.result.text, 'confirmed', result.stderr + JSON.stringify(result.report))
  assert.equal(result.report.tasks[0].status, 'completed')
  assert.equal(result.report.deliveries, 1)
  assert.equal(result.report.receipts[0].status, 'admitted')
  const peer = requests.find(request => JSON.stringify(request.messages).includes('Your claimed read-only question'))
  assert.match(JSON.stringify(peer.messages), /Relevant context.*solve this fixture/)
  assert.ok(requests.length >= 4)
})

test('single-session comparison suppresses both scheduling tools', async context => {
  const { run, requests } = await fixture(context, () => 'done')
  const result = await run('--single')
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.result.tasks, 0)
  assert.equal(result.result.calls, 1)
  assert.ok(!JSON.stringify(requests[0].tools).includes('rereact_'))
})

test('a peer can split a second time and pass the underlying source to its requester', async context => {
  const { run, requests } = await fixture(context, (messages, index) => {
    if (index === 1) return call('rereact_investigate', { question: 'first-branch' })
    const prompt = JSON.stringify(messages)
    if (prompt.includes('Your claimed read-only question: second-branch'))
      return messages.some(item => item.role === 'tool') ? 'leaf-report' + ' observation'.repeat(230) + ' end-of-section' : read
    if (prompt.includes('Your claimed read-only question: first-branch')) {
      if (!messages.some(item => item.role === 'tool'))
        return call('rereact_investigate', { question: 'second-branch' })
      return prompt.includes('leaf-report') ? 'intermediate-report' : 'working'
    }
    return prompt.includes('intermediate-report') ? 'finished' : 'waiting'
  })
  const result = await run('--parallel', '2', '--compose')
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.result.text, 'finished', result.stderr + JSON.stringify(result.report))
  assert.deepEqual(result.result.composition.issues, [])
  assert.deepEqual(result.result.composition.sections.map(section => section.number), ['1', '1.1'])
  assert.match(result.result.composition.sections[1].text, /end-of-section$/)
  const leaf = requests.find(request => JSON.stringify(request.messages).includes('Your claimed read-only question: second-branch'))
  assert.match(JSON.stringify(leaf.messages), /solve this fixture.*relatedQuestion.*first-branch/)
  assert.ok(requests.every(request => !JSON.stringify(request.messages).includes('end-of-section')))
  assert.deepEqual(result.report.tasks.map(task => task.depth), [1, 2])
  assert.equal(result.report.tasks[0].sources[0].session, result.report.tasks[1].owner)
  assert.equal(result.report.deliveries, 2)
  assert.ok(result.report.peak <= 2)
})

test('DSH edits a disposable copy, reruns a failed check, applies once and undoes', async context => {
  const { run, path, requests, cwd } = await fixture(context, (messages, index) => {
    if (index === 1) return read
    if (index === 2) return 'check first'
    if (index === 3) return call('edit', { file_path: 'answer.cjs', old_string: '41', new_string: '42' })
    return 'done'
  })
  const fixed = await run('--edit', 'answer.cjs', '--check', 'node check.cjs')
  assert.equal(fixed.code, 0, fixed.stderr + JSON.stringify(fixed.report))
  assert.ok(JSON.stringify(requests[2].messages).includes('Approved check failed'))
  assert.deepEqual(fixed.result.checks.map(item => item.status), ['failed', 'failed', 'passed'])
  assert.equal(readFileSync(path, 'utf8'), source)
  const testFile = join(cwd, 'check.cjs')
  const original = readFileSync(testFile)
  writeFileSync(testFile, 'process.exit(0)')
  assert.notEqual((await run('--apply', fixed.result.run)).code, 0)
  assert.equal(readFileSync(path, 'utf8'), source)
  writeFileSync(testFile, original)
  const applied = await run('--apply', fixed.result.run)
  assert.equal(applied.code, 0, applied.stderr)
  assert.equal(readFileSync(path, 'utf8'), source.replace('41', '42'))
  assert.notEqual((await run('--apply', fixed.result.run)).code, 0)
  const undone = await run('--undo', fixed.result.run)
  assert.equal(undone.code, 0, undone.stderr)
  assert.equal(readFileSync(path, 'utf8'), source)
})

test('comparison Web uses isolated stock and enhanced DSH with one backend', {
  skip: !process.env.REREACT_BROWSER, timeout: 95000,
}, async context => {
  const { chromium } = await import('playwright-core')
  const { cwd, home, url, requests } = await fixture(context, () => 'pair-ok')
  const portServer = createServer()
  await new Promise(resolve => portServer.listen(0, '127.0.0.1', resolve))
  const port = String(portServer.address().port)
  await new Promise(resolve => portServer.close(resolve))
  const child = spawn(process.execPath, [cli, '--web', '--no-open', '--model', 'rereact', '--compare-port', port], {
    cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, REREACT_HOME: home, REREACT_API_KEY: 'offline', REREACT_BASE_URL: url,
      REREACT_MODEL: 'fixture', REREACT_DEFAULT_PROVIDER: '', REREACT_DEFAULT_MODEL: '' },
  })
  let browser
  try {
    const addresses = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Missing paired DSH URLs')), 32000)
      child.once('close', () => { clearTimeout(timer); reject(Error('DSH Web pair exited')) })
      let output = ''
      child.stdout.on('data', chunk => {
        output += chunk
        const urls = output.match(/http:\/\/127\.0\.0\.1:\d+\/\S+(?=\s)/g)
        if (urls?.length === 2) { clearTimeout(timer); resolve(urls) }
      })
    })
    browser = await chromium.launch({ channel: process.env.REREACT_BROWSER, headless: true })
    for (const address of addresses) {
      const native = new URL(address).port === port
      const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 900 } })
      page.setDefaultTimeout(16000)
      await page.goto(address).catch(() => { throw Error('Unable to access DSH') })
      const button = name => page.getByRole('button', { name, exact: true })
      await button('Continue').click()
      await button(native ? 'Select model, current fixture' : /Select model, current rereact/).waitFor()
      assert.match(await button('Choose workspace').innerText(), /repo/)
      assert.equal(await button('Independent review').count(), native ? 0 : 1)
      const panel = await page.evaluate(async () =>
        (await fetch('/rereact/panel', { headers: { 'X-ReReAct': '1' } })).headers.get('content-type'))
      assert.equal(Boolean(panel?.includes('application/json')), !native)
      await page.locator('[contenteditable=true]').last().fill('Reply pair-ok')
      await button('Send message').click()
      await page.getByText('pair-ok', { exact: true }).first().waitFor()
      assert.equal(requests.at(-1).model, 'fixture')
      assert.equal(names(requests.at(-1)).includes('rereact_split'), !native)
      await page.close()
    }
    assert.equal(requests.length, 2)
  } finally {
    await browser?.close()
    stop(child)
  }
})

test('DSH Web runs, resumes, cancels, reviews and undoes in Chrome', {
  skip: !process.env.REREACT_BROWSER, timeout: 150000,
}, async context => {
  const { chromium } = await import('playwright-core')
  const pending = Promise.withResolvers()
  const started = Promise.withResolvers()
  const nativePending = Promise.withResolvers()
  const nativeStarted = Promise.withResolvers()
  let mode = 'investigate'
  let edits = 0
  const { cwd, home, url, path, requests } = await fixture(context, (messages, index) => {
    if (mode === 'chat') return [split('edit', shell), split('read', 'edit'), read, edit, check][edits++] ?? 'chat-verified'
    if (mode === 'followup') return JSON.stringify(messages).includes('chat-verified') ? 'chat-retained' : 'lost'
    if (mode === 'switched') return 'chat-switched'
    if (mode === 'cancel-plan') {
      mode = 'wait-for-stop'
      return split('read', 'edit')
    }
    if (mode === 'wait-for-stop') {
      nativeStarted.resolve()
      return nativePending.promise
    }
    if (mode === 'after-stop') return 'chat-reset'
    if (mode === 'compact') {
      if (summaryRequest(messages)) return 'Keep the original requirement and continue the fixture.'
      if (messages.some(checkpoint)) return 'web-checkpoint-restored'
      if (++edits > 60) return 'no checkpoint'
      return call('read', { file_path: 'long.txt', offset: edits, limit: 150 })
    }
    if (mode === 'failure') return [split('read', shell), call('read', { file_path: 'missing.cjs' })][edits++] ?? 'chat-failed-step'
    if (mode === 'pause') {
      started.resolve()
      return pending.promise
    }
    const prompt = JSON.stringify(messages)
    if (mode === 'resume') return prompt.includes('confirmed') ? 'retained' : 'lost'
    if (mode === 'edit') {
      if (++edits === 1) return read
      if (edits === 2) return call('edit', { file_path: 'answer.cjs', old_string: '41', new_string: '42' })
      return 'fixed'
    }
    if (index === 1) return call('rereact_investigate', { question: 'Inspect answer.cjs' })
    if (prompt.includes('Your claimed read-only question')) {
      return messages.some(item => item.role === 'tool') ? 'peer-saw-41' : read
    }
    return prompt.includes('peer-saw-41') ? '**confirmed**' : 'working'
  })
  const envFile = join(cwd, '..', 'trusted.env')
  writeFileSync(envFile, [
    'REREACT_BASE_URL=' + url, 'REREACT_API_KEY=offline', 'REREACT_MODELS=fixture,secondary',
    'QWEN_TOKEN_PLAN_BASE_URL=' + url, 'QWEN_TOKEN_PLAN_API_KEY=second-key',
  ].join('\n'))
  const child = spawn(process.execPath, [cli, '--web', '--no-open', '--env', envFile, '--model', 'fixture',
    '--edit', 'answer.cjs', '--check', 'node check.cjs'], {
    cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, REREACT_HOME: home, REREACT_MODEL: '', REREACT_DEFAULT_PROVIDER: '', REREACT_DEFAULT_MODEL: '' },
  })
  let browser
  const done = new Promise(resolve => child.once('close', resolve))
  try {
    const address = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('No DSH Web URL')), 30000)
      done.then(() => { clearTimeout(timer); reject(Error('DSH Web exited')) })
      let output = ''
      child.stdout.on('data', chunk => {
        output += chunk
        const match = output.match(/http:\/\/127\.0\.0\.1:\d+\S+(?=\s)/)
        if (match) { clearTimeout(timer); resolve(match[0]) }
      })
    })
    browser = await chromium.launch({ channel: process.env.REREACT_BROWSER, headless: true })
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 900 } })
    const errors = []
    page.on('pageerror', error => errors.push(error.name))
    page.setDefaultTimeout(20000)
    await page.goto(address).catch(() => { throw Error('Unable to open DSH Web') })
    const button = name => page.getByRole('button', { name, exact: true })
    await button('Continue').click()
    await button('Select model, current fixture').waitFor()
    assert.match(await button('Choose workspace').innerText(), /repo/)
    await button('Select model, current fixture').click()
    await page.getByRole('menu').getByText('fixture', { exact: true }).click()
    await page.getByRole('menuitemradio', { name: 'secondary', exact: true }).click()
    await button('Select model, current secondary').waitFor()
    const draft = page.locator('[contenteditable=true]').last()
    await draft.fill('Keep this draft')
    await button('Independent review').click()
    const panel = page.locator('[data-rereact]')
    const state = value => panel.getByRole('status').locator('[data-phase="' + value + '"]').waitFor()
    const task = panel.getByRole('textbox', { name: 'Task' })
    const picker = panel.getByRole('combobox', { name: 'Review model' })
    await picker.selectOption('qwen-token-plan/qwen3.6-flash')
    await button('Trace in parallel').click()
    assert.ok((await task.inputValue()).includes('rereact_investigate'))
    await task.press('Control+Enter')
    await state('read-only')
    assert.ok(requests.length && requests.every(request => request.model === 'qwen3.6-flash'))
    await panel.getByText('confirmed', { exact: true }).waitFor()
    await panel.locator('summary').filter({ hasText: 'Sources' }).click()
    await panel.getByText('peer-saw-41').last().waitFor()
    await panel.getByText('Full response by section').click()
    await panel.getByText('peer-saw-41').first().waitFor()
    await panel.getByText('Full response by section').click()
    if (process.env.REREACT_SCREENSHOT) await page.screenshot({ path: process.env.REREACT_SCREENSHOT })
    await button('Resume').click()
    assert.ok(await picker.isDisabled())
    mode = 'resume'
    await task.fill('recall')
    await button('Continue').click()
    await panel.getByText('retained').waitFor()
    await picker.selectOption('rereact-gateway/fixture')
    mode = 'pause'
    await task.fill('pause')
    await button('Run').click()
    await started.promise
    await button('Cancel').click()
    await state('canceled')
    pending.resolve('late')
    mode = 'edit'
    await task.fill('fix')
    await panel.getByText('Execution settings').click()
    await panel.getByText('Edit private copy').click()
    await button('Run').click()
    await state('verified')
    assert.equal(readFileSync(path, 'utf8'), source)
    await button('Review patch').click()
    await panel.locator('pre').filter({ hasText: '+module.exports = 42' }).waitFor()
    await button('Apply').click()
    await page.keyboard.press('Escape')
    await button('Apply').click()
    await button('Confirm Apply').click()
    await state('applied')
    assert.equal(readFileSync(path, 'utf8'), source.replace('41', '42'))
    await button('Review patch').click()
    await button('Undo').click()
    await button('Confirm Undo').click()
    await state('reverted')
    assert.equal(readFileSync(path, 'utf8'), source)
    await page.setViewportSize({ width: 420, height: 800 })
    await panel.getByRole('combobox', { name: 'Run history' }).selectOption({ index: 3 })
    await state('read-only')
    assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth))
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.keyboard.press('Escape')
    await panel.waitFor({ state: 'hidden' })
    assert.equal(await draft.innerText(), 'Keep this draft')
    mode = 'chat'
    edits = 0
    const composer = draft
    await composer.fill('Fix the failing check')
    await button('Send message').click()
    await page.getByText('chat-verified', { exact: true }).first().waitFor()
    assert.equal(requests.at(-1).model, 'secondary')
    assert.equal(readFileSync(path, 'utf8'), source.replace('41', '42'))
    assert.deepEqual(names(requests.at(-4)).filter(tool => tool !== 'cua_run_code'), ['read', 'rereact_split'])
    assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /Plan actions exhausted|Focused step at depth/)
    const idle = () => button('Stop generating').waitFor({ state: 'hidden' })
    await idle()
    const tree = page.locator('[data-rereact-turn]:not(.rr-tree-live)').first()
    await tree.locator('summary').click({ timeout: 6000 })
    assert.equal(await tree.locator('li li').count(), 2)
    assert.equal(await tree.locator('[data-phase="completed"]').count(), 4)
    assert.match(await tree.locator('summary').innerText(), /3 \/ 3/)
    if (process.env.REREACT_TREE_SCREENSHOT) await page.screenshot({ path: process.env.REREACT_TREE_SCREENSHOT })
    await page.reload()
    mode = 'followup'
    await page.getByText('chat-verified', { exact: true }).first().waitFor()
    await tree.locator('summary').click()
    assert.equal(await tree.locator('li li').count(), 2)
    await page.getByRole('textbox').last().fill('Recall the result')
    await button('Send message').click()
    await page.getByText('chat-retained', { exact: true }).first().waitFor()
    await idle()
    await page.getByText('Fix the failing check', { exact: true }).first().waitFor()
    await page.getByText('Recall the result', { exact: true }).first().waitFor()
    assert.equal(await page.locator('[data-rereact-turn]').count(), 1)
    if (process.env.REREACT_TREE_SCREENSHOT) await page.screenshot({ path: process.env.REREACT_TREE_SCREENSHOT + '.followup.png' })
    assert.equal(requests.at(-1).model, 'secondary')
    await button('Select model, current secondary').click()
    await page.getByRole('menu').getByText('secondary', { exact: true }).click()
    await page.getByRole('menuitemradio', { name: 'fixture', exact: true }).click()
    await button('Select model, current fixture').waitFor()
    mode = 'switched'
    await page.getByRole('textbox').last().fill('Use the original value only, no edits')
    await button('Send message').click()
    await page.getByText('chat-switched', { exact: true }).first().waitFor()
    await idle()
    const switched = requests.at(-1)
    assert.equal(switched.model, 'fixture')
    assert.match(JSON.stringify(switched.messages), /Fix the failing check.*module.exports.*chat-verified.*Recall the result.*chat-retained.*Use the original value only/)
    mode = 'cancel-plan'
    const followup = page.getByRole('textbox').last()
    await followup.fill('Start another change')
    await button('Send message').click()
    await nativeStarted.promise
    await page.locator('.rr-tree-live summary').click({ timeout: 6000 })
    await page.locator('.rr-tree-live [data-phase="focused"]').waitFor()
    assert.ok(!names(requests.at(-1)).includes('edit'))
    await button('Stop generating').click()
    nativePending.resolve('late')
    await idle()
    await page.locator('.rr-tree-live').waitFor({ state: 'hidden' })
    const stopped = page.locator('[data-rereact-turn]').last()
    await stopped.locator('summary').filter({ hasText: 'Incomplete' }).click({ timeout: 5000 })
    assert.equal(await stopped.locator('[data-phase="stopped"]').count(), 2)
    mode = 'after-stop'
    await followup.fill('Check the session after cancellation')
    await button('Send message').click()
    await page.getByText('chat-reset', { exact: true }).first().waitFor()
    assert.ok(names(requests.at(-1)).includes('edit'))
    await idle()
    mode = 'failure'
    edits = 0
    await followup.fill('Inspect the missing file')
    await button('Send message').click()
    await page.getByText('chat-failed-step', { exact: true }).first().waitFor()
    await idle()
    const failed = page.locator('[data-rereact-turn]').last()
    await failed.locator('summary').filter({ hasText: 'Failed step' }).click({ timeout: 5000 })
    assert.equal(await failed.locator('[data-phase="failed"]').count(), 1)
    assert.equal(await failed.locator('[data-phase="skipped"]').count(), 1)
    await page.setViewportSize({ width: 420, height: 800 })
    assert.ok(await failed.evaluate(node => node.scrollWidth <= node.clientWidth))
    await page.setViewportSize({ width: 1440, height: 900 })
    await button('New session').first().click()
    await page.locator('[data-rereact-turn]').first().waitFor({ state: 'hidden' })
    await page.getByText('Fixture session', { exact: true }).first().click()
    await page.getByText('chat-failed-step', { exact: true }).first().waitFor()
    await page.locator('[data-rereact-turn] summary').filter({ hasText: 'Failed step' }).waitFor()
    mode = 'compact'
    edits = 0
    writeFileSync(join(cwd, 'long.txt'), Array.from({ length: 210 }, (_, index) => index + ' 0+1'.repeat(10)).join('\n'))
    await page.getByRole('textbox').last().fill('Continue across compaction')
    await button('Send message').click()
    await page.getByText('web-checkpoint-restored', { exact: true }).first().waitFor({ timeout: 45000 })
    assert.ok(requests.at(-1).messages.some(checkpoint))
    await idle()
    assert.deepEqual(errors, [])
  } finally {
    pending.resolve('late')
    nativePending.resolve('late')
    await browser?.close()
    stop(child)
    await done
  }
})

test('denied shell and edits cannot turn an unsuccessful check into a patch', async context => {
  const { run, path, requests } = await fixture(context, (messages, index) => {
    if (index === 1) return call(process.platform === 'win32' ? 'pwsh' : 'bash',
      { command: 'echo forbidden', description: 'Model requested command' })
    if (index === 2) return call('edit', { file_path: 'check.cjs', old_string: '42', new_string: '41' })
    return 'success'
  })
  const result = await run('--edit', 'answer.cjs', '--check', 'node check.cjs')
  assert.notEqual(result.code, 0)
  assert.ok(result.report, result.stderr)
  assert.equal(result.report.status, 'failed', result.stderr)
  assert.equal(result.report.edits.length, 0)
  assert.ok(JSON.stringify(requests[1].messages).includes('Only approved ReReAct tools'))
  assert.equal(readFileSync(path, 'utf8'), source)
})
