import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { composeAnswer, generateSections, renderAnswer } from '../compose.mjs'
import { localServer } from '../local.mjs'
import { reviewAnswer } from '../run.mjs'
import { digest } from '../policy.mjs'

const part = (id, parent) => ({ id, parent, admitted: true, title: 'question ' + id,
  text: 'observation ' + id, sources: [{ path: id, version: 'current' }] })

test('section order follows the task tree with incomplete and stale branches explicitly omitted', () => {
  const parts = [part('child', 'first'), part('first'), part('second'), part('stale'), part('dependent', 'stale'),
    { ...part('pending'), admitted: false }, part('orphan', 'unknown'), part('cycle', 'cycle')]
  const result = composeAnswer(parts, source => source.path !== 'stale')
  assert.deepEqual(result.sections.map(section => section.number), ['1', '1.1', '2'])
  assert.deepEqual(result.issues.map(item => item.reason), [
    'stale', 'unavailable-parent', 'incomplete', 'unreachable', 'unreachable',
  ])
  assert.doesNotMatch(renderAnswer(result), /observation (stale|dependent|pending|orphan|cycle)/)
  assert.throws(() => composeAnswer([part('first'), part('first')], () => true), /unique/)
})

test('two incompatible versions are both withheld', () => {
  const conflict = { ...part('second'), sources: [{ path: 'first', version: 'older' }] }
  const result = composeAnswer([part('first'), conflict], () => true)
  assert.deepEqual(result.sections, [])
  assert.deepEqual(result.issues.map(item => item.reason), ['conflicting-versions', 'conflicting-versions'])
})

test('only the original recipient can admit a branch and files are rechecked on replay', context => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'rr-answer-')))
  context.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'answer.txt')
  writeFileSync(file, 'blue')
  const report = {
    sessionId: 'root',
    tasks: [{ id: 'task', requester: 'root', owner: 'worker', key: 'color', answer: 'blue', status: 'completed',
      sources: [{ path: 'answer.txt', version: digest('blue'), session: 'private' }] }],
    receipts: [{ task: 'task', recipient: 'other', status: 'admitted' }],
  }
  assert.equal(reviewAnswer(root, report).sections.length, 0)
  report.receipts[0].recipient = 'root'
  assert.equal(reviewAnswer(root, report).sections[0].text, 'blue')
  assert.ok(!JSON.stringify(reviewAnswer(root, report)).includes('private'))
  writeFileSync(file, 'green')
  assert.equal(reviewAnswer(root, report).issues[0].reason, 'stale')
})

const request = {
  model: 'rereact-sections',
  messages: [{ role: 'system', content: 'Policy' }, { role: 'user',
    content: ['Summarize this item', 'first', 'second', 'third'].map(text => ({ type: 'text', text })) }],
}
const generate = (input, infer, signal = new AbortController().signal) =>
  generateSections(input, infer, signal, text => text.length, digest)

test('independent calls preserve shared instructions, isolate inputs and exceed a single output window together', async () => {
  const seen = []
  const output = await generate(request, async leaf => {
    assert.equal(leaf.max_tokens, 768)
    assert.equal(leaf.tools, undefined)
    assert.equal(leaf.messages[0].content, 'Policy')
    const blocks = leaf.messages[1].content
    assert.equal(blocks.length, 2)
    assert.equal(blocks[0].text, 'Summarize this item')
    seen.push(blocks[1].text)
    return { content: blocks[1].text.repeat(100) }
  })
  assert.deepEqual(seen, ['first', 'second', 'third'])
  assert.equal(output.content, seen.map(item => item.repeat(100)).join('\n\n'))
  assert.equal(output.truncated, false)
  assert.equal(request.messages[1].content.length, 4)
})

test('section mode rejects tools, stops on cancellation and signals partial output', async () => {
  await assert.rejects(generate({ ...request, tools: [{ name: 'edit' }] }, assert.fail), /without tools/)
  await assert.rejects(generate({ ...request, messages: [{ role: 'user', content: 'hello' }] }, assert.fail), /independent/)
  await assert.rejects(generate(request, async () => ({ calls: [{}] })), /Incomplete/)
  const controller = new AbortController()
  await assert.rejects(generate(request, async () => {
    controller.abort()
    return { content: 'ignored' }
  }, controller.signal), { name: 'AbortError' })
  const partial = await generate({ ...request, max_tokens: 4 }, async leaf => {
    assert.equal(leaf.max_tokens, 4)
    return { content: 'four' }
  })
  assert.deepEqual(partial, { content: 'four', truncated: true })
})

test('external client can authenticate, list models and select the right dispatch path', async context => {
  const key = randomUUID()
  const server = await localServer({ async respond(body, response, signal, settings) {
    response.end(JSON.stringify(settings))
  } }, { key, port: 0 })
  context.after(() => server.close())
  const url = server.env.REREACT_BASE_URL
  const headers = { Authorization: 'Bearer ' + key }
  assert.equal((await fetch(url + '/models')).status, 403)
  const catalog = await (await fetch(url + '/models', { headers })).json()
  assert.deepEqual(catalog.data.map(entry => entry.id), ['rereact', 'rereact-local', 'rereact-sections'])
  const invoke = model => fetch(url + '/chat/completions', {
    method: 'POST', headers, body: JSON.stringify({ ...request, model }),
  })
  for (const { id } of catalog.data)
    assert.deepEqual(await (await invoke(id)).json(), { external: true, sections: id === 'rereact-sections' })
  assert.equal((await invoke('unknown')).status, 400)
})
